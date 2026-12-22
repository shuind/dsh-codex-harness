/** Read-only capability inventory for presets and cross-preset tool library; never creates an Agent or evaluates `when`. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { readHostSettings } from '../contracts/settings.ts'
import { NON_BORROWABLE_TOOLS } from '../contracts/tool-policy-contract.ts'
import type {
  PresetToolCatalog,
  PresetToolEntry,
  PresetToolReplacement,
  ToolAdditionRule,
  ToolLibraryCatalog,
  ToolLibraryEntry,
  ToolLibraryPresetSummary,
} from '../contracts/tool-policy-contract.ts'
import {
  expectedAgentOwnCuaTool,
  fallbackCuaToolDescription,
  hasFilterAwareRoot,
} from '../policy/agent-tool-filter.ts'
import { codexToolMetadata, readLegacyCapabilities } from '../policy/tool-capabilities.ts'
import {
  readDefaultAllowedTools,
  readDefaultDeferredTools,
  readDefaultHiddenTools,
  readScopeRegisteredTool,
  readScopeRegisteredTools,
} from '../policy/deferred-tools.ts'
import { additionsForPreset, resolveAdditions } from '../policy/rule-resolver.ts'

const TOOL_POLICY_NAMESPACE = 'codex-tool-policy'

const TOOL_PREREQUISITES: Readonly<Record<string, readonly string[]>> = {
  inspect: ['read', 'grep'],
}

function liveAdditionsForPreset(ctx: Context, preset: string): readonly { readonly name: string; readonly fromPreset: string }[] {
  const policy = ctx.get('codexToolPolicy')
  if (typeof policy?.additionsFor === 'function') {
    return policy.additionsFor(preset)
  }
  try {
    const raw = readHostSettings<{ additions?: readonly ToolAdditionRule[] }>(ctx, TOOL_POLICY_NAMESPACE)
    if (!Array.isArray(raw?.additions)) return []
    return additionsForPreset(resolveAdditions({ additions: raw.additions }), preset)
  } catch {
    return []
  }
}

export async function readPresetToolCatalog(ctx: Context, preset: string): Promise<PresetToolCatalog> {
  if (typeof preset !== 'string' || !preset.trim() || preset.length > 256) throw new Error('invalid-preset-id')
  const registry = ctx.get('agentPresets')
  const tools = ctx.get('tools')
  if (registry === undefined || typeof registry.acquireScope !== 'function' || tools === undefined) {
    throw new Error('preset-tool-catalog-unavailable')
  }
  const lease = await registry.acquireScope(preset)
  let view: Scope | undefined
  try {
    // A child view applies inherited masks exactly as an Agent would, but has no
    // Agent driver, session, model selection, or initialization callbacks.
    const key = {}
    view = createScope(ctx, key, { parent: lease.key })
    const defaultHidden = readDefaultHiddenTools(view.ctx, key)
    const defaultAllowed = readDefaultAllowedTools(view.ctx, key)
    const rawDefinitions = readScopeRegisteredTools(tools, key)
    const rawNames = new Set(rawDefinitions.map(tool => tool.name))
    const definitions = rawDefinitions.filter(tool => !defaultHidden?.has(tool.name))
    const names = new Set(definitions.map(tool => tool.name))
    const defaultDeferred = readDefaultDeferredTools(view.ctx, key)
    const entries: PresetToolEntry[] = definitions.map(definition => {
      const codexTool = codexToolMetadata(definition)
      const conditional = codexTool !== undefined
      const replacements: PresetToolReplacement[] = []
      const action = definition.name === 'todo_write' ? 'codex-plan'
        : definition.name === 'edit' || definition.name === 'write' ? 'codex-patch' : undefined
      if (action !== undefined) {
        const targets = action === 'codex-plan' ? ['update_plan'] : ['apply_patch']
        const reason = conditional ? 'conditional' as const
          : targets.some(target => names.has(target)) ? 'target-exists' as const : undefined
        replacements.push({ action, tools: targets, available: reason === undefined,
          ...(reason === undefined ? {} : { reason }) })
      }
      const isDefaultHidden = defaultAllowed !== undefined && !defaultAllowed.has(definition.name)
      return { name: definition.name, description: definition.description.slice(0, 300), conditional, replacements,
        ...(defaultDeferred?.has(definition.name) ? { defaultDeferred: true } : {}),
        ...(isDefaultHidden ? { defaultHidden: true } : {}),
        ...(codexTool === undefined ? {} : { codexTool }) }
    })
    const isForeignPtcRoot = !hasFilterAwareRoot(key) && tools.get(RUN_CODE_NAME, lease.key) !== undefined
    const expectedCua = isForeignPtcRoot ? undefined : expectedAgentOwnCuaTool(ctx, preset)
    if (expectedCua !== undefined && !names.has(expectedCua) && !defaultHidden?.has(expectedCua)) {
      const isDefaultHidden = defaultAllowed !== undefined && !defaultAllowed.has(expectedCua)
      entries.push({
        name: expectedCua,
        description: fallbackCuaToolDescription(expectedCua).slice(0, 300),
        conditional: false,
        replacements: [],
        ...(defaultDeferred?.has(expectedCua) ? { defaultDeferred: true } : {}),
        ...(isDefaultHidden ? { defaultHidden: true } : {}),
      })
      names.add(expectedCua)
    }

    // Surface cross-preset borrowed tools so they can be managed (keep/defer/hide) in Preset Plans too.
    const borrowed = liveAdditionsForPreset(ctx, preset).filter(item => !rawNames.has(item.name) && !names.has(item.name))
    if (borrowed.length > 0) {
      const bySource = new Map<string, string[]>()
      for (const item of borrowed) {
        const list = bySource.get(item.fromPreset) ?? []
        list.push(item.name)
        bySource.set(item.fromPreset, list)
      }
      for (const [fromPreset, toolNames] of bySource) {
        try {
          const sourceLease = await registry.acquireScope(fromPreset)
          try {
            for (const toolName of toolNames) {
              if (names.has(toolName)) continue
              const def = readScopeRegisteredTool(tools, toolName, sourceLease.key)
              if (def === undefined) continue
              const meta = codexToolMetadata(def)
              if (meta?.presetEnabled === false) continue
              names.add(toolName)
              entries.push({
                name: def.name,
                description: def.description.slice(0, 300),
                conditional: false,
                replacements: [],
                addedFromPreset: fromPreset,
              })
            }
          } finally {
            await sourceLease[Symbol.asyncDispose]()
          }
        } catch {
          // Ignore unavailable source presets during read-only inspection.
        }
      }
    }

    return {
      preset,
      registeredOnly: true,
      legacyCapabilities: readLegacyCapabilities(ctx),
      tools: entries.sort((a, b) => a.name.localeCompare(b.name, 'en')),
    }
  } finally {
    try { await view?.dispose() }
    finally { await lease[Symbol.asyncDispose]() }
  }
}

interface PresetObservation {
  readonly presetId: string
  readonly def: ToolDefinition
  readonly preferredSource: boolean
}

function variantSignature(def: ToolDefinition): string {
  const cap = codexToolMetadata(def)?.capability ?? ''
  const desc = def.description.replace(/\s+/gu, ' ').trim().slice(0, 160)
  return `${def.name}\0${cap}\0${desc}`
}

function sourceRank(presetId: string, preferredSource: boolean, defaultId: string | undefined): number {
  let score = preferredSource ? 0 : 100
  if (presetId === 'standard') score += 0
  else if (presetId === defaultId) score += 1
  else if (presetId === 'codex-hybrid') score += 2
  else score += 10
  return score
}

async function listHealthyPresets(ctx: Context): Promise<ToolLibraryPresetSummary[]> {
  const registry = ctx.get('agentPresets') as unknown as {
    defaultId?: string
    remoteExportList?: () => Promise<{ presets: Array<{ id: string; name?: string; isDefault: boolean; broken?: string }> }>
    list?: () => Promise<Array<{ id: string; name?: string; broken?: string }>>
  } | undefined
  if (registry === undefined) throw new Error('tool-library-unavailable')
  if (typeof registry.remoteExportList === 'function') {
    const roster = await registry.remoteExportList()
    return roster.presets
      .filter(row => row.broken === undefined)
      .map(row => ({ id: row.id, name: row.name || row.id, isDefault: row.isDefault }))
  }
  if (typeof registry.list === 'function') {
    const rows = await registry.list()
    return rows
      .filter(row => row.broken === undefined)
      .map(row => ({ id: row.id, name: row.name || row.id, isDefault: row.id === registry.defaultId }))
  }
  throw new Error('tool-library-unavailable')
}

/** Aggregate borrowable tools across all active presets into one tool-centric library catalog. */
export async function readToolLibraryCatalog(ctx: Context): Promise<ToolLibraryCatalog> {
  const registry = ctx.get('agentPresets')
  const tools = ctx.get('tools')
  if (registry === undefined || typeof registry.acquireScope !== 'function' || tools === undefined) {
    throw new Error('tool-library-unavailable')
  }
  const presets = await listHealthyPresets(ctx)
  const defaultId = presets.find(preset => preset.isDefault)?.id
  const byName = new Map<string, Map<string, PresetObservation[]>>()
  const allNativeByName = new Map<string, Set<string>>()

  for (const preset of presets) {
    let lease: Awaited<ReturnType<typeof registry.acquireScope>> | undefined
    let view: Scope | undefined
    try {
      lease = await registry.acquireScope(preset.id)
      const key = {}
      view = createScope(ctx, key, { parent: lease.key })
      const defaultHidden = readDefaultHiddenTools(view.ctx, key)
      const defaultAllowed = readDefaultAllowedTools(view.ctx, key)
      for (const def of readScopeRegisteredTools(tools, key)) {
        if (NON_BORROWABLE_TOOLS.has(def.name)) continue
        const meta = codexToolMetadata(def)
        if (meta?.presetEnabled === false) continue
        const nativeSet = allNativeByName.get(def.name) ?? new Set<string>()
        nativeSet.add(preset.id)
        allNativeByName.set(def.name, nativeSet)

        const preferredSource = !defaultHidden?.has(def.name)
          && (defaultAllowed === undefined || defaultAllowed.has(def.name))
        const sig = variantSignature(def)
        const variants = byName.get(def.name) ?? new Map<string, PresetObservation[]>()
        byName.set(def.name, variants)
        const list = variants.get(sig) ?? []
        list.push({ presetId: preset.id, def, preferredSource })
        variants.set(sig, list)
      }
    } catch {
      // Skip unreadable presets so one broken sibling cannot break the whole library.
    } finally {
      try { await view?.dispose() }
      finally { if (lease !== undefined) await lease[Symbol.asyncDispose]() }
    }
  }

  const presetOrder = new Map(presets.map((preset, index) => [preset.id, index]))
  const orderPresets = (ids: Iterable<string>) =>
    [...new Set(ids)].sort((a, b) => (presetOrder.get(a) ?? Infinity) - (presetOrder.get(b) ?? Infinity) || a.localeCompare(b, 'en'))

  const entries: ToolLibraryEntry[] = []
  for (const [toolName, variants] of byName) {
    const distinctVariant = variants.size > 1
    const allNative = allNativeByName.get(toolName) ?? new Set<string>()
    for (const observations of variants.values()) {
      const sorted = [...observations].sort((a, b) => {
        const diff = sourceRank(a.presetId, a.preferredSource, defaultId)
          - sourceRank(b.presetId, b.preferredSource, defaultId)
        if (diff !== 0) return diff
        return (presetOrder.get(a.presetId) ?? Infinity) - (presetOrder.get(b.presetId) ?? Infinity)
      })
      const canonical = sorted[0]!
      const nativePresets = orderPresets(observations.map(item => item.presetId))
      const nativeSet = new Set(nativePresets)
      const conflictPresets = distinctVariant
        ? orderPresets([...allNative].filter(id => !nativeSet.has(id)))
        : []
      const requires = TOOL_PREREQUISITES[toolName]
      entries.push({
        name: toolName,
        fromPreset: canonical.presetId,
        description: canonical.def.description.slice(0, 300),
        nativePresets,
        ...(conflictPresets.length > 0 ? { conflictPresets } : {}),
        ...(distinctVariant ? { distinctVariant: true } : {}),
        ...(requires !== undefined ? { requires } : {}),
      })
    }
  }

  entries.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.fromPreset.localeCompare(b.fromPreset, 'en'))
  return { presets, tools: entries }
}
