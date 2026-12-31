/** Public, read-only preset prompt discovery. No private registry, Agent, or JS/YAML evaluation. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Scope, ScopeKey } from '@deepseek-ai/dsh-scope'
import { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type { PromptAssembly, PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { isMap, isScalar, isSeq, parseDocument, YAMLMap } from 'yaml'
import { readHostSettings } from '../contracts/settings.ts'
import type { ToolAdditionRule, ToolPolicyRule } from '../contracts/tool-policy-contract.ts'
import type { PresetPromptCatalog, PresetPromptEntry, PresetPromptName, PresetPromptOverride } from '../contracts/ui-contracts.ts'
import {
  CUA_PROMPT_SECTION_NAME,
  CUA_TOOL_NAMES,
  expectedAgentOwnCuaTool,
  fallbackCuaToolDescription,
  hasFilterAwareRoot,
} from '../policy/agent-tool-filter.ts'
import {
  buildDeferredToolsGuidance,
  createActivateToolsDefinition,
  readDefaultAllowedTools,
  readDefaultDeferredTools,
  readDefaultHiddenTools,
  readScopeRegisteredTool,
} from '../policy/deferred-tools.ts'
import { computeOverlayToolPlan } from '../policy/overlay-plan.ts'
import type { BorrowedToolEntry } from '../policy/overlay-plan.ts'
import { additionsForPreset, resolveAdditions, resolveRules } from '../policy/rule-resolver.ts'
import { codexToolMetadata, readLegacyCapabilities } from '../policy/tool-capabilities.ts'

const TOOL_POLICY_NAMESPACE = 'codex-tool-policy'

interface Candidate {
  name: PresetPromptName
  label: string
  module: string
  order: number
  complete: boolean
  interpolate: boolean
  literal?: string
  reason?: string
}
export interface PresetPromptProbe {
  readonly catalog: PresetPromptCatalog
  readonly scope: ScopeKey
  readonly modules: string
  readonly definitions: ReadonlyMap<PresetPromptName, PromptSection>
}
export interface PreparedPromptOverride {
  readonly scope: ScopeKey
  readonly modules: string
  readonly sections: readonly PromptSection[]
}

function literal(map: YAMLMap, key: string): unknown {
  const node = map.get(key, true)
  return isScalar(node) && !node.tag ? node.value : undefined
}

/** Native Persona's public source owns these exact names/placements/complete semantics. */
function candidates(content: string, placement: (name: 'DEPLOYMENT_PERSONA_PREFIX' | 'DEPLOYMENT_PERSONA_SUFFIX') => number) {
  const doc = parseDocument(content, { strict: true, uniqueKeys: true, logLevel: 'silent' })
  if (doc.errors.length || !isSeq(doc.contents)) throw new Error('invalid-preset-prompt-declaration')
  const found: Candidate[] = []
  const readonly: PresetPromptEntry[] = []
  let planModeSection: string | undefined
  function visit(rows: unknown, parent = '', conditionalParent = false, isolatedParent = false): void {
    if (!isSeq(rows)) return
    for (const [index, row] of rows.items.entries()) {
      if (!isMap(row) || literal(row, 'disabled') === true) continue
      const module = literal(row, 'name')
      const path = `${parent}/${String(literal(row, 'id') ?? index)}`
      const conditionalRow = conditionalParent || row.has('disabled') && literal(row, 'disabled') === undefined
      const isolation = row.get('isolate', true)
      const isolated = isolatedParent || row.has('isolate') && (!isMap(isolation) || isolation.has('systemPrompt'))
      let config: unknown = row.get('config', true)
      if (isSeq(config)) { visit(config, path, conditionalRow, isolated); continue }
      if (config === undefined && module === '@shuind/dsh-codex-harness') config = new YAMLMap()
      if (typeof module !== 'string' || !isMap(config)) continue
      if (module === '@deepseek-ai/dsh-persona') {
        const completeNode = config.get('complete', true)
        const complete = literal(config, 'complete')
        const uncertain = conditionalRow || completeNode !== undefined && typeof complete !== 'boolean'
        for (const [key, name, order, label] of [
          ['prefix', PERSONA_PREFIX_SECTION, placement('DEPLOYMENT_PERSONA_PREFIX'), 'Persona'],
          ['suffix', PERSONA_SUFFIX_SECTION, placement('DEPLOYMENT_PERSONA_SUFFIX'), 'Persona · suffix'],
        ] as const) {
          const text = literal(config, key)
          const missingSuffix = key === 'suffix' && !config.has(key)
          // Native Persona validates prefix/suffix to strings at mount, then
          // registers static text. A !!js declaration is never evaluated here;
          // its actual registered text is read by assemble and marker-verified.
          const reason = isolated ? 'isolated-prompt-registry' : uncertain ? 'dynamic-declaration' : undefined
          found.push({ name, label, module, order, complete: key === 'prefix' && complete === true, interpolate: true,
            ...(typeof text === 'string' ? { literal: text } : missingSuffix ? { literal: '' } : {}),
            ...(reason === undefined ? {} : { reason }) })
        }
      } else if (module === '@shuind/dsh-codex-harness' && literal(config, 'codexCore') !== false) {
        found.push({ name: 'codex:base', label: 'Codex 操作提示词', module, order: 10, complete: false, interpolate: true,
          ...(isolated ? { reason: 'isolated-prompt-registry' } : conditionalRow || config.has('codexCore') && literal(config, 'codexCore') === undefined ? { reason: 'dynamic-declaration' } : {}) })
      } else if (module === '@deepseek-ai/dsh-plan-mode') {
        const text = literal(config, 'section')
        if (typeof text === 'string' && text.trim().length > 0 && planModeSection === undefined) {
          planModeSection = text
        }
      } else {
        // Unknown field-to-section mappings are not editable just because their
        // spelling resembles a prompt. Never return a !!js expression as prose.
        for (const key of ['prefix', 'suffix', 'text', 'section', 'prompt', 'systemPrompt', 'instructions']) {
          if (!config.has(key)) continue
          const text = literal(config, key)
          readonly.push({ name: `declaration:${path}:${key}`, label: `${module} · ${key}`,
            text: typeof text === 'string' ? text : '', editable: false,
            reason: typeof text === 'string' ? 'unknown-section-contract' : 'dynamic-declaration' })
        }
      }
    }
  }
  visit(doc.contents)
  return { found, readonly, planModeSection }
}

