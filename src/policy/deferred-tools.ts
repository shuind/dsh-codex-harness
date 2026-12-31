/** Progressive deferred tool activation (`deferLoading: true`) and preset defaults. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction/types'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  CUA_TOOL_NAMES,
  installCuaPromptSuppression,
  registerAgentOwnToolFilter,
} from './agent-tool-filter.ts'

export interface DeferredToolDescriptor {
  readonly name: string
  readonly description: string
}

export interface DeferredToolsOverlayOptions {
  /** Dynamic Agent-own tools (e.g. `cua_run_code`) deferred via `AgentOwnToolFilter`. */
  readonly agentOwnDeferred?: readonly DeferredToolDescriptor[]
  /** Cross-preset borrowed tools registered directly in deferred mode (not inherited from upstream). */
  readonly borrowedDeferred?: readonly ToolDefinition[]
  /** Exact tool names hidden via `AgentOwnToolFilter`. */
  readonly agentOwnHidden?: ReadonlySet<string>
  /** Default allowlist for Agent-own tools (e.g. Freehand's `bash`/`pwsh`). */
  readonly agentOwnAllowedOnly?: ReadonlySet<string>
  /** Explicit tool names admitted past `agentOwnAllowedOnly`. */
  readonly agentOwnExplicitlyAdmitted?: ReadonlySet<string>
}

export const ACTIVATE_TOOLS_NAME = 'activate_tools'
export const CODEX_HYBRID_DEFAULTS_SERVICE = 'codexHybridDefaults' as const
export const DEFERRED_RECENT_TURN_WINDOW = 2

export interface CodexHybridDefaults {
  readonly deferredTools: ReadonlySet<string>
  readonly hiddenTools?: ReadonlySet<string>
  readonly allowedTools?: ReadonlySet<string>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    codexHybridDefaults?: CodexHybridDefaults
  }
}

type SystemPromptService = Context['systemPrompt']
type ToolsService = Context['tools']

// Bundled entry points (`hybrid-executor.js`, `tool-policy.js`, `index.js`) load
// separately in DSH; share preset scope defaults on globalThis just like tool ownership.
const HYBRID_DEFAULTS_KEY = Symbol.for('@shuind/dsh-codex-harness:hybrid-defaults:v1')
const HYBRID_HIDDEN_KEY = Symbol.for('@shuind/dsh-codex-harness:hybrid-hidden:v1')
const PRESET_ALLOWED_KEY = Symbol.for('@shuind/dsh-codex-harness:preset-allowed:v1')
const SCOPE_TOOL_SOURCE_KEY = Symbol.for('@shuind/dsh-codex-harness:scope-tool-source:v1')

export interface ScopeToolSource {
  get(name: string, scope?: ScopeKey): ToolDefinition | undefined
  getAll(scope?: ScopeKey): readonly ToolDefinition[]
}

function scopeToolSourceMap(): WeakMap<ScopeKey, ScopeToolSource> {
  const registry = globalThis as unknown as Record<PropertyKey, unknown>
  const existing = registry[SCOPE_TOOL_SOURCE_KEY]
  if (existing instanceof WeakMap) return existing as WeakMap<ScopeKey, ScopeToolSource>
  const created = new WeakMap<ScopeKey, ScopeToolSource>()
  registry[SCOPE_TOOL_SOURCE_KEY] = created
  return created
}

/** Register a raw registered-tool view for a scope whose root registry hides SDK-only bindings. */
export function registerScopeToolSource(ctx: Context, source: ScopeToolSource): () => void {
  const scope = scopeOf(ctx)
  if (scope === undefined) return () => {}
  const map = scopeToolSourceMap()
  map.set(scope, source)
  return () => {
    if (map.get(scope) === source) map.delete(scope)
  }
}

function findScopeToolSource(scope: ScopeKey | undefined): ScopeToolSource | undefined {
  if (scope === undefined) return undefined
  const map = scopeToolSourceMap()
  for (const key of scopeChainOf(scope)) {
    const entry = map.get(key)
    if (entry !== undefined) return entry
  }
  return undefined
}

/** Read one registered tool visible to `scope`, consulting a hybrid root's full registration view when present. */
export function readScopeRegisteredTool(
  tools: ToolsService,
  name: string,
  scope?: ScopeKey,
): ToolDefinition | undefined {
  const source = findScopeToolSource(scope)
  if (source !== undefined) return source.get(name, scope)
  return tools.get(name, scope)
}

