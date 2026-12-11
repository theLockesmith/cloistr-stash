// Only our own files can be shared: file keys are found by folder and file id,
// so whose file it is comes from its event's author, checked before any key is
// looked up. Real Keys + Crypto; relay and signer are stubbed.
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'

const { ME, OTHER, published } = vi.hoisted(() => ({
  ME: '4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766',
  OTHER: 'e'.repeat(64),
  published: [] as Array<{ kind: number; tags?: string[][] }>,
}))

vi.mock('./relay', () => ({ Relay: { subscribe: async () => [], query: async () => [] } }))
vi.mock('./authBridge', () => ({
  authPort: {
    isConnected: true,
    pubkey: ME,
    signEvent: async (e: Record<string, unknown>) => ({ ...e, id: 'id', sig: 'sig', pubkey: ME }),
    publishEvent: async (e: { kind: number }) => {
      published.push(e)
    },
    nip04Encrypt: async () => 'enc',
  },
  getSigner: () => ({}),
}))

import { Keys } from './keys'
import type { AuthPort } from './keys'
import { Crypto } from './crypto'
import { InMemoryKeyStorage } from './key-storage'
import { Sharing } from './sharing'
import { Collaboration, type CollabFile, type CollabSession } from './collaboration'
import type { StashFile } from './types'
import { InvalidRecipientError } from './recipient'
import { nip19 } from 'nostr-tools'

const RECIPIENT = 'c'.repeat(64)
const hex = (k: Uint8Array) => Crypto.bytesToHex(k)
const file = (over: Partial<StashFile>): StashFile => ({
  id: 'file-1',
  folder: 'f-1',
  name: 'x.txt',
  sha256: 'a'.repeat(64),
  ...over,
})

let encrypt: MockInstance<typeof Sharing.encryptForRecipient>

beforeEach(async () => {
  await Crypto.init()
  Keys.setStorage(new InMemoryKeyStorage())
  const auth: AuthPort = {
    isConnected: true,
    nip04Encrypt: vi.fn(async (_pk, pt) => `nip04:${pt}`),
    nip04Decrypt: vi.fn(async (_pk, ct) => ct.replace('nip04:', '')),
    nip44Encrypt: vi.fn(async (_pk, pt) => `nip44:${pt}`),
    nip44Decrypt: vi.fn(async (_pk, ct) => ct.replace('nip44:', '')),
    createRootKeyEvent: vi.fn(),
    publishEvent: vi.fn(),
  }
  Keys.configure({ auth })
  Keys.userPubkey = ME
  Keys.nip44Writes = true
  Keys.keyCache.clear()
  published.length = 0
  await Keys.storeEncryptedKey('root', Crypto.generateKey(), null)
  await Keys.generateFolderKey('f-1')
  encrypt = vi.spyOn(Sharing, 'encryptForRecipient')
})

afterEach(() => {
  vi.restoreAllMocks()
  Collaboration.sessions.clear()
  Collaboration.deps = null
  Keys.clearCache()
  Keys.storage = null
})

describe('sharing a file', () => {
  it('our own file shares, with its key', async () => {
    const key = hex(await Keys.deriveFileKey('f-1', 'file-1'))
    await Sharing.shareFile(file({ pubkey: ME }), RECIPIENT)
    expect(encrypt.mock.calls[0]).toEqual([RECIPIENT, key])
    expect(published.map((e) => e.kind)).toEqual([30080])
  })

  it.each([
    ['by someone else, with our ids', { pubkey: OTHER }],
    ['by someone else, with our ids and owner key', { pubkey: OTHER, owner_key: 'our-envelope' }],
    ['of unknown author', {}],
  ])('a file %s is refused before any key is looked up', async (_name, over) => {
    const lookup = vi.spyOn(Keys, 'getFileKey').mockImplementation(async () => Crypto.generateKey())
    const out = await Sharing.shareFile(file(over), RECIPIENT).catch((e: unknown) => e)
    expect(encrypt).not.toHaveBeenCalled()
    expect(published).toEqual([])
    expect(lookup).not.toHaveBeenCalled()
    expect((out as Error).message).toMatch(/only the owner/)
  })

  it('a timed share has the same check', async () => {
    await expect(Sharing.createTimedAllowance(file({ pubkey: OTHER }), RECIPIENT, 60)).rejects.toThrow(/only the owner/)
    expect(published).toEqual([])
  })
})