function describeRuntimeContext(
  ctx: Context,
  name: string,
  text: string,
  visibleToolNames: ReadonlySet<string>,
): { readonly label: string; readonly text: string; readonly reason: string } | undefined {
  const label = name === 'working-directory:current' ? 'Working directory'
    : name === 'sandbox:policy' ? 'Sandbox policy'
    : name === 'approval:policy' ? 'Approval policy'
    : name === 'subagent:identity' ? 'Subagent identity'
    : name
  if (text.trim().length > 0) return { label, text, reason: 'runtime-context' }
  const readService = (serviceName: string): unknown => (ctx.get as (key: string) => unknown)(serviceName)
  if (name === 'working-directory:current') {
    return {
      label,
      text: 'Current working directory: "<session-cwd>".\n(Dynamic per-session <system-reminder>; DSH marks this required by default.)',
      reason: 'runtime-context-dynamic',
    }
  }
  if (name === 'sandbox:policy') {
    const sandbox = readService('sandboxPolicy') as { defaultMode?: unknown } | undefined
    const mode = typeof sandbox?.defaultMode === 'string' ? sandbox.defaultMode : '<session-mode>'
    return {
      label,
      text: `Current DSH file policy: ${mode}.\n(Dynamic per-session <system-reminder>.)`,
      reason: 'runtime-context-dynamic',
    }
  }
  if (name === 'approval:policy') {
    const approval = readService('approval') as { config?: { policy?: unknown } } | undefined
    const policy = typeof approval?.config?.policy === 'string' ? approval.config.policy : '<session-policy>'
    return {
      label,
      text: `Approval policy: ${policy}.\n(Dynamic per-session <system-reminder>.)`,
      reason: 'runtime-context-dynamic',
    }
  }
  if (name === 'subagent:identity') {
    return {
      label,
      text: 'Agent identity in the subagent collaboration tree.\n(Dynamic per-session <system-reminder>; DSH marks this required by default.)',
      reason: 'runtime-context-dynamic',
    }
  }
  const depthTool = /^tool:([^:]+):depth$/.exec(name)
  if (depthTool !== null) {
    if (!visibleToolNames.has(depthTool[1]!)) return undefined
    return {
      label,
      text: 'Subagent delegation depth and limit.\n(Dynamic per-session <system-reminder> when maxDepth is configured.)',
      reason: 'runtime-context-dynamic',
    }
  }
  return {
    label,
    text: '(Dynamic runtime context populated per session.)',
    reason: 'runtime-context-dynamic',
  }
}