/** List all registered tools visible to `scope`, consulting a hybrid root's full registration view when present. */
export function readScopeRegisteredTools(
  tools: ToolsService,
  scope?: ScopeKey,
): readonly ToolDefinition[] {
  const source = findScopeToolSource(scope)
  if (source !== undefined) return source.getAll(scope)
  return tools.getAll(scope)
}

function scopeSetMap(registryKey: symbol): WeakMap<ScopeKey, ReadonlySet<string>> {
  const registry = globalThis as unknown as Record<PropertyKey, unknown>
  const existing = registry[registryKey]
  if (existing instanceof WeakMap) return existing as WeakMap<ScopeKey, ReadonlySet<string>>
  const created = new WeakMap<ScopeKey, ReadonlySet<string>>()
  registry[registryKey] = created
  return created
}

function registerScopedToolSet(
  ctx: Context,
  registryKey: symbol,
  toolNames: ReadonlySet<string>,
  serviceKey?: 'deferredTools' | 'hiddenTools' | 'allowedTools',
): () => void {
  const copy = new Set(toolNames)
  const scope = scopeOf(ctx)
  const disposers: Array<() => void> = []
  if (scope !== undefined) {
    const map = scopeSetMap(registryKey)
    map.set(scope, copy)
    disposers.push(() => {
      if (map.get(scope) === copy) map.delete(scope)
    })
  } else if (serviceKey === 'deferredTools' && typeof (ctx as Partial<Context>).provide === 'function') {
    ctx.provide(CODEX_HYBRID_DEFAULTS_SERVICE, { deferredTools: copy })
  }
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
}

function readScopedToolSet(
  ctx: Context,
  registryKey: symbol,
  serviceKey: 'deferredTools' | 'hiddenTools' | 'allowedTools',
  scope: ScopeKey | undefined = scopeOf(ctx),
): ReadonlySet<string> | undefined {
  const service = typeof (ctx as Partial<Context>).get === 'function'
    ? ctx.get(CODEX_HYBRID_DEFAULTS_SERVICE)
    : undefined
  const direct = service?.[serviceKey]
  if (direct !== undefined) return direct
  if (scope === undefined) return undefined
  const map = scopeSetMap(registryKey)
  for (const key of scopeChainOf(scope)) {
    const entry = map.get(key)
    if (entry !== undefined) return entry
  }
  return undefined
}

/** Register preset-level default deferred tools for descendant Agent and catalog scopes. */
export function registerHybridDefaultDeferredTools(
  ctx: Context,
  deferredTools: ReadonlySet<string>,
): () => void {
  return registerScopedToolSet(ctx, HYBRID_DEFAULTS_KEY, deferredTools, 'deferredTools')
}

/** Read default deferred tool names from ancestor scopes or injected defaults service. */
export function readDefaultDeferredTools(
  ctx: Context,
  scope: ScopeKey | undefined = scopeOf(ctx),
): ReadonlySet<string> | undefined {
  return readScopedToolSet(ctx, HYBRID_DEFAULTS_KEY, 'deferredTools', scope)
}

/** Register preset-level hidden tools for descendant Agent and catalog scopes. */
export function registerHybridDefaultHiddenTools(
  ctx: Context,
  hiddenTools: ReadonlySet<string>,
): () => void {
  return registerScopedToolSet(ctx, HYBRID_HIDDEN_KEY, hiddenTools, 'hiddenTools')
}

/** Read default hidden tool names from ancestor scopes or injected defaults service. */
export function readDefaultHiddenTools(
  ctx: Context,
  scope: ScopeKey | undefined = scopeOf(ctx),
): ReadonlySet<string> | undefined {
  return readScopedToolSet(ctx, HYBRID_HIDDEN_KEY, 'hiddenTools', scope)
}

/** Register preset-level default allowed tools (all other inherited tools default to hidden). */
export function registerPresetDefaultAllowedTools(
  ctx: Context,
  allowedTools: ReadonlySet<string>,
): () => void {
  return registerScopedToolSet(ctx, PRESET_ALLOWED_KEY, allowedTools, 'allowedTools')
}

