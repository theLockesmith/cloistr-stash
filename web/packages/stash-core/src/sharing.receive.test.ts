// Receiving a share (STASH-19, found live 2026-10-19): the recipient pressed
// Accept and nothing changed. The share kept its Accept button and the file
// could never be downloaded, because the React port dropped the legacy
// Shared view's Download and never recorded the acceptance. These tests pin
// the two pieces the view now relies on: downloadSharedFile, and the
// `accepted` flag on listIncomingShares.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const ME = 'c'.repeat(64)
const ALICE = 'a'.repeat(64)

vi.mock('./api', () => ({
  API: {
    getDownloadURL: (sha: string) => `https://blossom.test/${sha}`,
    listShares: vi.fn(async () => ({ received: [] })),
  },
}))
vi.mock('./relay', () => ({ Relay: { subscribe: vi.fn(async () => []) } }))
vi.mock('./upload', () => ({ addWrappedKeyToFolder: vi.fn(async () => {}) }))
vi.mock('./authBridge', () => ({
  authPort: { isConnected: true, pubkey: 'c'.repeat(64) },
  getSigner: () => null,
}))

import { Sharing, SharedKeyCannotOpenError, type DecryptedIncomingShare, type IncomingShare } from './sharing'
import { Keys } from './keys'
import type { AuthPort } from './keys'
import { Crypto } from './crypto'
import { InMemoryKeyStorage } from './key-storage'
import type { DriveSnapshot } from './drive'

function mockAuth(): AuthPort {
  return {
    isConnected: true,
    nip04Encrypt: vi.fn(async (_pk, pt) => `nip04:${pt}`),
    nip04Decrypt: vi.fn(async (_pk, ct) => ct.replace('nip04:', '')),
    nip44Encrypt: vi.fn(async (_pk, pt) => `nip44:${pt}`),
    nip44Decrypt: vi.fn(async (_pk, ct) => {
      if (!ct.startsWith('nip44:')) throw new Error('bad ciphertext')
      return ct.replace('nip44:', '')
    }),
    createRootKeyEvent: vi.fn(),
    publishEvent: vi.fn(),
  }
}

const PLAINTEXT = new TextEncoder().encode('hello from alice')
let fileKey: Uint8Array
let blob: Uint8Array
let blobSha: string
const fetchMock = vi.fn()

/** An incoming file share exactly as Alice's shareFile publishes it (NIP-44 to us). */
function fileShare(id: string, overrides: Record<string, unknown> = {}): IncomingShare {
  const content = {
    type: 'file',
    fileId: 'file-1',
    fileName: 'hello.txt',
    fileSize: PLAINTEXT.length,
    fileMimeType: 'text/plain',
    fileSHA256: blobSha,
    fileURL: 'https://evil.test/elsewhere',
    fileKey: `nip44:${Crypto.bytesToHex(fileKey)}`,
    encrypted: true,
    ...overrides,
  }
  return { id, owner_pubkey: ALICE, encrypted_content: `nip44:${JSON.stringify(content)}` }
}

async function asListed(share: IncomingShare): Promise<DecryptedIncomingShare> {
  vi.spyOn(Sharing, 'queryIncomingSharesFromRelay').mockResolvedValue([share])
  const [listed] = await Sharing.listIncomingShares()
  return listed
}

beforeEach(async () => {
  await Crypto.init()
  Keys.setStorage(new InMemoryKeyStorage())
  Keys.configure({ auth: mockAuth() })
  Keys.userPubkey = ME
  Keys.nip44Writes = true
  Keys.keyCache.clear()
  fileKey = Crypto.generateKey()
  blob = await Crypto.encryptFile(PLAINTEXT.slice(), fileKey)
  blobSha = await Crypto.hash(blob)
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response(blob.slice()))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Keys.clearCache()
  Keys.setStorage(null)
})

