/**
 * @fileoverview LIVE PROOF that a fleet role's key can store a blob in Stash
 * the way Stash itself does, read it back and delete it (apps spec F2 and S5).
 * Not in CI: it needs the kit installed and this machine's role custody.
 *
 *   cd web/packages/stash-core
 *   npx vitest run --config vitest.live.config.ts
 *   STASH_PROBE_ROLE=<role> npx vitest run --config vitest.live.config.ts
 *
 * THE WIRE IS STASH'S, NOT BUD-02's. The web app does not PUT to a Blossom
 * server: it POSTs multipart to Stash's own `/api/files` with a kind-24242
 * event in `X-Blossom-Auth`, and Stash forwards that header to the file
 * service, which runs its own access check. So this drives that endpoint with
 * the headers `api.ts` sends and the auth events `authBridge.ts` signs. The
 * bytes are random and uploaded as `e2e`, which is what an encrypted Stash file
 * is to the server: opaque bytes it must hand back unchanged.
 *
 * Every refusal is RECORDED with its status and body before it is asserted, so
 * a red run says what the service refused and why, not only that it did.
 *
 * WHAT IT MEASURED, 2026-12-01, five runs as conscience-cloistr:
 *   - The role's key IS admitted: every run stored the blob, read it back
 *     byte-identical, and a stranger's delete never removed it.
 *   - Uploads take 18-31 s for 4 KB and the ingress cuts at 30 s, so about
 *     half answer 504 while the blob is stored anyway.
 *   - After a 504 the stored blob carries NO reference for the uploader, so
 *     the uploader's own delete is refused ("unauthorized" at the file
 *     service, surfaced by Stash as 500 "Delete failed"). Seen twice.
 *   - A throwaway key's upload: always 504 at 30 s; stored once (found after
 *     waiting), not stored in three other runs. So there is no reliable
 *     refusal of a stranger, and no refusal reason is ever returned.
 *   - The role cannot sign NIP-98 (kind 27235 is not in the publishing
 *     grant), so a role cannot list its own Stash files.
 *
 * THE CONTROLS: a role with no publishing enrolment is refused by the signer
 * before anything reaches the network, and a stranger's key cannot delete the
 * role's blob (the blob is still there afterwards). Without them every other
 * case would pass as well if the role were ignored and something else signed.
 */

import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { nip98Header, type SignerInterface } from '@cloistr/auth/core';
import { localSigner, roleSigner } from '@cloistr/auth/node';
import { nip19 } from 'nostr-tools';
import { generateSecretKey } from 'nostr-tools/pure';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const STASH = (process.env.STASH_PROBE_URL ?? 'https://stash.cloistr.xyz').replace(/\/$/, '');
// A session may sign only as the role it is registered as, so the default is
// this session's own role, not the app's.
const ROLE = process.env.STASH_PROBE_ROLE ?? process.env.ARBITER_ROLE ?? 'conscience-cloistr';
const UNENROLLED = `no-such-role-${Date.now().toString(36)}`;

const bytes = new Uint8Array(randomBytes(4096));
const sha = createHash('sha256').update(bytes).digest('hex');

const role = roleSigner(ROLE);
const outsider = localSigner(nip19.nsecEncode(generateSecretKey()));

/** What each step got back, printed at the end whether it passed or not. */
const record: Record<string, unknown> = { stash: STASH, role: ROLE, sha };

/**
 * Kept on disk as well as printed, and written FIRST and after every step: a
 * run that times out can leave a blob nobody can delete, and a cleanup that
 * hung past its own timeout once took the only copy of that hash with it.
 */
const SAVED = join(process.env.STASH_PROBE_DIR ?? tmpdir(), `stash-role-probe-${Date.now()}.json`);
function save(): void {
  writeFileSync(SAVED, JSON.stringify(record, null, 2));
}
save();
console.log(`STASH ROLE PROBE record: ${SAVED} (blob ${sha})`);

/** `authBridge.createUploadAuth` / `createDeleteAuth`, signed by `signer`. */
async function blobAuth(
  signer: SignerInterface,
  op: 'upload' | 'delete',
  size?: number,
  hash: string = sha,
): Promise<string> {
  const ts = Math.floor(Date.now() / 1000);
  const tags = [['t', op], ['x', hash], ['expiration', String(ts + 300)]];
  if (size) tags.push(['size', String(size)]);
  const signed = await signer.signEvent({
    kind: 24242,
    created_at: ts,
    tags,
    content: `${op === 'upload' ? 'Upload' : 'Delete'} ${hash}`,
    pubkey: await signer.getPublicKey(),
  });
  return `Nostr ${Buffer.from(JSON.stringify(signed)).toString('base64')}`;
}

