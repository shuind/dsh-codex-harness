/** Read-only capability inventory for a preset; never creates an Agent or evaluates `when`. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Scope } from '@deepseek-ai/dsh-scope'
import type { PresetToolCatalog, PresetToolEntry, PresetToolReplacement } from '../contracts/tool-policy-contract.ts'
import {
  expectedAgentOwnCuaTool,
  fallbackCuaToolDescription,
  hasFilterAwareRoot,
} from '../policy/agent-tool-filter.ts'
import { codexToolMetadata, readLegacyCapabilities } from '../policy/tool-capabilities.ts'
import { readDefaultAllowedTools, readDefaultDeferredTools, readDefaultHiddenTools, readScopeRegisteredTools } from '../policy/deferred-tools.ts'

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
    const definitions = readScopeRegisteredTools(tools, key).filter(tool => !defaultHidden?.has(tool.name))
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
