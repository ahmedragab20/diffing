import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../session-auth.js', () => ({ liveEventSourceUrl: () => '/api/live' }))

class FakeEventSource extends EventTarget {
  static CLOSED = 2
  static CONNECTING = 0
  static OPEN = 1
  static instances: FakeEventSource[] = []
  readyState = FakeEventSource.CONNECTING
  close = vi.fn(() => {
    this.readyState = FakeEventSource.CLOSED
  })

  constructor(public url: string) {
    super()
    FakeEventSource.instances.push(this)
  }

  open() {
    this.readyState = FakeEventSource.OPEN
    this.dispatchEvent(new Event('open'))
  }

  failClosed() {
    this.readyState = FakeEventSource.CLOSED
    this.dispatchEvent(new Event('error'))
  }

  emit(event: string, data: string) {
    this.dispatchEvent(new MessageEvent(event, { data }))
  }
}

let subscriptions: (() => void)[] = []

beforeEach(() => {
  vi.resetModules()
  FakeEventSource.instances = []
  subscriptions = []
  vi.stubGlobal('EventSource', FakeEventSource)
})

afterEach(() => {
  for (const unsubscribe of subscriptions) unsubscribe()
  vi.unstubAllGlobals()
})

describe('shared live channel reconnect', () => {
  it('ignores the first open and announces a later open exactly once', async () => {
    const { subscribeLive } = await import('../live')
    const reconnect = vi.fn()
    const change = vi.fn()
    subscriptions.push(subscribeLive('reconnect', reconnect), subscribeLive('change', change))
    expect(FakeEventSource.instances).toHaveLength(1)
    const source = FakeEventSource.instances[0]
    source.open()
    expect(reconnect).not.toHaveBeenCalled()
    source.emit('change', 'initial change')
    expect(change).toHaveBeenCalledExactlyOnceWith('initial change')
    source.open()
    expect(reconnect).toHaveBeenCalledOnce()
    change.mockClear()
    source.emit('change', 'after reconnect')
    expect(change).toHaveBeenCalledExactlyOnceWith('after reconnect')
  })

  it('closes only after the last unsubscribe and starts a fresh connection without a reconnect event', async () => {
    const { subscribeLive } = await import('../live')
    const reconnect = vi.fn()
    const change = vi.fn()
    const offReconnect = subscribeLive('reconnect', reconnect)
    const offChange = subscribeLive('change', change)
    subscriptions.push(offReconnect, offChange)
    const first = FakeEventSource.instances[0]
    first.open()
    first.open()
    expect(reconnect).toHaveBeenCalledOnce()
    offReconnect()
    expect(first.close).not.toHaveBeenCalled()
    offChange()
    expect(first.close).toHaveBeenCalledOnce()
    reconnect.mockClear()
    subscriptions.push(subscribeLive('reconnect', reconnect), subscribeLive('change', change))
    expect(FakeEventSource.instances).toHaveLength(2)
    const fresh = FakeEventSource.instances[1]
    fresh.open()
    expect(reconnect).not.toHaveBeenCalled()
    fresh.emit('change', 'fresh change')
    expect(change).toHaveBeenCalledExactlyOnceWith('fresh change')
  })

  it('reconnects with bounded exponential backoff after CLOSED error and cancels on last unsubscribe', async () => {
    vi.useFakeTimers()
    try {
      const { subscribeLive } = await import('../live')
      const reconnect = vi.fn()
      const off = subscribeLive('reconnect', reconnect)
      subscriptions.push(off)

      const first = FakeEventSource.instances[0]
      first.open()
      expect(reconnect).not.toHaveBeenCalled()

      // First CLOSED error schedules 500ms retry
      first.failClosed()
      expect(first.close).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(499)
      expect(FakeEventSource.instances).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(FakeEventSource.instances).toHaveLength(2)

      // Next CLOSED errors back off: 1000 -> 2000 -> 4000 -> 5000 (capped)
      for (const expectedDelay of [1000, 2000, 4000, 5000, 5000]) {
        const current = FakeEventSource.instances[FakeEventSource.instances.length - 1]
        const before = FakeEventSource.instances.length
        current.failClosed()
        vi.advanceTimersByTime(expectedDelay - 1)
        expect(FakeEventSource.instances).toHaveLength(before)
        vi.advanceTimersByTime(1)
        expect(FakeEventSource.instances).toHaveLength(before + 1)
      }

      const recovered = FakeEventSource.instances[FakeEventSource.instances.length - 1]
      recovered.open()
      expect(reconnect).toHaveBeenCalledOnce()

      // Disconnect clears pending reconnect timer
      const countBefore = FakeEventSource.instances.length
      recovered.failClosed()
      off()
      vi.advanceTimersByTime(10_000)
      expect(FakeEventSource.instances).toHaveLength(countBefore)
    } finally {
      vi.useRealTimers()
    }
  })
})
