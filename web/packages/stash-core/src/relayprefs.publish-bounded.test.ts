import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { PublishTimeoutError, PUBLISH_TIMEOUT_MS } from '@cloistr/collab-common/core'
import { RelayPrefs } from './relayprefs'
import type { SignedEvent } from './relay'

// Saving relay preferences writes straight to each of the user's other relays
// over its own socket (not the shared bounded Relay module), so it carries its
// own bound: every outcome settles, a silent relay as PublishTimeoutError.

class FakeSocket {
  static OPEN = 1
  static last: FakeSocket
  readyState = 0
  sent: unknown[][] = []
  closed = false
  onopen: (() => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((m: { data: string }) => void) | null = null
  constructor(public url: string) {
    FakeSocket.last = this
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw))
  }
  close() {
    this.closed = true
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
}

const event = { id: 'e1', pubkey: 'p', created_at: 1, kind: 10002, tags: [], content: '', sig: 's' } as SignedEvent
const OTHER = 'wss://other.relay.test'

function track(p: Promise<unknown>) {
  const state: { result: unknown } = { result: 'pending' }
  p.then(
    (v) => (state.result = { ok: v }),
    (e) => (state.result = e),
  )
  return state
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('RelayPrefs.publishToRelay is bounded', () => {
  it('fails with PublishTimeoutError, and closes the socket, when a relay connects but never answers', async () => {
    const state = track(RelayPrefs.publishToRelay(OTHER, event))
    FakeSocket.last.open()
    expect(FakeSocket.last.sent).toEqual([['EVENT', event]])

    await vi.advanceTimersByTimeAsync(PUBLISH_TIMEOUT_MS - 1)
    expect(state.result).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    expect(state.result).toBeInstanceOf(PublishTimeoutError)
    expect(FakeSocket.last.closed).toBe(true)
  })

  it('fails with PublishTimeoutError when the socket never opens', async () => {
    const state = track(RelayPrefs.publishToRelay(OTHER, event))
    await vi.advanceTimersByTimeAsync(PUBLISH_TIMEOUT_MS)
    expect(state.result).toBeInstanceOf(PublishTimeoutError)
    expect(FakeSocket.last.closed).toBe(true)
  })

  it('fails at once when the relay hangs up without answering, not at the timer', async () => {
    const state = track(RelayPrefs.publishToRelay(OTHER, event))
    FakeSocket.last.open()
    FakeSocket.last.onclose?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(state.result).toBeInstanceOf(Error)
    expect((state.result as Error).message).toMatch(/closed/i)
  })

  it('still succeeds on an OK, and a later close changes nothing', async () => {
    const state = track(RelayPrefs.publishToRelay(OTHER, event))
    const ws = FakeSocket.last
    ws.open()
    ws.onmessage?.({ data: JSON.stringify(['OK', 'e1', true, '']) })
    ws.onclose?.()
    await vi.advanceTimersByTimeAsync(PUBLISH_TIMEOUT_MS)
    expect(state.result).toEqual({ ok: { success: true } })
  })

  it('reports a rejection with the relay\'s reason', async () => {
    const state = track(RelayPrefs.publishToRelay(OTHER, event))
    FakeSocket.last.open()
    FakeSocket.last.onmessage?.({ data: JSON.stringify(['OK', 'e1', false, 'blocked: no']) })
    await vi.advanceTimersByTimeAsync(0)
    expect((state.result as Error).message).toBe('blocked: no')
  })
})
