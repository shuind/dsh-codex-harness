import {
  nextOpenAICodexOverrides,
  OPENAI_CODEX_SETTINGS_NAMESPACE,
} from '../contracts/ui-contracts.ts'
import type {
  CodexConnectScope,
  CodexConnectSnapshot,
  CodexSubagentModelCatalog,
  LlmProvidersMap,
  LlmProvidersScope,
  PresetCatalog,
} from '../contracts/ui-contracts.ts'
import type { CodexScope, CodexSettingsSnapshot } from './index.tsx'
import type { PresetManagerActions } from './preset-manager.tsx'
import type { PresetPromptCatalog, PresetToolCatalog, ToolLibraryCatalog } from '../contracts/tool-policy-contract.ts'

const catalogs = new WeakMap<PresetManagerActions, PresetCatalog>()
const catalogRequests = new WeakMap<PresetManagerActions, Promise<PresetCatalog>>()

export function cachedPresetCatalog(manager: PresetManagerActions): PresetCatalog | undefined {
  return catalogs.get(manager)
}

export function cachePresetCatalog(manager: PresetManagerActions, catalog: PresetCatalog): void {
  catalogs.set(manager, catalog)
}

/** One cache and one in-flight catalog read for every surface using this manager. */
export function requestPresetCatalog(manager: PresetManagerActions, refresh = false): Promise<PresetCatalog> {
  const pending = catalogRequests.get(manager)
  if (pending !== undefined) return pending
  const cached = catalogs.get(manager)
  if (!refresh && cached !== undefined) return Promise.resolve(cached)
  const request = (async () => {
    await manager.ready
    const result = await manager.remote.codexPresetEditor.catalog()
    if (!result.ok) throw new Error(result.error.message ?? 'preset-catalog-unavailable')
    catalogs.set(manager, result.value)
    return result.value
  })()
  catalogRequests.set(manager, request)
  void request.finally(() => {
    if (catalogRequests.get(manager) === request) catalogRequests.delete(manager)
  }).catch(() => {})
  return request
}

const toolCatalogs = new WeakMap<PresetManagerActions, Map<string, PresetToolCatalog>>()
const toolRequests = new WeakMap<PresetManagerActions, Map<string, Promise<PresetToolCatalog>>>()

export function cachedPresetTools(manager: PresetManagerActions, id: string): PresetToolCatalog | undefined {
  return toolCatalogs.get(manager)?.get(id)
}

export function invalidatePresetTools(manager: PresetManagerActions): void {
  toolCatalogs.delete(manager)
}

/** The requested preset owns this snapshot; never substitute current-Agent tools. */
export function requestPresetTools(manager: PresetManagerActions, id: string, refresh = false): Promise<PresetToolCatalog> {
  const pending = toolRequests.get(manager)?.get(id)
  if (pending !== undefined) return pending
  const cached = cachedPresetTools(manager, id)
  if (!refresh && cached !== undefined) return Promise.resolve(cached)
  const requests = toolRequests.get(manager) ?? new Map<string, Promise<PresetToolCatalog>>()
  toolRequests.set(manager, requests)
  const request = (async () => {
    await manager.ready
    const remote = manager.remote.codexPresetEditor
    if (typeof remote.tools !== 'function') throw new Error('preset-tools-unavailable')
    const result = await remote.tools(id)
    if (!result.ok) throw new Error(result.error.message ?? 'preset-tools-unavailable')
    if (result.value.preset !== id || result.value.registeredOnly !== true || !Array.isArray(result.value.tools)) {
      throw new Error('preset-tools-mismatched-snapshot')
    }
    const catalogs = toolCatalogs.get(manager) ?? new Map<string, PresetToolCatalog>()
    catalogs.set(id, result.value); toolCatalogs.set(manager, catalogs)
    return result.value
  })()
  requests.set(id, request)
  void request.finally(() => { if (requests.get(id) === request) requests.delete(id) }).catch(() => {})
  return request
}