describe('inviting a collaborator', () => {
  // As App.tsx wires it: the session's file goes to Sharing.shareFile as it is.
  const invite = (over: Partial<StashFile>) => {
    Collaboration.configure({
      shareFile: (f, to, opts) => Sharing.shareFile(f as StashFile, to, opts as never).then(() => undefined),
    })
    Collaboration.sessions.set('file-1', { id: 'file-1:s', fileId: 'file-1', file: file(over) as CollabFile } as CollabSession)
    return Collaboration.inviteCollaborator('file-1', RECIPIENT)
  }

  it('our own file is shared', async () => {
    vi.spyOn(Collaboration, 'sendSignalingMessage').mockResolvedValue()
    await invite({ pubkey: ME })
    expect(published.map((e) => e.kind)).toEqual([30080])
  })

  it("someone else's file is refused, and no invitation is sent", async () => {
    const signal = vi.spyOn(Collaboration, 'sendSignalingMessage').mockResolvedValue()
    await expect(invite({ pubkey: OTHER })).rejects.toThrow(/only the owner/)
    expect(signal).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })
})

describe('public links and revoking', () => {
  it("our own file gets a public link; someone else's is refused before any key is looked up", async () => {
    const own = await Sharing.generatePublicLink(file({ pubkey: ME }), 'https://stash.test')
    expect(own.url).toMatch(/^https:\/\/stash\.test\/public\//)
    const lookup = vi.spyOn(Keys, 'getFileKey')
    for (const over of [{ pubkey: OTHER }, {}]) {
      await expect(Sharing.generatePublicLink(file(over), 'https://stash.test')).rejects.toThrow(/only the owner/)
      await expect(Sharing.createExpiringLink(file(over), 'https://stash.test', 60)).rejects.toThrow(/only the owner/)
    }
    expect(lookup).not.toHaveBeenCalled()
  })

  it("revoking someone else's file is refused before anything is fetched or looked up", async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(1)))
    vi.stubGlobal('fetch', fetchMock)
    const lookup = vi.spyOn(Keys, 'getFileKey')
    for (const over of [{ pubkey: OTHER }, {}]) {
      await expect(Sharing.revokeAndReencryptFile(file(over))).rejects.toThrow(/only the owner/)
    }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    expect(published).toEqual([])
    vi.unstubAllGlobals()
  })
})

describe('recipients', () => {
  const HEX = 'c'.repeat(64)
  const NPUB = nip19.npubEncode(HEX)
  const pTag = () => published.find((e) => e.kind === 30080)?.tags?.find((t) => t[0] === 'p')?.[1]

  it.each([
    ['an npub', NPUB],
    ['an npub with spaces around it', `  ${NPUB} `],
    ['upper-case hex', HEX.toUpperCase()],
  ])('%s is shared with as its hex key', async (_name, input) => {
    await Sharing.shareFile(file({ pubkey: ME }), input)
    expect(pTag()).toBe(HEX)
    expect(encrypt.mock.calls[0][0]).toBe(HEX)
  })

  it.each([
    ['a malformed npub', NPUB.slice(0, -2) + 'qq'],
    ['an nsec', nip19.nsecEncode(new Uint8Array(32).fill(1))],
    ['short hex', 'c'.repeat(63)],
    ['empty', '  '],
  ])('%s is refused and nothing is published', async (_name, input) => {
    await expect(Sharing.shareFile(file({ pubkey: ME }), input)).rejects.toBeInstanceOf(InvalidRecipientError)
    expect(encrypt).not.toHaveBeenCalled()
    expect(published).toEqual([])
  })

  it('an editor invite with an npub shares and signals to the hex key', async () => {
    const signal = vi.spyOn(Collaboration, 'sendSignalingMessage').mockResolvedValue()
    Collaboration.configure({
      shareFile: (f, to, opts) => Sharing.shareFile(f as StashFile, to, opts as never).then(() => undefined),
    })
    Collaboration.sessions.set('file-1', { id: 'file-1:s', fileId: 'file-1', file: file({ pubkey: ME }) as CollabFile } as CollabSession)
    await Collaboration.inviteCollaborator('file-1', NPUB)
    expect(pTag()).toBe(HEX)
    expect(signal.mock.calls[0][1]).toBe(HEX)
    await expect(Collaboration.inviteCollaborator('file-1', 'not-a-key')).rejects.toBeInstanceOf(InvalidRecipientError)
    expect(signal).toHaveBeenCalledTimes(1)
  })
})