/** Read preset-level default allowed tool names from ancestor scopes or injected defaults service. */
export function readDefaultAllowedTools(
  ctx: Context,
  scope: ScopeKey | undefined = scopeOf(ctx),
): ReadonlySet<string> | undefined {
  return readScopedToolSet(ctx, PRESET_ALLOWED_KEY, 'allowedTools', scope)
}

const MAX_SUMMARY_CHARS = 72

/** Collapse a tool description to a single-line summary capped for prompt stability. */
export function summarizeToolDescription(description: string): string {
  const firstLine = description.trim().split(/\r?\n/u)[0] ?? ''
  const collapsed = firstLine.replace(/\s+/gu, ' ').trim()
  if (collapsed.length === 0) return 'No description provided.'
  const sentenceEnd = collapsed.search(/[.!?。！？](?:\s|$)/u)
  const sentence = sentenceEnd >= 0 ? collapsed.slice(0, sentenceEnd + 1).trim() : collapsed
  if (sentence.length <= MAX_SUMMARY_CHARS) return sentence
  return `${sentence.slice(0, MAX_SUMMARY_CHARS - 3).trimEnd()}...`
}

const DEFERRED_TOOL_PROMPT_SECTIONS: ReadonlyArray<readonly [section: string, tools: readonly string[]]> = [
  ['tool:goal', ['create_goal', 'get_goal', 'update_goal', 'goal']],
  ['tool:workflow', ['workflow']],
  ['tool:ralph', ['ralph']],
  ['tool:web_search', ['web_search']],
  ['tool:web_fetch', ['web_fetch']],
  ['tool:subagent', ['subagent', 'subagent_fork', 'codex_subagent']],
]

/** Deterministic catalog guidance naming every deferred tool for `activate_tools`. */
export function buildDeferredToolsGuidance(definitions: readonly DeferredToolDescriptor[], viaSdk = false): string {
  const sorted = [...definitions].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const lines = [
    viaSdk
      ? `Deferred tools (in \`run_code\`: \`await tools.${ACTIVATE_TOOLS_NAME}({names:[...]})\`; usable next step):`
      : `Deferred tools (call \`${ACTIVATE_TOOLS_NAME}\` by exact name; usable next step):`,
    ...sorted.map(def => `- \`${def.name}\`: ${summarizeToolDescription(def.description)}`),
  ]
  return lines.join('\n')
}

interface ActivateToolsOutput {
  activated: string[]
  alreadyActive: string[]
  unknown: string[]
}

interface PendingDeferredCompaction {
  compactionId: string
  cold: Set<string>
  hasSummary: boolean
}

function wrapDeferredExecution(
  definition: ToolDefinition,
  onTouch: (name: string) => void,
): ToolDefinition {
  const descriptors = Object.getOwnPropertyDescriptors(definition)
  descriptors.execute = {
    value(this: unknown, args: unknown, exec: Parameters<ToolDefinition['execute']>[1]) {
      onTouch(definition.name)
      return Reflect.apply(definition.execute, this, [args, exec])
    },
    enumerable: true,
    configurable: true,
  }
  return Object.defineProperties(
    Object.create(Object.getPrototypeOf(definition)) as object,
    descriptors,
  ) as ToolDefinition
}