const toolLibraryCatalogs = new WeakMap<PresetManagerActions, ToolLibraryCatalog>()
const toolLibraryRequests = new WeakMap<PresetManagerActions, Promise<ToolLibraryCatalog>>()

export function cachedToolLibrary(manager: PresetManagerActions): ToolLibraryCatalog | undefined {
  return toolLibraryCatalogs.get(manager)
}

export function invalidateToolLibrary(manager: PresetManagerActions): void {
  toolLibraryCatalogs.delete(manager)
}

export function requestToolLibrary(manager: PresetManagerActions, refresh = false): Promise<ToolLibraryCatalog> {
  const pending = toolLibraryRequests.get(manager)
  if (pending !== undefined) return pending
  const cached = toolLibraryCatalogs.get(manager)
  if (!refresh && cached !== undefined) return Promise.resolve(cached)
  const request = (async () => {
    await manager.ready
    const remote = manager.remote.codexPresetEditor
    if (typeof remote.toolLibrary !== 'function') throw new Error('tool-library-unavailable')
    const result = await remote.toolLibrary()
    if (!result.ok) throw new Error(result.error.message ?? 'tool-library-unavailable')
    if (!Array.isArray(result.value.presets) || !Array.isArray(result.value.tools)) {
      throw new Error('tool-library-invalid-snapshot')
    }
    toolLibraryCatalogs.set(manager, result.value)
    return result.value
  })()
  toolLibraryRequests.set(manager, request)
  void request.finally(() => {
    if (toolLibraryRequests.get(manager) === request) toolLibraryRequests.delete(manager)
  }).catch(() => {})
  return request
}

const promptCatalogs = new WeakMap<PresetManagerActions, Map<string, PresetPromptCatalog>>()
const promptRequests = new WeakMap<PresetManagerActions, Map<string, Promise<PresetPromptCatalog>>>()

export function cachedPresetPrompts(manager: PresetManagerActions, id: string): PresetPromptCatalog | undefined {
  return promptCatalogs.get(manager)?.get(id)
}

export function invalidatePresetPrompts(manager: PresetManagerActions): void {
  promptCatalogs.delete(manager)
}

export function requestPresetPrompts(manager: PresetManagerActions, id: string, refresh = false): Promise<PresetPromptCatalog> {
  const pending = promptRequests.get(manager)?.get(id)
  if (pending !== undefined) return pending
  const cached = cachedPresetPrompts(manager, id)
  if (!refresh && cached !== undefined) return Promise.resolve(cached)
  const requests = promptRequests.get(manager) ?? new Map<string, Promise<PresetPromptCatalog>>()
  promptRequests.set(manager, requests)
  const request = (async () => {
    await manager.ready
    const remote = manager.remote.codexPresetEditor
    if (typeof remote.prompts !== 'function') throw new Error('preset-prompts-unavailable')
    const result = await remote.prompts(id)
    if (!result.ok) throw new Error(result.error.message ?? 'preset-prompts-unavailable')
    if (result.value.preset !== id || !Array.isArray(result.value.sections)) throw new Error('preset-prompts-mismatched-snapshot')
    const catalogs = promptCatalogs.get(manager) ?? new Map<string, PresetPromptCatalog>()
    catalogs.set(id, result.value); promptCatalogs.set(manager, catalogs)
    return result.value
  })()
  requests.set(id, request)
  void request.finally(() => { if (requests.get(id) === request) requests.delete(id) }).catch(() => {})
  return request
}

/** Only transport failures from a read can be retried without duplicating writes. */
export function isPresetConnectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /Failed to fetch|NetworkError|Load failed|network request failed|no active Connection|connection.*(?:closed|offline)/i.test(message)
}

export async function readPresetWithRetry<T>(read: () => Promise<T>, active: () => boolean): Promise<T> {
  try { return await read() }
  catch (error) {
    if (!isPresetConnectionError(error) || !active()) throw error
    await new Promise(resolve => setTimeout(resolve, 300))
    if (!active()) throw error
    return read()
  }
}

const subagentModelRequests = new WeakMap<PresetManagerActions, Promise<CodexSubagentModelCatalog>>()

