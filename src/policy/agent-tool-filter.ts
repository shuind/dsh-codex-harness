/** Order-independent per-Agent tool filtering for Agent-own tools (e.g. DSH CUA) and native-root wrapper. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeChainOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import { ToolEntries } from '@deepseek-ai/dsh-tools/pipeline'

export const CUA_RUN_CODE_NAME = 'cua_run_code'
export const CUA_RAW_TOOL_NAME = 'cua'
export const CUA_TOOL_NAMES: ReadonlySet<string> = new Set([CUA_RUN_CODE_NAME, CUA_RAW_TOOL_NAME])
export const CUA_PROMPT_SECTION_NAME = 'computer-use:dsh-cua'

export const CUA_RUN_CODE_DESCRIPTION =
  'Run a TypeScript program to observe and operate desktop applications. '
  + 'The global cua object is ready to use; retain application and window objects across calls. '
  + 'Call other session tools directly outside cua_run_code. '
  + 'Use inspect(...values) to display selected text and images.'

export const CUA_RAW_DESCRIPTION =
  'Inspect desktop access, select an application and window, read accessibility state, capture screenshots or dispatch input. '
  + 'Use appHandle from getApp; verify actions by reading fresh state.'

export interface AgentOwnToolFilter {
  /** Exact tool names hidden from this Agent (even when registered on the Agent's own layer). */
  readonly hidden?: ReadonlySet<string>
  /** When set, hide any tool not in `allowedOnly` or `explicitlyAdmitted` or `deferred`. */
  readonly allowedOnly?: ReadonlySet<string>
  /** Explicit tool names admitted past `allowedOnly` (user overrides and overlay tools like `activate_tools`). */
  readonly explicitlyAdmitted?: ReadonlySet<string>
  /** Agent-own tool names deferred until activated through `activate_tools`. */
  readonly deferred?: ReadonlySet<string>
  /** Live set of activated deferred tool names (shared with `activate_tools`). */
  readonly activated?: ReadonlySet<string>
  /** Invoked when an activated deferred Agent-own tool executes. */
  readonly onTouch?: (name: string) => void
}

// Separate bundles (`index.js`, `hybrid-executor.js`, `tool-policy.js`) share state on globalThis.
const AGENT_OWN_TOOL_FILTER_KEY = Symbol.for('@shuind/dsh-codex-harness:agent-own-tool-filter:v1')
const FILTER_AWARE_ROOT_SCOPES_KEY = Symbol.for('@shuind/dsh-codex-harness:filter-aware-root-scopes:v1')
const WRAPPED_DEFERRED_CACHE_KEY = Symbol.for('@shuind/dsh-codex-harness:wrapped-deferred-cache:v1')

function agentFilterMap(): WeakMap<ScopeKey, AgentOwnToolFilter> {
  const registry = globalThis as unknown as Record<PropertyKey, unknown>
  const existing = registry[AGENT_OWN_TOOL_FILTER_KEY]
  if (existing instanceof WeakMap) return existing as WeakMap<ScopeKey, AgentOwnToolFilter>
  const created = new WeakMap<ScopeKey, AgentOwnToolFilter>()
  registry[AGENT_OWN_TOOL_FILTER_KEY] = created
  return created
}

function filterAwareRootScopes(): WeakSet<ScopeKey> {
  const registry = globalThis as unknown as Record<PropertyKey, unknown>
  const existing = registry[FILTER_AWARE_ROOT_SCOPES_KEY]
  if (existing instanceof WeakSet) return existing as WeakSet<ScopeKey>
  const created = new WeakSet<ScopeKey>()
  registry[FILTER_AWARE_ROOT_SCOPES_KEY] = created
  return created
}

function wrappedDeferredCacheMap(): WeakMap<AgentOwnToolFilter, WeakMap<ToolDefinition, ToolDefinition>> {
  const registry = globalThis as unknown as Record<PropertyKey, unknown>
  const existing = registry[WRAPPED_DEFERRED_CACHE_KEY]
  if (existing instanceof WeakMap) {
    return existing as WeakMap<AgentOwnToolFilter, WeakMap<ToolDefinition, ToolDefinition>>
  }
  const created = new WeakMap<AgentOwnToolFilter, WeakMap<ToolDefinition, ToolDefinition>>()
  registry[WRAPPED_DEFERRED_CACHE_KEY] = created
  return created
}

