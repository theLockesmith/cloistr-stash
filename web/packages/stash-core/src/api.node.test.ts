// Headless use (plain Node, no window): signed own-data reads take their
// absolute URL from the configured base URL.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { API } from './api'

afterEach(() => {
  vi.unstubAllGlobals()
  API.baseURL = ''
  API.httpAuth = null
  API.ownReadsNeedSignature = false
})

describe('API.ownGet without a browser', () => {
  it('signs the absolute URL built from the configured base URL', async () => {
    expect(typeof (globalThis as { window?: unknown }).window).toBe('undefined')
    const fetchMock = vi.fn(async (_u: string, init?: RequestInit) =>
      new Response('{}', { status: init?.headers ? 200 : 401 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const signed: string[] = []
    API.baseURL = 'https://stash.example'
    API.httpAuth = async (url) => {
      signed.push(url)
      return 'Nostr x'
    }

    const res = await API.ownGet(`${API.baseURL}/api/keyring?pubkey=abc`)

    expect(res.status).toBe(200)
    expect(signed).toEqual(['https://stash.example/api/keyring?pubkey=abc'])
    expect(fetchMock.mock.calls[1]).toEqual([
      'https://stash.example/api/keyring?pubkey=abc',
      { headers: { Authorization: 'Nostr x' } },
    ])
  })

  it('with no base URL configured, says what is missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })))
    API.httpAuth = async () => 'Nostr x'
    await expect(API.ownGet('/api/keyring?pubkey=abc')).rejects.toThrow(/base URL/)
  })
})