/** Build the per-Agent `activate_tools` capability that flips `when` admission on next step. */
export function createActivateToolsDefinition(
  allowedDefinitions: ReadonlyMap<string, unknown> | ReadonlySet<string>,
  activated: Set<string>,
  onTouch?: (name: string) => void,
): ToolDefinition {
  const availableNames = [...allowedDefinitions.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return defineTool({
    name: ACTIVATE_TOOLS_NAME,
    description: 'Activate deferred tools by name for the next step.',
    parameters: {
      names: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Exact tool names (1-32).',
      },
    },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          activated: { type: 'array', required: true, items: { type: 'string' } },
          alreadyActive: { type: 'array', required: true, items: { type: 'string' } },
          unknown: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value): Array<{ type: 'text'; text: string }> => {
        const lines: string[] = []
        if (value.activated.length > 0) {
          lines.push(`Activated for the next step: ${value.activated.join(', ')}. Wait for the next step before calling them.`)
        }
        if (value.alreadyActive.length > 0) {
          lines.push(`Already active: ${value.alreadyActive.join(', ')}.`)
        }
        if (value.unknown.length > 0) {
          const valid = availableNames.length > 0 ? availableNames.join(', ') : '(none)'
          lines.push(`Unknown deferred tools: ${value.unknown.join(', ')}. Available: ${valid}.`)
        }
        return [{ type: 'text', text: lines.length > 0 ? lines.join('\n') : 'No tools activated.' }]
      },
    },
    async execute(args): Promise<ActivateToolsOutput> {
      const names = args.names
      if (!Array.isArray(names) || names.length < 1 || names.length > 32) {
        throw new Error(`${ACTIVATE_TOOLS_NAME}: names must contain between 1 and 32 tool names`)
      }
      const seen = new Set<string>()
      const newlyActivated: string[] = []
      const alreadyActive: string[] = []
      const unknown: string[] = []
      for (const raw of names) {
        if (typeof raw !== 'string') {
          throw new Error(`${ACTIVATE_TOOLS_NAME}: every entry in names must be a string`)
        }
        const name = raw.trim()
        if (name.length === 0) {
          throw new Error(`${ACTIVATE_TOOLS_NAME}: tool names must be non-empty strings`)
        }
        if (seen.has(name)) continue
        seen.add(name)
        if (!allowedDefinitions.has(name)) {
          unknown.push(name)
        } else if (activated.has(name)) {
          onTouch?.(name)
          alreadyActive.push(name)
        } else {
          activated.add(name)
          onTouch?.(name)
          newlyActivated.push(name)
        }
      }
      return { activated: newlyActivated, alreadyActive, unknown }
    },
  })
}

/**
 * Shadow deferred definitions with step-conditional admission and publish
 * `activate_tools` + a deterministic prompt section inside the Agent scope.
 * Cold tools untouched for more than `DEFERRED_RECENT_TURN_WINDOW` turns are
 * reclaimed after local or remote compaction completes.
 */