function moduleSignature(rows: readonly { moduleName: string; baseUrl?: string; useHostBase: boolean }[]): string {
  return JSON.stringify(rows.map(row => [row.moduleName, row.baseUrl ?? '', row.useHostBase]))
}

function savedPresetRule(ctx: Context, preset: string) {
  try {
    const raw = readHostSettings<{ rules?: readonly ToolPolicyRule[] }>(ctx, TOOL_POLICY_NAMESPACE)
    if (!Array.isArray(raw?.rules)) return undefined
    return resolveRules({ rules: raw.rules }).get(preset)
  } catch {
    return undefined
  }
}

function savedPresetAdditions(ctx: Context, preset: string): readonly { readonly name: string; readonly fromPreset: string }[] {
  const policy = ctx.get('codexToolPolicy')
  if (typeof policy?.additionsFor === 'function') return policy.additionsFor(preset)
  try {
    const raw = readHostSettings<{ additions?: readonly ToolAdditionRule[] }>(ctx, TOOL_POLICY_NAMESPACE)
    if (!Array.isArray(raw?.additions)) return []
    return additionsForPreset(resolveAdditions({ additions: raw.additions }), preset)
  } catch {
    return []
  }
}

async function previewWithOverlay(
  ctx: Context,
  preset: string,
  leaseKey: ScopeKey,
  viewCtx: Context,
  viewKey: ScopeKey,
  baseline: PromptAssembly,
): Promise<{ readonly assembly: PromptAssembly; readonly overlaySections: ReadonlySet<string> }> {
  const overlaySections = new Set<string>()
  const tools = ctx.get('tools')
  const prompt = ctx.get('systemPrompt')
  if (tools === undefined || prompt === undefined) return { assembly: baseline, overlaySections }
  const defaultHidden = readDefaultHiddenTools(viewCtx, viewKey)
  const defaultDeferred = readDefaultDeferredTools(viewCtx, viewKey)
  const defaultAllowed = readDefaultAllowedTools(viewCtx, viewKey)
  const saved = savedPresetRule(ctx, preset)
  const savedAdditions = savedPresetAdditions(ctx, preset)
  const hasDefaults = (defaultHidden !== undefined && defaultHidden.size > 0)
    || (defaultDeferred !== undefined && defaultDeferred.size > 0)
    || defaultAllowed !== undefined
    || savedAdditions.length > 0
  const rule = saved ?? (hasDefaults
    ? { preset, replacePlan: false, replacePatch: false }
    : undefined)
  if (rule === undefined) return { assembly: baseline, overlaySections }

  const registry = ctx.get('agentPresets')
  const borrowedTools: BorrowedToolEntry[] = []
  const borrowedLeases: Array<AsyncDisposable> = []
  if (savedAdditions.length > 0 && typeof registry?.acquireScope === 'function') {
    const bySource = new Map<string, string[]>()
    for (const item of savedAdditions) {
      if (readScopeRegisteredTool(tools, item.name, leaseKey) !== undefined) continue
      const list = bySource.get(item.fromPreset) ?? []
      list.push(item.name)
      bySource.set(item.fromPreset, list)
    }
    for (const [fromPreset, names] of bySource) {
      try {
        const sourceLease = await registry.acquireScope(fromPreset)
        borrowedLeases.push(sourceLease)
        for (const name of names) {
          const def = readScopeRegisteredTool(tools, name, sourceLease.key)
          if (def === undefined) continue
          const meta = codexToolMetadata(def)
          if (meta?.presetEnabled === false) continue
          borrowedTools.push({ name: def.name, fromPreset, definition: def })
        }
      } catch {
        // Ignore unavailable source presets during preview.
      }
    }
  }

  try {
    const isForeignPtcRoot = !hasFilterAwareRoot(viewKey) && tools.get(RUN_CODE_NAME, leaseKey) !== undefined
    const expectedCua = isForeignPtcRoot ? undefined : expectedAgentOwnCuaTool(ctx, preset)
    const agentOwnDynamicTools = expectedCua !== undefined
      && readScopeRegisteredTool(tools, expectedCua, leaseKey) === undefined
      ? [{ name: expectedCua, description: fallbackCuaToolDescription(expectedCua) }]
      : []
    const plan = computeOverlayToolPlan(tools, viewKey, leaseKey, rule, readLegacyCapabilities(ctx), {
      ...(defaultHidden === undefined ? {} : { hidden: defaultHidden }),
      ...(defaultDeferred === undefined ? {} : { deferred: defaultDeferred }),
      ...(defaultAllowed === undefined ? {} : { allowed: defaultAllowed }),
      ...(agentOwnDynamicTools.length === 0 ? {} : { agentOwnDynamicTools }),
      ...(borrowedTools.length === 0 ? {} : { borrowedTools }),
    })
    const allDeferred = [...plan.deferredDefinitions, ...plan.borrowedDeferred.map(item => item.definition), ...plan.agentOwnDeferred]
    const suppressCuaInPreview = plan.suppressCuaPrompt
      || plan.agentOwnDeferred.some(item => CUA_TOOL_NAMES.has(item.name))
    const hasToolOverlay = plan.mask.allow !== undefined
      || (plan.mask.deny?.length ?? 0) > 0
      || plan.sources.length > 0
      || plan.borrowedKept.length > 0
      || allDeferred.length > 0
      || suppressCuaInPreview
    if (!hasToolOverlay) return { assembly: baseline, overlaySections }

    const previewKey = {}
    const preview = createScope(ctx, previewKey, { parent: leaseKey })
    try {
      const previewTools = preview.ctx.get('tools')
      const previewPrompt = preview.ctx.get('systemPrompt')
      if (previewTools === undefined || previewPrompt === undefined) return { assembly: baseline, overlaySections }
      const deny = new Set<string>([...(plan.mask.deny ?? []), ...plan.sources])
      for (const def of plan.deferredDefinitions) deny.add(def.name)
      const allow = plan.mask.allow === undefined ? undefined : plan.mask.allow.filter(name => !deny.has(name))
      const filter = {
        ...(allow === undefined ? {} : { allow }),
        ...(deny.size === 0 ? {} : { deny: [...deny] }),
      }
      if (filter.allow !== undefined || filter.deny !== undefined) {
        try { previewTools.restrict(filter) } catch { /* Ignore stale saved tool names during read-only preview. */ }
      }
      for (const item of plan.borrowedKept) {
        try { previewTools.register(item.definition) } catch { /* ignore duplicate */ }
      }
      if (plan.sources.length > 0 && plan.guidance.length > 0) {
        previewPrompt.section({ name: 'codex:tool-policy', order: 1015, text: plan.guidance })
        overlaySections.add('codex:tool-policy')
      }
      if (allDeferred.length > 0) {
        const allowedNames = new Set(allDeferred.map(def => def.name))
        if (previewTools.get('activate_tools', previewKey) === undefined) {
          try { previewTools.register(createActivateToolsDefinition(allowedNames, new Set())) } catch { /* ignore */ }
        }
        previewPrompt.section({
          name: 'codex:deferred-tools',
          order: 1018,
          interpolate: false,
          text: buildDeferredToolsGuidance(allDeferred, previewTools.get('activate_tools', previewKey) === undefined),
        })
        overlaySections.add('codex:deferred-tools')
      }
      const rawAssembly = await prompt.assemble({ scope: previewKey })
      const assembly = suppressCuaInPreview
        ? { ...rawAssembly, sections: rawAssembly.sections.filter(section => section.name !== CUA_PROMPT_SECTION_NAME) }
        : rawAssembly
      return { assembly, overlaySections }
    } catch {
      return { assembly: baseline, overlaySections: new Set<string>() }
    } finally {
      await preview.dispose()
    }
  } finally {
    for (const lease of borrowedLeases) {
      await Promise.resolve(lease[Symbol.asyncDispose]()).catch(() => {})
    }
  }
}