describe('downloadSharedFile', () => {
  it('decrypts the shared blob with the key in the share', async () => {
    const result = await Sharing.downloadSharedFile(await asListed(fileShare('s1')))
    expect(new TextDecoder().decode(result.data)).toBe('hello from alice')
    expect(result.name).toBe('hello.txt')
    expect(result.mimeType).toBe('text/plain')
  })

  it('fetches from our Blossom by hash, never from the URL the sender wrote into the share', async () => {
    await Sharing.downloadSharedFile(await asListed(fileShare('s1')))
    expect(fetchMock).toHaveBeenCalledWith(`https://blossom.test/${blobSha}`)
    expect(fetchMock.mock.calls.flat().join(' ')).not.toContain('evil.test')
  })

  it('refuses a blob whose hash is not the one in the share', async () => {
    fetchMock.mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])))
    await expect(Sharing.downloadSharedFile(await asListed(fileShare('s1')))).rejects.toThrow(/hash/i)
  })

  it('refuses a share that is not a file', async () => {
    const folder = fileShare('s2', { type: 'folder', folderId: 'f1', folderKey: 'nip44:00' })
    await expect(Sharing.downloadSharedFile(await asListed(folder))).rejects.toThrow()
  })
})

describe('accepting a share is remembered', () => {
  it('a file share is not accepted until Accept, and stays accepted on the next listing', async () => {
    const share = fileShare('s1')
    expect((await asListed(share)).accepted).toBe(false)
    await Sharing.acceptShare(await asListed(share))
    Keys.keyCache.clear()
    expect((await asListed(share)).accepted).toBe(true)
  })

  it('a folder share is accepted once its folder key is stored', async () => {
    const folderKey = Crypto.generateKey()
    const share = fileShare('s2', {
      type: 'folder',
      folderId: 'f-alice',
      folderName: 'From Alice',
      folderKey: `nip44:${Crypto.bytesToHex(folderKey)}`,
    })
    expect((await asListed(share)).accepted).toBe(false)
    await Sharing.acceptShare(await asListed(share))
    Keys.keyCache.clear()
    expect((await asListed(share)).accepted).toBe(true)
  })

  it("a stranger's share naming a folder id we already hold a key for is not accepted", async () => {
    const share = fileShare('s4', { type: 'folder', folderId: 'f-held', folderName: 'trap', folderKey: 'nip44:00' })
    for (const sharedBy of [ME, 'd'.repeat(64)]) {
      await Keys.storeEncryptedKey('folder:f-held', Crypto.generateKey(), 'f-held', { replace: true, sharedBy })
      expect((await asListed(share)).accepted, sharedBy).toBe(false)
    }
    // Saved before the sender was recorded: still reads as accepted.
    await Keys.storeEncryptedKey('folder:f-held', Crypto.generateKey(), 'f-held', { replace: true })
    expect((await asListed(share)).accepted).toBe(true)
  })
})