/** Register an exact-Agent tool filter consulted by `CodexHybridExecutor` and `FilteredNativeToolRegistry`. */
export function registerAgentOwnToolFilter(scope: ScopeKey, filter: AgentOwnToolFilter): () => void {
  const map = agentFilterMap()
  map.set(scope, filter)
  return () => {
    if (map.get(scope) === filter) map.delete(scope)
  }
}

/** Read the exact-Agent tool filter (never inherited by child subagents). */
export function findAgentOwnToolFilter(scope: ScopeKey | undefined): AgentOwnToolFilter | undefined {
  if (scope === undefined) return undefined
  return agentFilterMap().get(scope)
}

/** Mark a scope whose installed root registry honors `AgentOwnToolFilter`. */
export function markFilterAwareRootScope(scope: ScopeKey): () => void {
  const set = filterAwareRootScopes()
  set.add(scope)
  return () => {
    set.delete(scope)
  }
}

/** Whether `scope` (or an ancestor scope) uses a root registry that honors `AgentOwnToolFilter`. */
export function hasFilterAwareRoot(scope: ScopeKey | undefined): boolean {
  if (scope === undefined) return false
  const set = filterAwareRootScopes()
  for (const key of scopeChainOf(scope)) {
    if (set.has(key)) return true
  }
  return false
}

/** Check whether `name` is currently hidden or deferred-and-inactive under `filter`. */
export function isToolBlockedByAgentFilter(filter: AgentOwnToolFilter | undefined, name: string): boolean {
  if (filter === undefined) return false
  if (filter.hidden?.has(name)) return true
  if (filter.deferred?.has(name)) return filter.activated?.has(name) !== true
  if (filter.allowedOnly !== undefined) {
    if (filter.allowedOnly.has(name) || filter.explicitlyAdmitted?.has(name)) return false
    return true
  }
  return false
}

/**
 * Wrap an activated deferred Agent-own tool with touch tracking, caching per
 * `(filter, definition)` so `get()` and `getAll()` preserve exact reference identity for `ToolStep`.
 */
export function wrapFilteredToolIfDeferred(
  filter: AgentOwnToolFilter | undefined,
  definition: ToolDefinition,
): ToolDefinition {
  if (filter?.onTouch === undefined || !filter.deferred?.has(definition.name) || !filter.activated?.has(definition.name)) {
    return definition
  }
  const outer = wrappedDeferredCacheMap()
  let inner = outer.get(filter)
  if (inner === undefined) {
    inner = new WeakMap<ToolDefinition, ToolDefinition>()
    outer.set(filter, inner)
  }
  const cached = inner.get(definition)
  if (cached !== undefined) return cached
  const onTouch = filter.onTouch
  const descriptors = Object.getOwnPropertyDescriptors(definition)
  descriptors.execute = {
    value(this: unknown, args: unknown, exec: Parameters<ToolDefinition['execute']>[1]) {
      onTouch(definition.name)
      return Reflect.apply(definition.execute, this, [args, exec])
    },
    enumerable: true,
    configurable: true,
  }
  const wrapped = Object.defineProperties(
    Object.create(Object.getPrototypeOf(definition)) as object,
    descriptors,
  ) as ToolDefinition
  inner.set(definition, wrapped)
  return wrapped
}

/** Minimal `NativeToolRegistry` drop-in that enforces `AgentOwnToolFilter` per viewing Agent scope. */
export class FilteredNativeToolRegistry implements ToolRegistry {
  private readonly entries: ToolEntries

  constructor(label = 'codex-filtered-native') {
    this.entries = new ToolEntries(label)
  }

  register(tool: ToolDefinition): () => void {
    return this.entries.register(tool)
  }

  include(registry: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
    return this.entries.include(registry)
  }

  get(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    const filter = findAgentOwnToolFilter(scope)
    if (isToolBlockedByAgentFilter(filter, name)) return undefined
    const definition = this.entries.get(name, scope)
    return definition === undefined ? undefined : wrapFilteredToolIfDeferred(filter, definition)
  }

  getAll(scope?: ScopeKey): readonly ToolDefinition[] {
    const filter = findAgentOwnToolFilter(scope)
    const all = this.entries.getAll(scope)
    if (filter === undefined) return all
    const visible: ToolDefinition[] = []
    for (const definition of all) {
      if (isToolBlockedByAgentFilter(filter, definition.name)) continue
      visible.push(wrapFilteredToolIfDeferred(filter, definition))
    }
    return visible
  }
}