export function requestCodexSubagentModels(manager: PresetManagerActions): Promise<CodexSubagentModelCatalog> {
  const pending = subagentModelRequests.get(manager)
  if (pending !== undefined) return pending
  const request = (async (): Promise<CodexSubagentModelCatalog> => {
    await manager.ready
    const remote = manager.remote.codexPresetEditor
    if (typeof remote.codexSubagentModels !== 'function') throw new Error('codex-subagent-models-unavailable')
    const result = await remote.codexSubagentModels()
    if (!result.ok) throw new Error(result.error.message ?? 'codex-subagent-models-unavailable')
    return result.value
  })()
  subagentModelRequests.set(manager, request)
  void request.finally(() => {
    if (subagentModelRequests.get(manager) === request) subagentModelRequests.delete(manager)
  }).catch(() => {})
  return request
}

export interface DesktopConfigForm extends Pick<CodexScope, 'getSnapshot' | 'subscribe'> {
  set(field: string, value: unknown): Promise<boolean>
  unset(field: string): Promise<boolean>
  mutate(ops: Array<{ op: 'set'; path: string[]; value: unknown } | { op: 'unset'; path: string[] }>, expectedRevision?: number | string): Promise<boolean>
}

interface MirrorNamespaceRow {
  readonly ns: string
  readonly value?: unknown
  readonly base?: unknown
}

interface ConfigMirror {
  getSnapshot(): { readonly status?: string; readonly view?: { readonly writable?: boolean; readonly namespaces?: readonly MirrorNamespaceRow[] } }
  subscribe(listener: () => void): () => void
  ensure?(): unknown
}

export interface DesktopSettingsContext {
  configForms: {
    get(entryId: string): DesktopConfigForm
    describe?(): ConfigMirror
    whileServed(namespaces: string[], register: () => () => void): () => void
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asOverrides(value: unknown): Record<string, number | null> | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const out: Record<string, number | null> = {}
  for (const [k, v] of Object.entries(record)) {
    if (v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v > 0)) out[k] = v
  }
  return out
}

function projectCodexConnectRecord(
  record: Record<string, unknown>,
  baseRecord: Record<string, unknown> | undefined,
  writable: boolean,
): CodexConnectSnapshot {
  const searchModel = typeof record.searchModel === 'string' && record.searchModel.trim() ? record.searchModel.trim() : undefined
  const imageModelHint = typeof record.imageModelHint === 'string' ? record.imageModelHint.trim() : undefined
  return {
    status: 'ready',
    writable,
    overrides: asOverrides(record.contextWindowOverrides),
    baseOverrides: asOverrides(baseRecord?.contextWindowOverrides),
    ...(typeof record.enableNativeCompaction === 'boolean' ? { nativeCompaction: record.enableNativeCompaction } : {}),
    ...(typeof record.enableSearch === 'boolean' ? { searchEnabled: record.enableSearch } : {}),
    ...(searchModel !== undefined ? { searchModel } : {}),
    ...(typeof record.enableImageGeneration === 'boolean' ? { imageGenerationEnabled: record.enableImageGeneration } : {}),
    ...(imageModelHint !== undefined ? { imageModelHint } : {}),
  }
}

