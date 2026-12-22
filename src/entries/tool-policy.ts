/** Opt-in Host overlays for future Agents; source presets and Persona stay untouched. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import { effectiveToolAction } from '../contracts/tool-policy-contract.ts'
import type { LegacyCapabilities, ToolAdditionRule } from '../contracts/tool-policy-contract.ts'
import {
  readDefaultAllowedTools,
  readDefaultDeferredTools,
  readDefaultHiddenTools,
  readScopeRegisteredTool,
} from '../policy/deferred-tools.ts'
import { installOverlay } from '../policy/overlay-installer.ts'
import type { BorrowedToolEntry } from '../policy/overlay-plan.ts'
import { additionsForPreset, Config, resolveAdditions, resolveRules } from '../policy/rule-resolver.ts'
import type { ResolvedRule, ToolPolicyConfigSource } from '../policy/rule-resolver.ts'
import { codexToolMetadata, readLegacyCapabilities } from '../policy/tool-capabilities.ts'
import { preparePromptOverrides, probePresetPromptsCached } from '../presets/preset-prompt-catalog.ts'
import type { PreparedPromptOverride } from '../presets/preset-prompt-catalog.ts'

export type { ToolAction, ToolActionRule, ToolAdditionRule, ToolPolicyRule } from '../contracts/tool-policy-contract.ts'
export { additionsForPreset, Config, resolveAdditions } from '../policy/rule-resolver.ts'
export type { ToolPolicyConfigSource } from '../policy/rule-resolver.ts'

export const name = 'codex-tool-policy'
export const inject = ['tools', 'agents', 'agentPresets']

interface ScopeLease extends AsyncDisposable {
  readonly key: ScopeKey
}

interface AgentToolSnapshot {
  readonly rules: ReadonlyMap<string, ResolvedRule>
  readonly additions: readonly ToolAdditionRule[]
  readonly legacyCapabilities: Readonly<LegacyCapabilities>
  activeRule?: ResolvedRule
  readonly promptPlans: Map<string, PreparedPromptOverride | Error>
  readonly borrowedPlans: Map<string, readonly BorrowedToolEntry[]>
  readonly sourceLeases: Map<string, ScopeLease>
  activePromptNames?: ReadonlySet<string>
}

interface Overlay {
  readonly preset: string
  readonly dispose: () => void
}

function disposeLeases(leases: Map<string, ScopeLease>): void {
  const entries = [...leases.values()]
  leases.clear()
  for (const lease of entries) {
    void Promise.resolve(lease[Symbol.asyncDispose]()).catch(() => {})
  }
}

/**
 * Affect future Agent lifecycles only. No existing-agent scan, polling, prompt
 * rewrite, source-preset edit, or executor replacement is performed.
 */