/**
 * Ensure a native-root Agent (not under `CodexHybridExecutor`, `Freehand`, or a foreign `PtcToolRegistry`)
 * has a lifetime-bound `FilteredNativeToolRegistry` so Agent-own CUA tools can be hidden or deferred.
 * Bound to `agent.ctx` (not the overlay disposer) so unloading `codex-tool-policy` merely clears the filter
 * without unsetting `ToolsService.roots` and triggering `ToolRegistryUnavailableError`.
 */
export function ensureNativeAgentFilterRoot(agent: Agent): boolean {
  if (hasFilterAwareRoot(agent)) return true
  const tools = agent.ctx.get('tools')
  if (tools === undefined || typeof tools.setRoot !== 'function') return false
  const upstream = scopeParentOf(agent)
  // Never replace a foreign PTC root (such as official `ptc` preset's `PtcToolRegistry`).
  try {
    if (upstream !== undefined && tools.get(RUN_CODE_NAME, upstream) !== undefined) return false
  } catch {
    return false
  }
  const registry = new FilteredNativeToolRegistry(`codex-agent-native:${agent.id}`)
  try {
    agent.ctx.effect(function* () {
      yield tools.setRoot(registry)
      yield markFilterAwareRootScope(agent)
    }, 'codex-tool-policy: native agent tool filter root')
    return true
  } catch {
    return false
  }
}

interface ConfigEditorEntryLike {
  readonly name?: unknown
  readonly disabled?: unknown
  readonly options?: { readonly disabled?: unknown; readonly config?: { readonly agentPreset?: unknown } }
}

/**
 * Inspect whether DSH native Computer Use is enabled in the Host and which preset receives raw `cua`.
 * Returns `false` when configured globally, a preset id (default `'ptc'`) in split mode, or `undefined` when off.
 */
export function resolveCuaRawPreset(ctx: Context): string | false | undefined {
  const getService = (key: string): unknown =>
    typeof (ctx as Partial<Context>).get === 'function'
      ? (ctx.get as (name: string) => unknown)(key)
      : undefined
  const cuaActive = getService('cuaPrograms') !== undefined || getService('cuaEnabled') === true
  if (!cuaActive) return undefined
  const editor = getService('configEditor') as { entries?: () => readonly ConfigEditorEntryLike[] } | undefined
  if (typeof editor?.entries === 'function') {
    try {
      for (const entry of editor.entries()) {
        const mod = typeof entry?.name === 'string' ? entry.name : ''
        if (!/^@deepseek-ai\/dsh-cua-(windows|macos)$/.test(mod)) continue
        if (entry.disabled === true || entry.options?.disabled === true) continue
        const agentPreset = entry.options?.config?.agentPreset
        if (agentPreset === false || typeof agentPreset === 'string') return agentPreset
      }
    } catch {
      // Fall through to DSH's default split target.
    }
  }
  return 'ptc'
}

/**
 * Predict which Agent-own CUA tool `dsh-cua` attaches for `preset` when Computer Use is enabled.
 * Returns `undefined` when CUA is disabled or configured globally (`agentPreset: false`).
 */
export function expectedAgentOwnCuaTool(
  ctx: Context,
  preset: string | undefined,
): typeof CUA_RUN_CODE_NAME | typeof CUA_RAW_TOOL_NAME | undefined {
  const rawPreset = resolveCuaRawPreset(ctx)
  if (rawPreset === undefined || rawPreset === false) return undefined
  if (preset !== undefined && preset === rawPreset) return CUA_RAW_TOOL_NAME
  return CUA_RUN_CODE_NAME
}

/** Fallback description for CUA tools when cataloged or deferred before `dsh-cua` attaches its own instance. */
export function fallbackCuaToolDescription(name: string): string {
  return name === CUA_RAW_TOOL_NAME ? CUA_RAW_DESCRIPTION : CUA_RUN_CODE_DESCRIPTION
}

/** Suppress `computer-use:dsh-cua` during system-prompt assembly while CUA is hidden or deferred-and-inactive. */
export function installCuaPromptSuppression(
  agentCtx: Context,
  shouldSuppress: () => boolean,
): () => void {
  if (typeof (agentCtx as Partial<Context>).on !== 'function') return () => {}
  return agentCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    if (context.codexPresetPromptProbe === true || !shouldSuppress()) return assembled
    if (!assembled.sections.some(section => section.name === CUA_PROMPT_SECTION_NAME)) return assembled
    return {
      ...assembled,
      sections: assembled.sections.filter(section => section.name !== CUA_PROMPT_SECTION_NAME),
    }
  }, { prepend: true })
}