export function bindCodexConnectScope(configForms: DesktopSettingsContext['configForms']): CodexConnectScope {
  const form = configForms.get(OPENAI_CODEX_SETTINGS_NAMESPACE)
  const mirror = configForms.describe?.()
  void Promise.resolve(mirror?.ensure?.()).catch(() => {})
  let lastFormSnap: unknown
  let lastMirrorSnap: unknown
  let projected: CodexConnectSnapshot = { status: 'loading', writable: false }
  const getSnapshot = (): CodexConnectSnapshot => {
    const formSnap = form.getSnapshot() as CodexSettingsSnapshot & { readonly base?: Record<string, unknown> }
    const mirrorSnap = mirror?.getSnapshot()
    if (formSnap === lastFormSnap && mirrorSnap === lastMirrorSnap) return projected
    lastFormSnap = formSnap
    lastMirrorSnap = mirrorSnap
    const formRecord = formSnap.status === 'ready' ? asRecord(formSnap.value) : undefined
    if (formRecord !== undefined) {
      return projected = projectCodexConnectRecord(formRecord, asRecord(formSnap.base), formSnap.writable)
    }
    const view = mirrorSnap?.view
    if (view !== undefined) {
      const row = view.namespaces?.find(candidate => candidate.ns === OPENAI_CODEX_SETTINGS_NAMESPACE)
      const rowRecord = row === undefined ? undefined : asRecord(row.value)
      if (row === undefined || rowRecord === undefined) return projected = { status: 'unavailable', writable: false }
      return projected = projectCodexConnectRecord(rowRecord, asRecord(row.base), view.writable ?? formSnap.writable)
    }
    return projected = { status: formSnap.status, writable: formSnap.writable }
  }
  return {
    getSnapshot,
    subscribe: listener => {
      const stopForm = form.subscribe(listener)
      const stopMirror = mirror?.subscribe(listener)
      return () => { stopForm(); stopMirror?.() }
    },
    setModelOverride: async (modelId, tokens) => {
      const snap = getSnapshot()
      const next = nextOpenAICodexOverrides(snap.overrides, snap.baseOverrides, modelId, tokens)
      const accepted = next === undefined
        ? await form.unset('contextWindowOverrides')
        : await form.set('contextWindowOverrides', next)
      if (!accepted) throw new Error('The host did not accept the settings change.')
    },
    setNativeCompaction: async enabled => {
      const accepted = await form.set('enableNativeCompaction', enabled)
      if (!accepted) throw new Error('The host did not accept the settings change.')
    },
    setSearchEnabled: async enabled => {
      const accepted = await form.set('enableSearch', enabled)
      if (!accepted) throw new Error('The host did not accept the settings change.')
    },
    setImageGenerationEnabled: async enabled => {
      const accepted = await form.set('enableImageGeneration', enabled)
      if (!accepted) throw new Error('The host did not accept the settings change.')
    },
  }
}

export function bindLlmProvidersScope(configForms: DesktopSettingsContext['configForms']): LlmProvidersScope | undefined {
  const mirror = configForms.describe?.()
  if (mirror === undefined) return undefined
  void Promise.resolve(mirror.ensure?.()).catch(() => {})
  let lastMirrorSnap: unknown
  let projected: LlmProvidersMap | undefined
  const getSnapshot = (): LlmProvidersMap | undefined => {
    const mirrorSnap = mirror.getSnapshot()
    if (mirrorSnap === lastMirrorSnap) return projected
    lastMirrorSnap = mirrorSnap
    const row = mirrorSnap?.view?.namespaces?.find(candidate => candidate.ns === 'llm-pi-ai')
    const providers = asRecord(asRecord(row?.value)?.providers)
    return projected = providers as LlmProvidersMap | undefined
  }
  return { getSnapshot, subscribe: listener => mirror.subscribe(listener) }
}

export function adaptConfigForm(form: Pick<DesktopConfigForm, 'getSnapshot' | 'subscribe' | 'set' | 'unset'>): CodexScope {
  const accepted = async (result: Promise<boolean>) => { if (!await result) throw new Error('The host did not accept the settings change.') }
  return { getSnapshot: () => form.getSnapshot(), subscribe: listener => form.subscribe(listener),
    set: (field, value) => accepted(form.set(field, value)), unset: field => accepted(form.unset(field)) }
}

export async function saveDesktopSettings(form: Pick<DesktopConfigForm, 'mutate'>, edits: Record<string, unknown>, expectedRevision?: number | string): Promise<void> {
  const ops = Object.entries(edits).map(([field, value]) => value === undefined ? { op: 'unset' as const, path: [field] } : { op: 'set' as const, path: [field], value })
  if (!ops.length) return
  const accepted = expectedRevision === undefined ? await form.mutate(ops) : await form.mutate(ops, expectedRevision)
  if (!accepted) throw new Error('The host did not accept the settings change.')
}
