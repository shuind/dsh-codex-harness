/** Ephemeral in-memory per-session OpenAI API Pro mode flags (never persisted). */

import { symbols, type Context } from '@deepseek-ai/cordis'

const MAX_SESSION_ENTRIES = 256
const MAX_SESSION_ID_LENGTH = 256

export interface SessionProModeStore {
  get(sessionId: string | undefined): boolean
  set(sessionId: string, enabled: boolean): boolean
  delete(sessionId: string): void
  clear(): void
  readonly size: number
}

function normalizeSessionId(sessionId: unknown): string | undefined {
  if (typeof sessionId !== 'string') return undefined
  const trimmed = sessionId.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SESSION_ID_LENGTH) return undefined
  return trimmed
}

export function createSessionProModeStore(maxEntries = MAX_SESSION_ENTRIES): SessionProModeStore {
  const enabledSessions = new Map<string, true>()

  return {
    get(sessionId: string | undefined): boolean {
      const key = normalizeSessionId(sessionId)
      if (key === undefined) return false
      if (!enabledSessions.has(key)) return false
      // Refresh LRU position on active lookup.
      enabledSessions.delete(key)
      enabledSessions.set(key, true)
      return true
    },

    set(sessionId: string, enabled: boolean): boolean {
      const key = normalizeSessionId(sessionId)
      if (key === undefined) throw new Error('invalid-session-id')
      if (!enabled) {
        enabledSessions.delete(key)
        return false
      }
      if (enabledSessions.has(key)) enabledSessions.delete(key)
      while (enabledSessions.size >= maxEntries) {
        const oldest = enabledSessions.keys().next().value
        if (oldest === undefined) break
        enabledSessions.delete(oldest)
      }
      enabledSessions.set(key, true)
      return true
    },

    delete(sessionId: string): void {
      const key = normalizeSessionId(sessionId)
      if (key !== undefined) enabledSessions.delete(key)
    },

    clear(): void {
      enabledSessions.clear()
    },

    get size(): number {
      return enabledSessions.size
    },
  }
}

const storesByRoot = new WeakMap<object, SessionProModeStore>()

/** Resolve the ephemeral Pro-mode store bound to this Cordis root context. */
export function proModeStoreFor(ctx: Context | object): SessionProModeStore {
  const symbolRoot = (ctx as Record<PropertyKey, unknown>)[symbols.root]
  let root: object
  if (typeof symbolRoot === 'object' && symbolRoot !== null) {
    root = symbolRoot
  } else {
    root = ctx
    try {
      const legacy = (ctx as { root?: unknown }).root
      if (typeof legacy === 'object' && legacy !== null) root = legacy
    } catch {
      // Cordis 4.2 rejects unknown string properties on Context proxies.
    }
  }
  let store = storesByRoot.get(root)
  if (store === undefined) {
    store = createSessionProModeStore()
    storesByRoot.set(root, store)
  }
  return store
}