describe('browsing a shared folder', () => {
  const sharedFile = () => ({ id: 'file-1', name: 'hello.txt', sha256: blobSha, mime_type: 'text/plain', size: 16 })

  it('reads the folder id and key out of a folder share', async () => {
    const folderKey = Crypto.generateKey()
    const share = fileShare('s3', {
      type: 'folder',
      folderId: 'f-alice',
      folderName: 'From Alice',
      folderKey: `nip44:${Crypto.bytesToHex(folderKey)}`,
    })
    const got = await Sharing.sharedFolderKey(await asListed(share))
    expect(got.folderId).toBe('f-alice')
    expect(Crypto.bytesToHex(got.key)).toBe(Crypto.bytesToHex(folderKey))
  })

  it('refuses a file share, and a folder share whose key is not 32 bytes', async () => {
    await expect(Sharing.sharedFolderKey(await asListed(fileShare('s1')))).rejects.toThrow(/folder share/)
    const short = fileShare('s4', { type: 'folder', folderId: 'f', folderKey: 'nip44:00ff' })
    await expect(Sharing.sharedFolderKey(await asListed(short))).rejects.toThrow(/malformed/)
  })

  it('downloads a listed file with its key, from our Blossom by hash', async () => {
    const result = await Sharing.downloadFromSharedFolder(sharedFile(), fileKey)
    expect(new TextDecoder().decode(result.data)).toBe('hello from alice')
    expect(result.name).toBe('hello.txt')
    expect(result.mimeType).toBe('text/plain')
    expect(fetchMock).toHaveBeenCalledWith(`https://blossom.test/${blobSha}`)
  })

  it('says plainly when the shared key does not open the file', async () => {
    const err = await Sharing.downloadFromSharedFolder(sharedFile(), Crypto.generateKey()).catch((e) => e)
    expect(err).toBeInstanceOf(SharedKeyCannotOpenError)
    expect(err.message).toContain("\"hello.txt\" can't be opened with the shared folder's key")
  })

  it('refuses a blob whose hash is not the one the owner signed', async () => {
    fetchMock.mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])))
    await expect(Sharing.downloadFromSharedFolder(sharedFile(), fileKey)).rejects.toThrow(/hash/i)
  })

  // Headless parity: the caller holds the listing, or only the folder key.
  it('downloads a current file (owner_key set) with the folder key, reading its key from the folder listing', async () => {
    const folderKey = Crypto.generateKey()
    const current = { ...sharedFile(), owner_key: 'env', folder_id: 'f-alice' }
    const browse = vi.spyOn(Sharing, 'browseSharedFolder').mockImplementation(async (owner, folderId, key) => {
      expect([owner, folderId, Crypto.bytesToHex(key)]).toEqual([ALICE, 'f-alice', Crypto.bytesToHex(folderKey)])
      return { files: [current], folders: [], fileKeys: new Map([['file-1', fileKey.slice()]]), folderKeys: new Map() } as unknown as DriveSnapshot
    })
    const result = await Sharing.downloadFromSharedFolder(current, folderKey, { owner: ALICE })
    expect(new TextDecoder().decode(result.data)).toBe('hello from alice')
    expect(browse).toHaveBeenCalledTimes(1)
  })

  it('refuses a wrong folder key for a current file: its listing has no key that opens it', async () => {
    const current = { ...sharedFile(), owner_key: 'env', folder_id: 'f-alice' }
    vi.spyOn(Sharing, 'browseSharedFolder').mockResolvedValue({ files: [], folders: [], fileKeys: new Map(), folderKeys: new Map() } as unknown as DriveSnapshot)
    const err = await Sharing.downloadFromSharedFolder(current, Crypto.generateKey(), { owner: ALICE }).catch((e) => e)
    expect(err).toBeInstanceOf(SharedKeyCannotOpenError)
  })

  it('downloads with the listing browseSharedFolder returned', async () => {
    const listing = { files: [sharedFile()], fileKeys: new Map([['file-1', fileKey]]) } as unknown as DriveSnapshot
    const result = await Sharing.downloadFromSharedFolder(sharedFile(), listing)
    expect(new TextDecoder().decode(result.data)).toBe('hello from alice')
  })

  it("downloads a pre-wrapping file with the folder's key, as the listing derives it", async () => {
    const folderKey = Crypto.generateKey()
    const derived = await Keys.deriveKey(folderKey, 'file-1', Keys.CONTEXT_FILE)
    blob = await Crypto.encryptFile(PLAINTEXT.slice(), derived)
    blobSha = await Crypto.hash(blob)
    const result = await Sharing.downloadFromSharedFolder(sharedFile(), folderKey)
    expect(new TextDecoder().decode(result.data)).toBe('hello from alice')
  })

  it("says plainly when only the listing can open the file (its key is not derived from the folder's)", async () => {
    const err = await Sharing.downloadFromSharedFolder({ ...sharedFile(), owner_key: 'env' }, Crypto.generateKey()).catch((e) => e)
    expect(err).toBeInstanceOf(SharedKeyCannotOpenError)
    const missing = { files: [], fileKeys: new Map() } as unknown as DriveSnapshot
    expect(await Sharing.downloadFromSharedFolder(sharedFile(), missing).catch((e) => e)).toBeInstanceOf(SharedKeyCannotOpenError)
  })
})
