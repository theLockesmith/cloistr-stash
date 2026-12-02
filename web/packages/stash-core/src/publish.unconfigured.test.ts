import { describe, it, expect, vi } from 'vitest'
import { publicBlobUrl, publicUrlForFile, publishPublicly, PUBLIC_BLOB_HOST } from './publish'
import { MissingConfigError } from './serviceConfig'

// Fail-closed config: with no blob host configured (no /config.js value, no
// VITE_BLOSSOM_URL), Stash must never fall back to a production host.
describe('public blob links with no blob host configured', () => {
  it('has no host at all, rather than a production default', () => {
    expect(PUBLIC_BLOB_HOST).toBe('')
  })

  it('refuses to build a public URL, naming the missing setting', () => {
    expect(() => publicBlobUrl('abc123')).toThrow(MissingConfigError)
    expect(() => publicBlobUrl('abc123')).toThrow(/CLOISTR_BLOSSOM_URL/)
  })

  it('shows no public link for a file instead of a guessed one', () => {
    const file = { sha256: 'x', name: 'y', plaintext_hash: 'abc123' }
    expect(publicUrlForFile(file as never)).toBeNull()
  })

  it('refuses to publish before reading or uploading anything', async () => {
    const getPlaintext = vi.fn(async () => new Uint8Array([1, 2, 3]))
    await expect(publishPublicly({ sha256: 'x', name: 'y' } as never, getPlaintext)).rejects.toThrow(
      MissingConfigError,
    )
    expect(getPlaintext).not.toHaveBeenCalled()
  })
})
