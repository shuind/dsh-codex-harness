/** Atomic per-Agent tool mask, Codex adapter replacement, prompt override, and defer overlay installer. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { CODEX_SETTINGS_ENTRY, CODEX_SETTINGS_NAMESPACE, readHostSettings } from '../contracts/settings.ts'
import type { CodexSettings } from '../contracts/settings.ts'
import type { LegacyCapabilities } from '../contracts/tool-policy-contract.ts'
import { matchesPromptRevision } from '../presets/preset-prompt-catalog.ts'
import type { PreparedPromptOverride } from '../presets/preset-prompt-catalog.ts'
import { buildPlanToolDefinition, registerCodexPlanAndPatch } from '../tools/exec-plan-tools.ts'
import { buildPatchToolDefinition } from '../tools/patch-tool.ts'
import {
  CUA_TOOL_NAMES,
  ensureNativeAgentFilterRoot,
  expectedAgentOwnCuaTool,
  fallbackCuaToolDescription,
  hasFilterAwareRoot,
  installCuaPromptSuppression,
  registerAgentOwnToolFilter,
} from './agent-tool-filter.ts'
import {
  ACTIVATE_TOOLS_NAME,
  readDefaultAllowedTools,
  readDefaultDeferredTools,
  readDefaultHiddenTools,
  readScopeRegisteredTool,
  yieldDeferredToolsOverlay,
} from './deferred-tools.ts'
import type { DeferredToolDescriptor } from './deferred-tools.ts'
import { computeOverlayToolPlan } from './overlay-plan.ts'
import type { BorrowedToolEntry } from './overlay-plan.ts'
import type { ResolvedRule } from './rule-resolver.ts'

/**
 * Install only through an exact Agent scope. Replacement is deliberately limited
 * to builtin source names: arbitrary tools, argument adapters, and third-party
 * name-specific tools/pre-execute policy are not made equivalent by this overlay.
 */
function materializeBorrowedTool(agent: Agent, entry: BorrowedToolEntry): ToolDefinition {
  if (entry.codexBuiltin === undefined) return entry.definition
  const currentSettings = (): CodexSettings => ({
    ...CODEX_SETTINGS_ENTRY,
    ...readHostSettings<CodexSettings>(agent.ctx, CODEX_SETTINGS_NAMESPACE),
  })
  if (entry.codexBuiltin === 'patch') {
    return buildPatchToolDefinition(agent.ctx, currentSettings, {
      capability: 'patchToolEnabled',
      presetEnabled: true,
    }, true)
  }
  return buildPlanToolDefinition(agent.ctx, currentSettings, {
    capability: 'planToolEnabled',
    presetEnabled: true,
  }, true)
}

