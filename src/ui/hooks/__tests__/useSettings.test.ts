import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { useSettings, resetSettingsStoreForTest } from '../useSettings.js'

const mockFetch = vi.fn()

beforeEach(() => {
  resetSettingsStoreForTest()
  vi.stubGlobal('fetch', mockFetch)
})

afterEach(() => {
  resetSettingsStoreForTest()
  vi.unstubAllGlobals()
})

const defaultSettings = {
  defaultMode: 'web',
  staged: true,
  untracked: true,
  diffStyle: 'split',
  defaultTabSize: 4,
  theme: 'rose-pine',
  editorIDE: 'default',
  lineDiffType: 'word',
  lineWrap: false,
  diffIndicators: 'classic',
  showLineNumbers: true,
  hunkSeparators: 'line-info',
  lineHoverHighlight: 'both',
  fontSize: 14,
  expandContextByDefault: false,
  collapsedContextThreshold: 10,
  expansionLineCount: 20,
  haptics: true,
  sounds: true,
  uiFont: null,
  monoFont: null,
  density: 'comfortable',
  autoCollapseLineThreshold: 400,
  requireViewAllBeforeSend: false,
  showStatusBar: true,
  savedReplies: [],
  ignoreSpaceChange: false,
  ignoreAllSpace: false,
  editDiagnostics: false,
  codeIntel: true,
  editPrediction: false,
  aiModel: null,
  aiReasoningEffort: null,
  aiServiceTier: null,
  aiRailWidth: 360,
  aiPrivacyAcknowledged: false,
  aiSettingsExpanded: false,
}

describe('useSettings', () => {
  it('preserves an explicit code-intel opt-out', async () => {
    mockFetch.mockResolvedValue({ json: () => Promise.resolve({ codeIntel: false }) })
    const { result } = renderHook(() => useSettings())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.settings.codeIntel).toBe(false)
  })
  beforeEach(() => {
    mockFetch.mockReset()
  })

  it('uses defaults initially and loads from API', async () => {
    const apiSettings = { staged: false, untracked: true, diffStyle: 'unified', defaultTabSize: 2 }
    mockFetch.mockResolvedValue({
      json: () => Promise.resolve(apiSettings),
    })

    const { result } = renderHook(() => useSettings())

    expect(result.current.settings).toEqual(defaultSettings)
    expect(result.current.loaded).toBe(false)

    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.settings).toEqual({ ...defaultSettings, ...apiSettings })
  })

  it('marks as loaded even on fetch error', async () => {
    mockFetch.mockRejectedValue(new Error('Network error'))

    const { result } = renderHook(() => useSettings())

    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.settings).toEqual(defaultSettings)
  })

  it('updateSettings merges and persists', async () => {
    const apiSettings = { ...defaultSettings }
    mockFetch.mockResolvedValue({
      json: () => Promise.resolve(apiSettings),
    })

    const { result } = renderHook(() => useSettings())
    await waitFor(() => expect(result.current.loaded).toBe(true))

    mockFetch.mockResolvedValue({
      json: () => Promise.resolve({ ...apiSettings, staged: false, defaultTabSize: 8 }),
    })

    await act(async () => {
      result.current.updateSettings({ staged: false, defaultTabSize: 8 })
    })

    expect(result.current.settings.staged).toBe(false)
    expect(result.current.settings.defaultTabSize).toBe(8)
    expect(result.current.settings.untracked).toBe(true)

    // Persistence is debounced and sends the merged partial patch.
    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ staged: false, defaultTabSize: 8 }),
      }),
    )
  })

  it('shares one store across consumers, dedupes initial fetch, and merges concurrent patches', async () => {
    mockFetch.mockResolvedValue({
      json: () => Promise.resolve(defaultSettings),
    })

    const first = renderHook(() => useSettings())
    const second = renderHook(() => useSettings())
    await waitFor(() => expect(first.result.current.loaded).toBe(true))
    expect(second.result.current.loaded).toBe(true)

    const getCalls = mockFetch.mock.calls.filter(([url]) => url === '/api/settings')
    expect(getCalls).toHaveLength(1)

    const savedReplies = [{ id: 'r1', title: 'LGTM', body: 'Looks good!' }]
    act(() => {
      first.result.current.updateSettings({ diffStyle: 'unified' })
      second.result.current.updateSettings({ savedReplies })
    })

    expect(first.result.current.settings.diffStyle).toBe('unified')
    expect(first.result.current.settings.savedReplies).toEqual(savedReplies)
    expect(second.result.current.settings.diffStyle).toBe('unified')
    expect(second.result.current.settings.savedReplies).toEqual(savedReplies)

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diffStyle: 'unified', savedReplies }),
      }),
    )
  })

  it('flushes pending patches with keepalive on pagehide and visibilitychange hidden', async () => {
    mockFetch.mockResolvedValue({
      json: () => Promise.resolve(defaultSettings),
    })

    const { result } = renderHook(() => useSettings())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    mockFetch.mockClear()

    act(() => {
      result.current.updateSettings({ diffStyle: 'unified' })
      window.dispatchEvent(new Event('pagehide'))
    })

    expect(mockFetch).toHaveBeenCalledWith('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diffStyle: 'unified' }),
      keepalive: true,
    })

    mockFetch.mockClear()
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    })
    try {
      act(() => {
        result.current.updateSettings({ lineWrap: true })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(mockFetch).toHaveBeenCalledWith('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lineWrap: true }),
        keepalive: true,
      })
    } finally {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      })
    }
  })

  it('preserves pending local updates made before initial GET resolves', async () => {
    let resolveGet!: (value: { json: () => Promise<Partial<typeof defaultSettings>> }) => void
    mockFetch.mockReturnValueOnce(new Promise((resolve) => { resolveGet = resolve }))

    const { result } = renderHook(() => useSettings())
    act(() => {
      result.current.updateSettings({ diffStyle: 'unified' })
    })
    await act(async () => {
      resolveGet({ json: () => Promise.resolve({ diffStyle: 'split', fontSize: 16 }) })
    })

    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.settings.diffStyle).toBe('unified')
    expect(result.current.settings.fontSize).toBe(16)
  })

  it('preserves local updates flushed before initial GET resolves', async () => {
    let resolveGet!: (value: { json: () => Promise<Partial<typeof defaultSettings>> }) => void
    mockFetch
      .mockReturnValueOnce(new Promise((resolve) => { resolveGet = resolve }))
      .mockResolvedValue({ json: () => Promise.resolve({ ok: true }) })

    const { result } = renderHook(() => useSettings())
    act(() => {
      result.current.updateSettings({ diffStyle: 'unified' })
      window.dispatchEvent(new Event('pagehide'))
    })
    await act(async () => {
      resolveGet({ json: () => Promise.resolve({ diffStyle: 'split', fontSize: 18 }) })
    })

    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.settings.diffStyle).toBe('unified')
    expect(result.current.settings.fontSize).toBe(18)
  })

  it('mirrors global AI preferences into the surface settings copy', async () => {
    mockFetch.mockResolvedValue({ json: () => Promise.resolve(defaultSettings) })
    const { result } = renderHook(() => useSettings())
    await waitFor(() => expect(result.current.loaded).toBe(true))

    act(() => {
      window.dispatchEvent(new CustomEvent('diffing-ai-settings', {
        detail: { aiModel: 'cursor/runtime-key/cursor/sonnet' },
      }))
    })

    expect(result.current.settings.aiModel).toBe('cursor/runtime-key/cursor/sonnet')
  })
})
