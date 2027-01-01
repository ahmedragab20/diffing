import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearDraft, flushDraftsNow, getDraft, setDraft } from '../drafts'
import { flushUiStateNow } from '../utils/uiState'

describe('drafts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('returns the latest body before the debounced write lands', () => {
    setDraft('typed just now', 'k1')
    expect(getDraft('k1')).toBe('typed just now')
    vi.advanceTimersByTime(600)
    expect(getDraft('k1')).toBe('typed just now')
  })

  it('does not resurrect a draft cleared while its write was pending', () => {
    setDraft('submitted body', 'k2')
    clearDraft('k2')
    vi.advanceTimersByTime(600)
    expect(getDraft('k2')).toBeNull()
  })

  it('flushes pending drafts and uiState immediately on flushDraftsNow/flushUiStateNow and pagehide', () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockClear()
    setDraft('unsaved draft', 'k3')
    flushDraftsNow()
    flushUiStateNow({ keepalive: true })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui-state',
      expect.objectContaining({
        method: 'PUT',
        keepalive: true,
        body: expect.stringContaining('unsaved draft'),
      }),
    )

    fetchMock.mockClear()
    setDraft('hidden draft', 'k4')
    window.dispatchEvent(new Event('pagehide'))
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui-state',
      expect.objectContaining({
        method: 'PUT',
        keepalive: true,
        body: expect.stringContaining('hidden draft'),
      }),
    )
  })
})
