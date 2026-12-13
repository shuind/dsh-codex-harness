/** Atomic per-Agent tool mask, Codex adapter replacement, prompt override, and defer overlay installer. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import type { LegacyCapabilities } from '../contracts/tool-policy-contract.ts'
import { matchesPromptRevision } from '../presets/preset-prompt-catalog.ts'
import type { PreparedPromptOverride } from '../presets/preset-prompt-catalog.ts'
import { registerCodexPlanAndPatch } from '../tools/exec-plan-tools.ts'
import {
  ACTIVATE_TOOLS_NAME,
  readDefaultAllowedTools,
  readDefaultDeferredTools,
  readDefaultHiddenTools,
  readScopeRegisteredTool,
  yieldDeferredToolsOverlay,
} from './deferred-tools.ts'
import { computeOverlayToolPlan } from './overlay-plan.ts'
import type { ResolvedRule } from './rule-resolver.ts'

/**
 * Install only through an exact Agent scope. Replacement is deliberately limited
 * to builtin source names: arbitrary tools, argument adapters, and third-party
 * name-specific tools/pre-execute policy are not made equivalent by this overlay.
 */
export function installOverlay(
  agent: Agent,
  rule: ResolvedRule,
  legacyCapabilities: Readonly<LegacyCapabilities>,
  preparedPrompts: PreparedPromptOverride | undefined,
  onDispose: () => void,
): () => void {
  if (scopeOf(agent.ctx) !== agent) {
    throw new Error('codex-tool-policy: an exact Agent scope is required')
  }
  if (preparedPrompts !== undefined && (scopeParentOf(agent) !== preparedPrompts.scope
    || !matchesPromptRevision(agent.ctx, rule.preset, preparedPrompts))) throw new Error('preset-prompt-revision-mismatch')
  const tools = agent.ctx.get('tools')
  if (tools === undefined) throw new Error('codex-tool-policy: the Agent has no tools service')
  const upstream = scopeParentOf(agent)
  for (const tool of [...rule.allow ?? [], ...rule.deny ?? [], ...rule.tools?.map(choice => choice.name) ?? []]) {
    const visible = readScopeRegisteredTool(tools, tool, agent)
    const inherited = readScopeRegisteredTool(tools, tool, upstream)
    if (visible !== undefined && inherited !== visible) {
      throw new Error(`codex-tool-policy: cannot restrict Agent-local tool ${JSON.stringify(tool)}`)
    }
  }
  for (const tool of [...rule.allow ?? [], ...rule.deny ?? []]) {
    if (readScopeRegisteredTool(tools, tool, upstream) === undefined) {
      throw new Error(`codex-tool-policy: unknown inherited tool ${JSON.stringify(tool)}`)
    }
  }
  for (const choice of rule.tools ?? []) {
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
  const computed = computeOverlayToolPlan(tools, agent, upstream, rule, legacyCapabilities, {
    ...(defaultHidden === undefined ? {} : { hidden: defaultHidden }),
    ...(defaultDeferred === undefined ? {} : { deferred: defaultDeferred }),
    ...(defaultAllowed === undefined ? {} : { allowed: defaultAllowed }),
  })
  const { mask, plan, patches, sources, deferredDefinitions, guidance, inactiveConditionalTargets } = computed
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
  const additions = [
    ...(plan ? ['update_plan'] : []),
    ...(patches.length > 0 ? ['apply_patch'] : []),
    ...(deferredDefinitions.length > 0 ? [ACTIVATE_TOOLS_NAME] : []),
  ]
  for (const tool of additions) {
    if (readScopeRegisteredTool(tools, tool, agent) !== undefined) {
      throw new Error(`codex-tool-policy: replacement tool ${JSON.stringify(tool)} already exists; refusing to shadow another implementation`)
    }
  }
  if (patches.length > 0 && agent.ctx.get('fs') === undefined) {
    throw new Error('codex-tool-policy: builtin file-edit replacement requires the mounted fs capability')
  }
  const needsPrompt = sources.length > 0 || deferredDefinitions.length > 0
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
    if (deferredDefinitions.length > 0) {
      yield* yieldDeferredToolsOverlay(tools, systemPrompt!, deferredDefinitions, agent)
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