export function apply(ctx: Context, config: ToolPolicyConfigSource = {}): void {
  const currentConfig = (): Config => 'get' in config ? config.get() ?? {} : config
  const initialConfig = currentConfig()
  resolveRules(initialConfig)
  resolveAdditions(initialConfig)
  // A save changes only future Agents, including their later blank-preset switches.
  const snapshots = new WeakMap<Agent, AgentToolSnapshot>()
  const activeSnapshots = new Set<AgentToolSnapshot>()
  const overlays = new Map<Agent, Overlay>()
  let active = true
  ctx.provide('codexToolPolicy', {
    enabled(agent, name, metadata) {
      const snapshot = snapshots.get(agent)
      if (snapshot === undefined) return undefined
      if (!metadata.presetEnabled) return false
      return effectiveToolAction(snapshot.activeRule, name, {
        legacyCapabilities: snapshot.legacyCapabilities, codexTool: metadata,
      }) !== 'hide'
    },
    hasPromptOverride(scope, name) { return snapshots.get(scope as Agent)?.activePromptNames?.has(name) === true },
    additionsFor(preset) {
      try {
        return additionsForPreset(resolveAdditions(currentConfig()), preset)
      } catch {
        return []
      }
    },
  })

  const remove = (agent: Agent): void => {
    const snapshot = snapshots.get(agent)
    if (snapshot !== undefined) { delete snapshot.activeRule; delete snapshot.activePromptNames }
    const previous = overlays.get(agent)
    if (previous === undefined) return
    overlays.delete(agent)
    previous.dispose()
  }
  const releaseAgent = (agent: Agent): void => {
    remove(agent)
    const snapshot = snapshots.get(agent)
    if (snapshot !== undefined) {
      disposeLeases(snapshot.sourceLeases)
      activeSnapshots.delete(snapshot)
      snapshots.delete(agent)
    }
  }
  const reconcile = (agent: Agent, baselineOnly = false): void => {
    const preset = ctx.agentPresets.composedPreset(agent.ctx)
      ?? ctx.agentPresets.presetForSession(agent.session)
      ?? undefined
    if (!baselineOnly && overlays.get(agent)?.preset === preset) return
    remove(agent)
    const snapshot = snapshots.get(agent)
    const defaultDeferred = readDefaultDeferredTools(agent.ctx, agent)
    const defaultHidden = readDefaultHiddenTools(agent.ctx, agent)
    const defaultAllowed = readDefaultAllowedTools(agent.ctx, agent)
    const borrowed = preset === undefined || baselineOnly ? [] : (snapshot?.borrowedPlans.get(preset) ?? [])
    const hasPresetDefaults = (defaultDeferred !== undefined && defaultDeferred.size > 0)
      || (defaultHidden !== undefined && defaultHidden.size > 0)
      || defaultAllowed !== undefined
      || borrowed.length > 0
    const rule = preset === undefined
      ? undefined
      : (baselineOnly ? undefined : snapshot?.rules.get(preset))
        ?? (hasPresetDefaults
          ? { preset, replacePlan: false, replacePatch: false }
          : undefined)
    if (rule === undefined || snapshot === undefined) return
    const prepared = baselineOnly ? undefined : snapshot.promptPlans.get(rule.preset)
    if (prepared instanceof Error) throw prepared
    if ((rule.promptOverrides?.length ?? 0) > 0 && prepared === undefined) throw new Error('preset-prompt-plan-unavailable')
    let installed: Overlay | undefined
    const dispose = installOverlay(agent, rule, snapshot.legacyCapabilities, prepared, () => {
      if (installed !== undefined && overlays.get(agent) === installed) {
        overlays.delete(agent)
        delete snapshot.activeRule
        delete snapshot.activePromptNames
      }
    }, borrowed)
    installed = { preset: rule.preset, dispose }
    overlays.set(agent, installed)
    snapshot.activeRule = rule
    if (prepared !== undefined) snapshot.activePromptNames = new Set(prepared.sections.map(section => section.name))
  }

  const isBlankSession = (agent: Agent): boolean => {
    const boundary = ctx.agents.turnBoundaryOf(agent.session)
    return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
  }

  ctx.on('agent/created', ({ agent, signal }) => {
    if (!active) return
    signal?.throwIfAborted()
    const cfg = currentConfig()
    const snapshot: AgentToolSnapshot = {
      rules: resolveRules(cfg),
      additions: resolveAdditions(cfg),
      legacyCapabilities: readLegacyCapabilities(ctx),
      promptPlans: new Map(),
      borrowedPlans: new Map(),
      sourceLeases: new Map(),
    }
    snapshots.set(agent, snapshot)
    activeSnapshots.add(snapshot)
    const blank = isBlankSession(agent)
    const bound = ctx.agentPresets.composedPreset(agent.ctx) ?? ctx.agentPresets.presetForSession(agent.session)
    const promptTargets = [...snapshot.rules.values()].filter(rule => (rule.promptOverrides?.length ?? 0) > 0)
    const activePromptTargets = blank
      ? promptTargets
      : bound === undefined
        ? []
        : promptTargets.filter(rule => rule.preset === bound)
    const additionTargets = new Set<string>()
    for (const entry of snapshot.additions) {
      for (const preset of entry.presets) {
        if (blank || preset === bound) additionTargets.add(preset)
      }
    }
    const canAcquireScope = typeof ctx.agentPresets.acquireScope === 'function'
    if (activePromptTargets.length === 0 && (!canAcquireScope || additionTargets.size === 0)) {
      reconcile(agent)
      return
    }
    // Factory setup is finished; queued model work is held until this returns.
    return (async () => {
      try {
        for (const rule of activePromptTargets) {
          try {
            const probe = await probePresetPromptsCached(ctx, rule.preset, rule.preset === bound ? scopeParentOf(agent) : undefined)
            snapshot.promptPlans.set(rule.preset, preparePromptOverrides(probe, rule.promptOverrides!))
          } catch (error) {
            // A stale/unsupported sibling target cannot block the current preset.
            snapshot.promptPlans.set(rule.preset, error instanceof Error ? error : new Error(String(error)))
          }
        }
        if (canAcquireScope && additionTargets.size > 0) {
          const neededSources = new Set<string>()
          for (const targetPreset of additionTargets) {
            for (const item of additionsForPreset(snapshot.additions, targetPreset)) {
              neededSources.add(item.fromPreset)
            }
          }
          for (const fromPreset of neededSources) {
            signal?.throwIfAborted()
            try {
              const lease = await ctx.agentPresets.acquireScope(fromPreset)
              snapshot.sourceLeases.set(fromPreset, lease)
            } catch (error) {
              ctx.logger.warn(`codex-tool-policy: could not acquire source preset ${JSON.stringify(fromPreset)} for borrowed tools: ${String(error)}`)
            }
          }
          for (const targetPreset of additionTargets) {
            const entries: BorrowedToolEntry[] = []
            for (const item of additionsForPreset(snapshot.additions, targetPreset)) {
              const lease = snapshot.sourceLeases.get(item.fromPreset)
              if (lease === undefined) continue
              const def = readScopeRegisteredTool(ctx.tools, item.name, lease.key)
              if (def === undefined) {
                ctx.logger.warn(`codex-tool-policy: borrowed tool ${JSON.stringify(item.name)} not found in preset ${JSON.stringify(item.fromPreset)}`)
                continue
              }
              const meta = codexToolMetadata(def)
              if (meta?.presetEnabled === false) continue
              const codexBuiltin = meta?.capability === 'patchToolEnabled'
                ? 'patch' as const
                : meta?.capability === 'planToolEnabled'
                  ? 'plan' as const
                  : undefined
              entries.push({
                name: def.name,
                fromPreset: item.fromPreset,
                definition: def,
                ...(codexBuiltin === undefined ? {} : { codexBuiltin }),
              })
            }
            if (entries.length > 0) snapshot.borrowedPlans.set(targetPreset, entries)
          }
        }
        signal?.throwIfAborted()
        if (!active) {
          releaseAgent(agent)
          return undefined
        }
        reconcile(agent)
        return undefined
      } catch (error) {
        releaseAgent(agent)
        throw error
      }
    })()
  })
  ctx.on('agent-preset/selected', sessionId => {
    if (!active) return
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined || !snapshots.has(agent) || agent.status !== 'idle') return
    if (!isBlankSession(agent)) return
    // This event is emit, not serial: keep reconciliation entirely synchronous.
    // A rejected explicit overlay falls back to the preset's own default baseline (if any).
    try {
      reconcile(agent)
    } catch (error) {
      ctx.logger.warn(`codex-tool-policy: preset selection overlay refused for ${agent.id}: ${String(error)}`)
      try {
        reconcile(agent, true)
      } catch (fallbackError) {
        ctx.logger.warn(`codex-tool-policy: preset baseline fallback refused for ${agent.id}: ${String(fallbackError)}`)
      }
    }
  })
  ctx.on('agent/disposed', ({ agent }) => { releaseAgent(agent) })
  // Registrations belong to agent.ctx, but must also unwind on Host-plugin unload.
  ctx.effect(() => () => {
    active = false
    for (const agent of [...overlays.keys()].reverse()) remove(agent)
    for (const snapshot of [...activeSnapshots]) disposeLeases(snapshot.sourceLeases)
    activeSnapshots.clear()
  }, 'codex-tool-policy: Host overlay ownership')
}

export default { name, inject, Config, apply }