/** Status and body; `body` is whole, and only the record keeps a cut copy. */
async function answer(response: Response): Promise<{ status: number; body: string }> {
  return { status: response.status, body: await response.text() };
}

function cut(a: { status: number; body: string }): { status: number; body: string } {
  return { status: a.status, body: a.body.slice(0, 300) };
}

async function download(): Promise<{ status: number; bytes?: Uint8Array }> {
  const response = await fetch(`${STASH}/api/files/${sha}/download`);
  if (!response.ok) return { status: response.status };
  return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
}

/**
 * Poll the download route for `hash` until it answers 200 or `ms` runs out.
 * An upload can land AFTER its own request was answered: measured 2026-12-01,
 * a role upload answered 504 at 30 s and its blob appeared some time later.
 * So "not stored" is only said after waiting, never off one look.
 */
async function storedWithin(hash: string, ms: number): Promise<number> {
  const until = Date.now() + ms;
  for (;;) {
    const status = (await fetch(`${STASH}/api/files/${hash}/download`)).status;
    if (status === 200 || Date.now() >= until) return status;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

const SETTLE_MS = 90_000;

let rolePubkey = '';
/** Set once the owner's delete has been seen to take, so cleanup can skip. */
let cleaned = false;
let uploaded: { status: number; body: string } = { status: 0, body: '' };

beforeAll(async () => {
  rolePubkey = await role.getPublicKey();
  record.rolePubkey = rolePubkey;
  save();
  // `API.uploadFile`: multipart, filename "blob", X-Blossom-Auth, X-Encryption.
  const form = new FormData();
  form.append('file', new Blob([bytes]), 'blob');
  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(`${STASH}/api/files`, {
      method: 'POST',
      headers: { 'X-Blossom-Auth': await blobAuth(role, 'upload', bytes.length), 'X-Encryption': 'e2e' },
      body: form,
    });
  } catch (e) {
    record.upload = { thrown: String((e as Error).message).slice(0, 300), ms: Date.now() - started };
    save();
    throw e;
  }
  uploaded = await answer(response);
  record.upload = { ...cut(uploaded), ms: Date.now() - started };
  save();
}, 120_000);

afterAll(async () => {
  save();
  // Never leave the probe's blob behind, whatever failed above. Keyed on what
  // the download route holds, not on the upload's status: a gateway timeout
  // has been seen to answer 504 for an upload that was in fact stored.
  if (!cleaned) {
    if ((await storedWithin(sha, SETTLE_MS)) === 200) {
      await fetch(`${STASH}/api/files/${sha}`, {
        method: 'DELETE',
        headers: { 'X-Blossom-Auth': await blobAuth(role, 'delete') },
      });
    }
  }
  save();
  console.log(`STASH ROLE PROBE (saved to ${SAVED}) ${JSON.stringify(record, null, 2)}`);
}, SETTLE_MS + 60_000);

describe(`a fleet role (${ROLE}) storing a blob in Stash`, () => {
  it('ADMITTED: the role’s upload is stored (whatever the gateway answered)', async () => {
    // Asked of the download route rather than of the upload's answer, because
    // the two have disagreed: measured 2026-12-01, a 4 KB upload took 28-31 s
    // and the ingress cut it off at 30 s with a 504 while the blob was stored.
    // A refusal of the role's key would leave nothing here.
    const status = await storedWithin(sha, SETTLE_MS);
    record.admitted = { downloadStatus: status };
    save();
    expect(status, `upload answered ${uploaded.status}: ${uploaded.body}`).toBe(200);
  }, SETTLE_MS + 30_000);

  it('ANSWERED IN TIME: the upload returns 200 naming the hash we computed', () => {
    expect(uploaded.status, uploaded.body).toBe(200);
    expect(JSON.parse(uploaded.body).sha256).toBe(sha);
  });

  it('READS IT BACK byte-identical through the download route', async () => {
    const got = await download();
    record.readBack = { status: got.status, identical: got.bytes ? Buffer.compare(got.bytes, bytes) === 0 : false };
    save();
    expect(got.status).toBe(200);
    expect(Buffer.compare(got.bytes!, bytes)).toBe(0);
  });

  it('CONTROL: a stranger’s key cannot delete the role’s blob, and it is still there', async () => {
    const response = await fetch(`${STASH}/api/files/${sha}`, {
      method: 'DELETE',
      headers: { 'X-Blossom-Auth': await blobAuth(outsider, 'delete') },
    });
    const refused = await answer(response);
    const after = await download();
    record.outsiderDelete = { ...cut(refused), blobStillThere: after.status === 200 };
    save();
    expect(response.ok, refused.body).toBe(false);
    expect(after.status).toBe(200);
  });

  it('DELETES its own blob, and the download route then has nothing', async () => {
    const response = await fetch(`${STASH}/api/files/${sha}`, {
      method: 'DELETE',
      headers: { 'X-Blossom-Auth': await blobAuth(role, 'delete') },
    });
    const deleted = await answer(response);
    const after = await download();
    record.ownerDelete = { ...cut(deleted), afterwards: after.status };
    save();
    cleaned = response.ok && (after.status === 404 || after.status === 410);
    expect(response.ok, `${response.status}: ${deleted.body}`).toBe(true);
    expect([404, 410]).toContain(after.status);
  });
});

describe('the stranger’s upload', () => {
  it('CONTROL: an unenrolled key’s upload is NOT stored', async () => {
    // Measured 2026-12-01: the refusal does not come back as a 401 or 403. The
    // request hangs to the ingress's 30 s limit and answers 504, so the status
    // cannot tell a refusal from a slow success, and only the download route
    // can. Different bytes from the role's, so the two blobs never collide.
    // Kept STRICT although it has gone red once in four runs: a stranger's
    // upload being stored is the defect, and a control that tolerated it
    // would no longer be a control.
    const other = new Uint8Array(randomBytes(4096));
    const otherSha = createHash('sha256').update(other).digest('hex');
    record.outsiderSha = otherSha;
    save();
    const form = new FormData();
    form.append('file', new Blob([other]), 'blob');
    const started = Date.now();
    const response = await fetch(`${STASH}/api/files`, {
      method: 'POST',
      headers: { 'X-Blossom-Auth': await blobAuth(outsider, 'upload', other.length, otherSha), 'X-Encryption': 'e2e' },
      body: form,
    });
    const refused = await answer(response);
    const stored = await storedWithin(otherSha, SETTLE_MS);
    record.outsiderUpload = { ...cut(refused), sha: otherSha, ms: Date.now() - started, downloadAfter: stored };
    save();
    if (stored === 200) {
      // The throwaway key exists only in this process, so this is the one
      // chance anyone has to remove the stranger's blob. Recorded, because
      // after a 504 the file service has refused even the uploader's delete.
      const gone = await fetch(`${STASH}/api/files/${otherSha}`, {
        method: 'DELETE',
        headers: { 'X-Blossom-Auth': await blobAuth(outsider, 'delete', undefined, otherSha) },
      });
      record.outsiderCleanup = cut(await answer(gone));
      save();
    }
    expect(response.ok, refused.body).toBe(false);
    expect(stored).toBe(404);
  }, SETTLE_MS + 120_000);
});

describe('own-data reads (NIP-98), which Stash signs for listing and metadata', () => {
  it('records whether the role can sign a NIP-98 header at all', async () => {
    // Measured, not asserted: the publishing grant names its kinds, and the
    // answer decides what a role-driven Stash CLI (S4) can do.
    try {
      const url = `${STASH}/api/files?pubkey=${rolePubkey}`;
      const header = await nip98Header(role, { url, method: 'GET' });
      const listed = await answer(await fetch(url, { headers: { Authorization: header } }));
      record.nip98 = { signed: true, list: cut(listed) };
      save();
    } catch (e) {
      record.nip98 = { signed: false, error: String((e as Error).message).slice(0, 300) };
      save();
    }
    // Either outcome is a valid measurement; what must not happen is a
    // signed header the server then calls invalid, which would be a new fault.
    const nip98 = record.nip98 as { signed: boolean; error?: string; list?: { status: number } };
    if (nip98.signed) expect(nip98.list?.status).not.toBe(401);
    else expect(String(nip98.error)).toMatch(/27235|not allowed|refus/i);
  }, 120_000);
});

describe('the control', () => {
  it('REFUSES a role with no publishing enrolment before anything is sent', async () => {
    const unenrolled = roleSigner(UNENROLLED);
    let error = '';
    try {
      await blobAuth(unenrolled, 'upload', bytes.length);
    } catch (e) {
      error = String((e as Error).message);
    }
    record.unenrolled = error.slice(0, 300);
    save();
    expect(error).not.toBe('');
    expect(error).toMatch(/custody|enrol|publishing connection|grant/i);
  }, 60_000);
});