const probeCache = new WeakMap<ScopeKey, Map<string, PresetPromptProbe>>()

async function runProbePresetPrompts(
  ctx: Context,
  preset: string,
  expectedScope: ScopeKey | undefined,
  useCache: boolean,
  includeOverlayPreview: boolean,
): Promise<PresetPromptProbe> {
  if (typeof preset !== 'string' || !preset.trim() || preset.length > 256) throw new Error('invalid-preset-id')
  const registry = ctx.get('agentPresets')
  const prompt = ctx.get('systemPrompt')
  if (registry === undefined || prompt === undefined || typeof registry.acquireScope !== 'function'
    || typeof registry.readDocument !== 'function' || typeof registry.inspectCompositions !== 'function') {
    throw new Error('preset-prompt-catalog-unavailable')
  }
  const document = await registry.readDocument(preset)
  const lease = await registry.acquireScope(preset)
  let view: Scope | undefined
  try {
    if (expectedScope !== undefined && lease.key !== expectedScope) throw new Error('preset-prompt-revision-mismatch')
    const key = {}
    view = createScope(ctx, key, { parent: lease.key })
    const inspection = registry.inspectCompositions(view.ctx)
    if (inspection.length !== 1 || inspection[0]?.id !== preset) throw new Error('preset-prompt-revision-unavailable')
    const modules = moduleSignature(inspection[0].modules)
    const cacheKey = `${preset}\0${modules}\0${document.content}`
    if (useCache) {
      const cached = probeCache.get(lease.key)?.get(cacheKey)
      if (cached !== undefined) return cached
    }
    const active = new Set(inspection[0].modules.map(row => row.moduleName))
    const declared = candidates(document.content, name => prompt.getSectionOrder(name))
    const definitions = new Map<PresetPromptName, PromptSection>()
    const sections: PresetPromptEntry[] = []
    // Show the actual effective original, including legacy own-plugin rewrites.
    // Only marker validation suppresses those rewrites; no model runs here.
    let baseline: PromptAssembly
    try { baseline = await prompt.assemble({ scope: key }) }
    catch {
      return { scope: lease.key, modules, definitions, catalog: { preset, sections: [
        ...declared.found.map(row => ({ name: row.name, label: row.label, text: row.literal ?? '', editable: false, reason: 'assembly-unavailable' })),
        ...declared.readonly,
      ].slice(0, 200) } }
    }
    const seen = new Set<string>()
    for (const row of declared.found) {
      if (seen.has(row.name)) continue
      seen.add(row.name)
      const actual = baseline.sections.find(section => section.name === row.name)
      let reason = row.reason
        ?? (!active.has(row.module) ? 'inactive-contribution' : undefined)
        ?? (declared.found.filter(candidate => candidate.name === row.name).length !== 1 ? 'ambiguous-contribution' : undefined)
        ?? (actual === undefined ? 'not-effective-or-complete-suppressed' : undefined)
      if (reason === undefined && row.complete && (baseline.sections.length !== 1 || baseline.sections[0]?.name !== row.name)) reason = 'complete-contract-mismatch'
      if (reason === undefined) {
        const marker = `preset-prompt-probe:${randomUUID()}`
        const undo = view.ctx.get('systemPrompt')!.section({ name: row.name, order: row.order, complete: row.complete,
          interpolate: row.interpolate, text: marker })
        try {
          const probed = await prompt.assemble({ scope: key, codexPresetPromptProbe: true })
          if (probed.sections.find(section => section.name === row.name)?.text !== marker
            || JSON.stringify(probed.sections.map(section => section.name)) !== JSON.stringify(baseline.sections.map(section => section.name))
            || row.complete && (probed.sections.length !== 1 || probed.sections[0]?.name !== row.name)) reason = 'not-directly-overridable'
        } catch { reason = 'not-directly-overridable' }
        finally { undo() }
      }
      const text = actual?.text ?? row.literal ?? ''
      if (text.length > 1_000_000) reason = 'prompt-too-large'
      sections.push({
        name: row.name,
        label: row.label,
        text: text.slice(0, 1_000_000),
        editable: reason === undefined,
        order: row.order,
        complete: row.complete,
        interpolate: row.interpolate,
        kind: 'section',
        source: 'preset',
        ...(reason === undefined ? {} : { reason }),
      })
      if (reason === undefined) definitions.set(row.name, { name: row.name, order: row.order, complete: row.complete,
        interpolate: row.interpolate, text })
    }
    const { assembly: effective, overlaySections } = includeOverlayPreview
      ? await previewWithOverlay(ctx, preset, lease.key, view.ctx, key, baseline)
      : { assembly: baseline, overlaySections: new Set<string>() }
    const completeActive = declared.found.some(row => row.complete && definitions.has(row.name))
    let planPolicyAdded = false
    for (const row of effective.sections) {
      if (seen.has(row.name)) continue
      seen.add(row.name)
      if (row.name === 'plan:policy') {
        planPolicyAdded = true
        const text = row.text.trim().length > 0 ? row.text : (declared.planModeSection ?? '')
        if (text.trim().length === 0) continue
        sections.push({
          name: 'plan:policy',
          label: 'Plan mode',
          text: text.slice(0, 1_000_000),
          editable: false,
          kind: 'conditional',
          source: 'preset',
          removable: true,
          reason: 'plan-mode-conditional',
        })
        continue
      }
      if (row.text.trim().length === 0) continue
      const isOverlay = overlaySections.has(row.name)
      const label = row.name === CUA_PROMPT_SECTION_NAME ? 'Computer Use (CUA)' : row.name
      sections.push({
        name: row.name,
        label,
        text: row.text.slice(0, 1_000_000),
        editable: false,
        kind: 'section',
        source: isOverlay ? 'overlay' : 'host',
        removable: true,
        reason: isOverlay ? 'overlay-section' : 'unknown-or-host-owned-section',
      })
    }
    if (!planPolicyAdded && declared.planModeSection !== undefined && !completeActive) {
      seen.add('plan:policy')
      sections.push({
        name: 'plan:policy',
        label: 'Plan mode',
        text: declared.planModeSection.slice(0, 1_000_000),
        editable: false,
        kind: 'conditional',
        source: 'preset',
        removable: true,
        reason: 'plan-mode-conditional',
      })
    }
    const visibleToolNames = new Set(effective.tools.map(tool => tool.name))
    for (const ctxRow of effective.contexts) {
      const resolved = describeRuntimeContext(ctx, ctxRow.name, ctxRow.text, visibleToolNames)
      if (resolved === undefined) continue
      const name = seen.has(ctxRow.name) ? `context:${ctxRow.name}` : ctxRow.name
      seen.add(name)
      sections.push({
        name,
        label: resolved.label,
        text: resolved.text.slice(0, 1_000_000),
        editable: false,
        kind: 'context',
        source: 'host',
        removable: true,
        reason: resolved.reason,
      })
    }
    sections.push(...declared.readonly)
    if ((await registry.readDocument(preset)).content !== document.content) throw new Error('preset-prompt-revision-mismatch')
    const toolSummary = {
      count: effective.tools.length,
      schemaChars: JSON.stringify(effective.tools).length,
    }
    const probe: PresetPromptProbe = {
      scope: lease.key,
      modules,
      definitions,
      catalog: { preset, sections: sections.slice(0, 200), toolSummary },
    }
    if (useCache) {
      let byKey = probeCache.get(lease.key)
      if (byKey === undefined) {
        byKey = new Map()
        probeCache.set(lease.key, byKey)
      }
      byKey.set(cacheKey, probe)
    }
    return probe
  } finally {
    try { await view?.dispose() }
    finally { await lease[Symbol.asyncDispose]() }
  }
}

