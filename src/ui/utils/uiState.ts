let globalUiState: Record<string, any> = {}

export async function initUiState(): Promise<void> {
  try {
    const res = await fetch('/api/ui-state')
    if (res.ok) {
      globalUiState = await res.json()
    }
  } catch (err) {
    console.error('Failed to load UI state:', err)
  }
}

export function getUiStateItem(key: string): string | null {
  const val = globalUiState[key]
  if (val === undefined || val === null) return null
  return String(val)
}

let pendingUpdates: Record<string, any> = {}
let saveTimeout: ReturnType<typeof setTimeout> | null = null
const beforeFlushHooks = new Set<() => void>()
let flushListenersAttached = false

/** Register a hook that writes pending state into uiState before exit flush. */
export function registerUiStateBeforeFlush(hook: () => void): () => void {
  ensureFlushListeners()
  beforeFlushHooks.add(hook)
  return () => {
    beforeFlushHooks.delete(hook)
  }
}

export function flushUiStateNow(opts?: { keepalive?: boolean }): void {
  if (saveTimeout) {
    clearTimeout(saveTimeout)
    saveTimeout = null
  }
  if (Object.keys(pendingUpdates).length === 0) return
  const updates = { ...pendingUpdates }
  pendingUpdates = {}

  fetch('/api/ui-state', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
    ...(opts?.keepalive ? { keepalive: true } : {}),
  }).catch((err) => {
    console.error('Failed to save UI state:', err)
  })
}

function flushOnHide() {
  for (const hook of beforeFlushHooks) {
    try {
      hook()
    } catch {
      /* ignore */
    }
  }
  flushUiStateNow({ keepalive: true })
}

function ensureFlushListeners() {
  if (flushListenersAttached || typeof window === 'undefined') return
  flushListenersAttached = true
  window.addEventListener('pagehide', flushOnHide)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushOnHide()
    })
  }
}

ensureFlushListeners()

export function setUiStateItem(key: string, value: string): void {
  ensureFlushListeners()
  globalUiState[key] = value
  pendingUpdates[key] = value

  if (!saveTimeout) {
    saveTimeout = setTimeout(() => flushUiStateNow(), 200)
  }
}

export function removeUiStateItem(key: string): void {
  ensureFlushListeners()
  delete globalUiState[key]
  pendingUpdates[key] = null

  if (!saveTimeout) {
    saveTimeout = setTimeout(() => flushUiStateNow(), 200)
  }
}
