/** Atomic per-Agent tool mask, Codex adapter replacement, prompt override, and defer overlay installer. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import type { LegacyCapabilities } from '../contracts/tool-policy-contract.ts'
import { matchesPromptRevision } from '../presets/preset-prompt-catalog.ts'
import type { PreparedPromptOverride } from '../presets/preset-prompt-catalog.ts'
import { registerCodexExecAndPlan } from '../tools/exec-plan-tools.ts'
import {
  ACTIVATE_TOOLS_NAME,
  readDefaultAllowedTools,
  readDefaultDeferredTools,
  readDefaultHiddenTools,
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
  for (const choice of rule.tools ?? []) {
    if (tools.get(choice.name, agent) === undefined) {
      throw new Error(`codex-tool-policy: unknown or unavailable source tool ${JSON.stringify(choice.name)} in explicit choice`)
    }
  }
  for (const tool of [...rule.allow ?? [], ...rule.deny ?? [], ...rule.tools?.map(choice => choice.name) ?? []]) {
    const visible = tools.get(tool, agent)
    if (visible !== undefined && tools.get(tool, upstream) !== visible) {
      throw new Error(`codex-tool-policy: cannot restrict Agent-local tool ${JSON.stringify(tool)}`)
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
  const { mask, shells, plan, patches, sources, deferredDefinitions, guidance } = computed
  const disabledSections = new Set(rule.disabledPromptSections ?? [])

  for (const tool of sources) {
    const definition = tools.get(tool, agent)
    // `when` is registration-owned and cannot be copied from a ToolDefinition.
    // Without a step toolSet, executable() rejects every conditional registration.
    if (tools.executable(tool, agent) !== definition) {
      throw new Error(`codex-tool-policy: cannot replace conditional source tool ${JSON.stringify(tool)}; its activation condition must not be discarded`)
    }
    if (tools.get(tool, upstream) !== definition) {
      throw new Error(`codex-tool-policy: cannot replace Agent-local source tool ${JSON.stringify(tool)}`)
    }
  }
  for (const definition of deferredDefinitions) {
    if (tools.executable(definition.name, agent) !== definition) {
      throw new Error(`codex-tool-policy: cannot defer conditional source tool ${JSON.stringify(definition.name)}; its activation condition must not be discarded`)
    }
    if (tools.get(definition.name, upstream) !== definition) {
      throw new Error(`codex-tool-policy: cannot defer Agent-local source tool ${JSON.stringify(definition.name)}`)
    }
  }
  const additions = [
    ...(shells.length > 0 ? ['exec_command', 'write_stdin'] : []),
    ...(plan ? ['update_plan'] : []),
    ...(patches.length > 0 ? ['apply_patch'] : []),
    ...(deferredDefinitions.length > 0 ? [ACTIVATE_TOOLS_NAME] : []),
  ]
  for (const tool of additions) {
    if (tools.get(tool, agent) !== undefined) {
      throw new Error(`codex-tool-policy: replacement tool ${JSON.stringify(tool)} already exists; refusing to shadow another implementation`)
    }
  }
  if (shells.length > 0 && agent.ctx.get('shell') === undefined) {
    throw new Error('codex-tool-policy: builtin shell replacement requires the mounted shell capability')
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
      if (tools.get(tool, agent) !== undefined) {
        throw new Error(`codex-tool-policy: cannot hide Agent-local tool ${JSON.stringify(tool)}`)
      }
    }
    if (sources.length > 0) {
      yield tools.restrict({ deny: sources })
      for (const tool of sources) {
        if (tools.get(tool, agent) !== undefined) {
          throw new Error(`codex-tool-policy: cannot hide Agent-local source tool ${JSON.stringify(tool)}`)
        }
      }
      yield registerCodexExecAndPlan(agent.ctx, { terminal: shells.length > 0, plan, patch: patches.length > 0,
        capabilityAuthority: { terminalToolsEnabled: shells.length > 0, planToolEnabled: plan, patchToolEnabled: patches.length > 0 } })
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