/** The opaque scope identity is retained only for runtime revision validation, not sent over RPC. */
export async function probePresetPrompts(ctx: Context, preset: string, expectedScope?: ScopeKey): Promise<PresetPromptProbe> {
  return runProbePresetPrompts(ctx, preset, expectedScope, false, false)
}

/** Cached variant keyed by live scope identity, active modules, and document content. */
export async function probePresetPromptsCached(ctx: Context, preset: string, expectedScope?: ScopeKey): Promise<PresetPromptProbe> {
  return runProbePresetPrompts(ctx, preset, expectedScope, true, false)
}

export async function readPresetPromptCatalog(ctx: Context, preset: string): Promise<PresetPromptCatalog> {
  return (await runProbePresetPrompts(ctx, preset, undefined, false, true)).catalog
}

export function preparePromptOverrides(probe: PresetPromptProbe, overrides: readonly PresetPromptOverride[]): PreparedPromptOverride {
  const sections = overrides.map(override => {
    const original = probe.definitions.get(override.name)
    if (original === undefined) throw new Error(`unsupported-preset-prompt-override: ${override.name}`)
    return { ...original, text: override.text }
  })
  return { scope: probe.scope, modules: probe.modules, sections }
}

export function matchesPromptRevision(ctx: Context, preset: string, prepared: PreparedPromptOverride): boolean {
  const inspection = ctx.get('agentPresets')?.inspectCompositions(ctx)
  return inspection?.length === 1 && inspection[0]?.id === preset && moduleSignature(inspection[0].modules) === prepared.modules
}