export function installOverlay(
  agent: Agent,
  rule: ResolvedRule,
  legacyCapabilities: Readonly<LegacyCapabilities>,
  preparedPrompts: PreparedPromptOverride | undefined,
  onDispose: () => void,
  borrowedTools: readonly BorrowedToolEntry[] = [],
): () => void {
  if (scopeOf(agent.ctx) !== agent) {
    throw new Error('codex-tool-policy: an exact Agent scope is required')
  }
  if (preparedPrompts !== undefined && (scopeParentOf(agent) !== preparedPrompts.scope
    || !matchesPromptRevision(agent.ctx, rule.preset, preparedPrompts))) throw new Error('preset-prompt-revision-mismatch')
  const tools = agent.ctx.get('tools')
  if (tools === undefined) throw new Error('codex-tool-policy: the Agent has no tools service')
  const upstream = scopeParentOf(agent)
  const isForeignPtcRoot = !hasFilterAwareRoot(agent)
    && upstream !== undefined
    && tools.get(RUN_CODE_NAME, upstream) !== undefined
  const dynamicAgentOwnMap = new Map<string, DeferredToolDescriptor>()
  if (!isForeignPtcRoot) {
    const expectedCua = expectedAgentOwnCuaTool(agent.ctx, rule.preset)
    if (expectedCua !== undefined && readScopeRegisteredTool(tools, expectedCua, upstream) === undefined) {
      const existing = readScopeRegisteredTool(tools, expectedCua, agent)
      dynamicAgentOwnMap.set(expectedCua, {
        name: expectedCua,
        description: existing?.description ?? fallbackCuaToolDescription(expectedCua),
      })
    }
    for (const cuaName of CUA_TOOL_NAMES) {
      if (dynamicAgentOwnMap.has(cuaName)) continue
      if (readScopeRegisteredTool(tools, cuaName, upstream) !== undefined) continue
      const existing = readScopeRegisteredTool(tools, cuaName, agent)
      if (existing !== undefined) {
        dynamicAgentOwnMap.set(cuaName, { name: cuaName, description: existing.description })
      }
    }
  }
  const ignoredDynamicTools = new Set<string>()
  for (const choice of rule.tools ?? []) {
    if (CUA_TOOL_NAMES.has(choice.name)
      && !dynamicAgentOwnMap.has(choice.name)
      && readScopeRegisteredTool(tools, choice.name, upstream) === undefined
      && readScopeRegisteredTool(tools, choice.name, agent) === undefined) {
      ignoredDynamicTools.add(choice.name)
    }
  }
  const activeBorrowed: BorrowedToolEntry[] = []
  const borrowedNames = new Set<string>()
  for (const entry of borrowedTools) {
    if (borrowedNames.has(entry.name)) continue
    // Never shadow a tool already registered natively on this preset or Agent.
    if (readScopeRegisteredTool(tools, entry.name, upstream) !== undefined
      || readScopeRegisteredTool(tools, entry.name, agent) !== undefined) continue
    borrowedNames.add(entry.name)
    activeBorrowed.push(entry)
  }

  for (const tool of [...rule.allow ?? [], ...rule.deny ?? [], ...rule.tools?.map(choice => choice.name) ?? []]) {
    if (dynamicAgentOwnMap.has(tool) || ignoredDynamicTools.has(tool) || borrowedNames.has(tool)) continue
    const visible = readScopeRegisteredTool(tools, tool, agent)
    const inherited = readScopeRegisteredTool(tools, tool, upstream)
    if (visible !== undefined && inherited !== visible) {
      throw new Error(`codex-tool-policy: cannot restrict Agent-local tool ${JSON.stringify(tool)}`)
    }
  }
  for (const tool of [...rule.allow ?? [], ...rule.deny ?? []]) {
    if (dynamicAgentOwnMap.has(tool) || borrowedNames.has(tool)) continue
    if (readScopeRegisteredTool(tools, tool, upstream) === undefined) {
      throw new Error(`codex-tool-policy: unknown inherited tool ${JSON.stringify(tool)}`)
    }
  }
  for (const choice of rule.tools ?? []) {
    if (dynamicAgentOwnMap.has(choice.name) || ignoredDynamicTools.has(choice.name)) continue
    if (borrowedNames.has(choice.name)) {
      if (choice.action === 'codex-plan' || choice.action === 'codex-patch') {
        throw new Error(`codex-tool-policy: cannot apply replacement ${JSON.stringify(choice.action)} to borrowed tool ${JSON.stringify(choice.name)}`)
      }
      continue
    }
    const inherited = readScopeRegisteredTool(tools, choice.name, upstream)
    const visible = readScopeRegisteredTool(tools, choice.name, agent)
    if (inherited === undefined && visible === undefined) {
      throw new Error(`codex-tool-policy: unknown or unavailable source tool ${JSON.stringify(choice.name)} in explicit choice`)
    }
    if (inherited !== undefined && visible === undefined
      && (choice.action === 'codex-plan' || choice.action === 'codex-patch' || choice.action === 'defer')) {
      throw new Error(`codex-tool-policy: cannot ${choice.action === 'defer' ? 'defer' : 'replace'} conditional source tool ${JSON.stringify(choice.name)}`)
    }
  }

  const defaultHidden = readDefaultHiddenTools(agent.ctx, agent)
  const defaultDeferred = readDefaultDeferredTools(agent.ctx, agent)
  const defaultAllowed = readDefaultAllowedTools(agent.ctx, agent)
  const agentOwnDynamicTools = [...dynamicAgentOwnMap.values()]
  const computed = computeOverlayToolPlan(tools, agent, upstream, rule, legacyCapabilities, {
    ...(defaultHidden === undefined ? {} : { hidden: defaultHidden }),
    ...(defaultDeferred === undefined ? {} : { deferred: defaultDeferred }),
    ...(defaultAllowed === undefined ? {} : { allowed: defaultAllowed }),
    ...(agentOwnDynamicTools.length === 0 ? {} : { agentOwnDynamicTools }),
    ...(ignoredDynamicTools.size === 0 ? {} : { ignoredDynamicTools }),
    ...(activeBorrowed.length === 0 ? {} : { borrowedTools: activeBorrowed }),
  })
  const {
    mask,
    plan,
    patches,
    sources,
    deferredDefinitions,
    borrowedKept,
    borrowedDeferred,
    agentOwnHidden,
    agentOwnDeferred,
    agentOwnAllowedOnly,
    agentOwnExplicitlyAdmitted,
    suppressCuaPrompt,
    guidance,
    inactiveConditionalTargets,
  } = computed
  if (inactiveConditionalTargets.length > 0) {
    throw new Error(`codex-tool-policy: cannot replace conditional source tool ${JSON.stringify(inactiveConditionalTargets[0])}`)
  }
  const disabledSections = new Set(rule.disabledPromptSections ?? [])

  for (const tool of sources) {
    const definition = readScopeRegisteredTool(tools, tool, agent)
    if (readScopeRegisteredTool(tools, tool, upstream) !== definition) {
      throw new Error(`codex-tool-policy: cannot replace Agent-local source tool ${JSON.stringify(tool)}`)
    }
  }
  for (const definition of deferredDefinitions) {
    if (readScopeRegisteredTool(tools, definition.name, upstream) !== definition) {
      throw new Error(`codex-tool-policy: cannot defer Agent-local source tool ${JSON.stringify(definition.name)}`)
    }
  }
  const hasDeferred = deferredDefinitions.length > 0 || agentOwnDeferred.length > 0 || borrowedDeferred.length > 0
  const needsAgentOwnFilter = agentOwnHidden.length > 0 || agentOwnDeferred.length > 0 || agentOwnAllowedOnly !== undefined
  const replacementAdditions = new Set<string>([
    ...(plan ? ['update_plan'] : []),
    ...(patches.length > 0 ? ['apply_patch'] : []),
    ...(hasDeferred ? [ACTIVATE_TOOLS_NAME] : []),
  ])
  for (const tool of replacementAdditions) {
    if (readScopeRegisteredTool(tools, tool, agent) !== undefined) {
      throw new Error(`codex-tool-policy: replacement tool ${JSON.stringify(tool)} already exists; refusing to shadow another implementation`)
    }
  }
  const effectiveBorrowedKept = borrowedKept.filter(entry => !replacementAdditions.has(entry.name))
  const effectiveBorrowedDeferred = borrowedDeferred.filter(entry => !replacementAdditions.has(entry.name))
  const borrowedKeptDefs = effectiveBorrowedKept.map(entry => materializeBorrowedTool(agent, entry))
  const borrowedDeferredDefs = effectiveBorrowedDeferred.map(entry => materializeBorrowedTool(agent, entry))
  const finalHasDeferred = deferredDefinitions.length > 0 || agentOwnDeferred.length > 0 || borrowedDeferredDefs.length > 0
  if (patches.length > 0 && agent.ctx.get('fs') === undefined) {
    throw new Error('codex-tool-policy: builtin file-edit replacement requires the mounted fs capability')
  }
  const needsPrompt = sources.length > 0 || finalHasDeferred
    || (preparedPrompts?.sections.length ?? 0) > 0 || disabledSections.size > 0
  const systemPrompt = needsPrompt ? agent.ctx.get('systemPrompt') : undefined
  if (needsPrompt && systemPrompt === undefined) {
    throw new Error('codex-tool-policy: replacements require the mounted systemPrompt service')
  }

  // These registrations and the helper have synchronous disposers. Yield exact
  // effects so a later refusal rolls back every earlier mask before it escapes.
  const dispose = agent.ctx.effect(function* () {
    yield onDispose
    for (const section of preparedPrompts?.sections ?? []) yield systemPrompt!.section(section)
    if (mask.allow !== undefined || mask.deny !== undefined) yield tools.restrict(mask)
    // Own registrations are exempt from restrict(). Never leave an unhidden
    // Agent-local source alongside a newly granted Codex capability.
    for (const tool of mask.deny ?? []) {
      if (readScopeRegisteredTool(tools, tool, agent) !== undefined) {
        throw new Error(`codex-tool-policy: cannot hide Agent-local tool ${JSON.stringify(tool)}`)
      }
    }
    if (sources.length > 0) {
      yield tools.restrict({ deny: sources })
      for (const tool of sources) {
        if (readScopeRegisteredTool(tools, tool, agent) !== undefined) {
          throw new Error(`codex-tool-policy: cannot hide Agent-local source tool ${JSON.stringify(tool)}`)
        }
      }
      yield registerCodexPlanAndPatch(agent.ctx, { plan, patch: patches.length > 0,
        capabilityAuthority: { planToolEnabled: plan, patchToolEnabled: patches.length > 0 } })
      yield systemPrompt!.section({ name: 'codex:tool-policy', order: 1015, text: guidance })
    }
    for (const def of borrowedKeptDefs) {
      yield tools.register(def)
    }
    if (needsAgentOwnFilter && !hasFilterAwareRoot(agent)) {
      const agentPresets = agent.ctx.get('agentPresets')
      const agents = agent.ctx.get('agents')
      const boundary = agents?.turnBoundaryOf(agent.session)
      const isBlank = boundary !== undefined && boundary.openTurnStartSeq === null && boundary.lastTurn === 0
      const canSwitchPreset = agentPresets !== undefined && agent.status === 'idle' && isBlank
      if (!canSwitchPreset) {
        ensureNativeAgentFilterRoot(agent)
      } else {
        yield agent.ctx.on('agent/status', ({ agent: target, status }) => {
          if (target === agent && status === 'running') ensureNativeAgentFilterRoot(agent)
        }, { global: true })
      }
    }
    if (finalHasDeferred) {
      yield* yieldDeferredToolsOverlay(tools, systemPrompt!, deferredDefinitions, agent, {
        ...(agentOwnDeferred.length === 0 ? {} : { agentOwnDeferred }),
        ...(borrowedDeferredDefs.length === 0 ? {} : { borrowedDeferred: borrowedDeferredDefs }),
        ...(agentOwnHidden.length === 0 ? {} : { agentOwnHidden: new Set(agentOwnHidden) }),
        ...(agentOwnAllowedOnly === undefined ? {} : { agentOwnAllowedOnly }),
        ...(agentOwnExplicitlyAdmitted.length === 0 ? {} : { agentOwnExplicitlyAdmitted: new Set(agentOwnExplicitlyAdmitted) }),
      })
    } else if (needsAgentOwnFilter) {
      yield registerAgentOwnToolFilter(agent, {
        ...(agentOwnHidden.length === 0 ? {} : { hidden: new Set(agentOwnHidden) }),
        ...(agentOwnAllowedOnly === undefined ? {} : { allowedOnly: agentOwnAllowedOnly }),
        ...(agentOwnExplicitlyAdmitted.length === 0 ? {} : { explicitlyAdmitted: new Set(agentOwnExplicitlyAdmitted) }),
      })
    }
    if (suppressCuaPrompt) {
      yield installCuaPromptSuppression(agent.ctx, () => true)
    }
    if (disabledSections.size > 0) {
      const disabledSectionNames = new Set<string>()
      const disabledContextNames = new Set<string>()
      for (const entry of disabledSections) {
        if (entry.startsWith('context:')) {
          const contextName = entry.slice('context:'.length)
          if (contextName.length > 0) disabledContextNames.add(contextName)
        } else {
          disabledSectionNames.add(entry)
          disabledContextNames.add(entry)
        }
      }
      for (const contextName of disabledContextNames) {
        try {
          yield systemPrompt!.context({
            name: contextName,
            order: 0,
            required: false,
            interpolate: false,
            text: '',
          })
        } catch {
          // Ignore if this exact Agent scope already registered this context name.
        }
      }
      yield agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const assembled = await next()
        if (context.codexPresetPromptProbe === true) return assembled
        return {
          ...assembled,
          sections: assembled.sections.filter(section => !disabledSectionNames.has(section.name)),
          contexts: assembled.contexts.filter(entry => !disabledContextNames.has(entry.name)),
        }
      }, { prepend: true })
    }
  }, `codex-tool-policy:${rule.preset}`)
  return () => { void dispose() }
}