export function* yieldDeferredToolsOverlay(
  tools: ToolsService,
  systemPrompt: SystemPromptService,
  definitions: readonly ToolDefinition[],
  agent?: Pick<Agent, 'ctx' | 'session'>,
  options: DeferredToolsOverlayOptions = {},
): Generator<() => void, void, unknown> {
  const sorted = [...definitions].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const inheritedNames = new Set(sorted.map(def => def.name))
  const borrowedSorted = [...(options.borrowedDeferred ?? [])]
    .filter(def => !inheritedNames.has(def.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const includedDefinitions = [...sorted, ...borrowedSorted]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const includedNames = new Set(includedDefinitions.map(def => def.name))
  const agentOwnSorted = [...(options.agentOwnDeferred ?? [])]
    .filter(item => !includedNames.has(item.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const allDescriptors: DeferredToolDescriptor[] = [...includedDefinitions, ...agentOwnSorted]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  if (allDescriptors.length === 0) return
  const activated = new Set<string>()
  const allowedNames = new Set<string>(allDescriptors.map(item => item.name))
  let currentTurn = typeof (agent?.ctx as Partial<Context> | undefined)?.get === 'function'
    ? (agent!.ctx.get('agents')?.turnBoundaryOf(agent!.session).lastTurn ?? 0)
    : 0
  const lastTouchTurn = new Map<string, number>()
  const touch = (name: string): void => {
    lastTouchTurn.set(name, currentTurn)
  }
  const isCold = (name: string): boolean => {
    const touched = lastTouchTurn.get(name)
    return touched === undefined || currentTurn - touched > DEFERRED_RECENT_TURN_WINDOW
  }
  if (includedDefinitions.length > 0) {
    const wrappedByName = new Map<string, ToolDefinition>()
    const wrappedList: ToolDefinition[] = []
    for (const definition of includedDefinitions) {
      const wrapped = wrapDeferredExecution(definition, touch)
      wrappedByName.set(definition.name, wrapped)
      wrappedList.push(wrapped)
    }
    const deferredSource = {
      get(name: string, scope?: ScopeKey): ToolDefinition | undefined {
        const def = wrappedByName.get(name)
        if (def === undefined) return undefined
        return scope === undefined || activated.has(name) ? def : undefined
      },
      getAll(scope?: ScopeKey): readonly ToolDefinition[] {
        if (scope === undefined) return wrappedList
        return wrappedList.filter(def => activated.has(def.name))
      },
    }
    if (sorted.length > 0) {
      yield tools.restrict({ deny: sorted.map(def => def.name) })
    }
    yield tools.include(deferredSource)
  }
  const agentOwnDeferredNames = new Set(agentOwnSorted.map(item => item.name))
  const needsAgentOwnFilter = agent !== undefined && (
    agentOwnDeferredNames.size > 0
    || (options.agentOwnHidden?.size ?? 0) > 0
    || options.agentOwnAllowedOnly !== undefined
  )
  if (needsAgentOwnFilter) {
    const explicitlyAdmitted = new Set<string>(options.agentOwnExplicitlyAdmitted ?? [])
    explicitlyAdmitted.add(ACTIVATE_TOOLS_NAME)
    for (const def of borrowedSorted) explicitlyAdmitted.add(def.name)
    yield registerAgentOwnToolFilter(agent, {
      ...(options.agentOwnHidden === undefined ? {} : { hidden: options.agentOwnHidden }),
      ...(options.agentOwnAllowedOnly === undefined ? {} : { allowedOnly: options.agentOwnAllowedOnly }),
      explicitlyAdmitted,
      ...(agentOwnDeferredNames.size === 0 ? {} : { deferred: agentOwnDeferredNames, activated, onTouch: touch }),
    })
  }
  yield tools.register(createActivateToolsDefinition(allowedNames, activated, touch))
  yield systemPrompt.section({
    name: 'codex:deferred-tools',
    order: 1018,
    interpolate: false,
    text: buildDeferredToolsGuidance(allDescriptors, tools.get(ACTIVATE_TOOLS_NAME, agent) === undefined),
  })
  const deferredCuaNames = allDescriptors.map(item => item.name).filter(name => CUA_TOOL_NAMES.has(name))
  if (agent !== undefined && deferredCuaNames.length > 0) {
    yield installCuaPromptSuppression(agent.ctx, () => deferredCuaNames.every(name => !activated.has(name)))
  }
  const deferredPromptGroups = DEFERRED_TOOL_PROMPT_SECTIONS
    .map(([section, groupTools]) => [section, groupTools, groupTools.filter(name => allowedNames.has(name))] as const)
    .filter(([, , deferredInGroup]) => deferredInGroup.length > 0)
  if (agent !== undefined && deferredPromptGroups.length > 0 && typeof (agent.ctx as Partial<Context>).on === 'function') {
    yield agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembled = await next()
      if (context.codexPresetPromptProbe === true) return assembled
      const suppressed = new Set<string>()
      for (const [section, groupTools, deferredInGroup] of deferredPromptGroups) {
        if (deferredInGroup.some(name => activated.has(name))) continue
        const hasOtherActive = groupTools.some(name => !allowedNames.has(name) && readScopeRegisteredTool(tools, name, agent) !== undefined)
        if (!hasOtherActive) suppressed.add(section)
      }
      if (suppressed.size === 0 || !assembled.sections.some(section => suppressed.has(section.name))) return assembled
      return {
        ...assembled,
        sections: assembled.sections.filter(section => !suppressed.has(section.name)),
      }
    }, { prepend: true })
  }
  if (agent !== undefined && typeof (agent.ctx as Partial<Context>).on === 'function') {
    let pending: PendingDeferredCompaction | undefined
    yield agent.ctx.on('session/event', (session, event) => {
      if (session.id !== agent.session.id) return
      if (event.type === 'turn/start') {
        if (typeof event.data.turn === 'number' && event.data.turn > currentTurn) {
          currentTurn = event.data.turn
        }
        return
      }
      if (event.type === 'compaction/start') {
        if (typeof event.data.turn === 'number' && event.data.turn > currentTurn) {
          currentTurn = event.data.turn
        }
        // Snapshot cold candidates before compaction; keep activated unchanged
        // until compaction/end so the compaction request retains its warm KV prefix.
        pending = {
          compactionId: event.data.compactionId,
          cold: new Set([...activated].filter(isCold)),
          hasSummary: false,
        }
        return
      }
      if (event.type === 'compaction/summary') {
        if (pending === undefined || event.data.compactionId !== pending.compactionId) return
        pending.hasSummary = true
        return
      }
      if (event.type === 'compaction/end') {
        if (pending === undefined || event.data.compactionId !== pending.compactionId) return
        const current = pending
        pending = undefined
        if (event.data.error !== undefined || !current.hasSummary) return
        for (const name of current.cold) {
          if (!isCold(name)) continue
          activated.delete(name)
          lastTouchTurn.delete(name)
        }
      }
    }, { global: true })
  }
}
