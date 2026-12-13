/** Pure overlay tool-plan computation shared by Agent installation and prompt preview. */

import type { Context } from '@deepseek-ai/cordis'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { effectiveToolAction, legacyToolAction } from '../contracts/tool-policy-contract.ts'
import type { LegacyCapabilities } from '../contracts/tool-policy-contract.ts'
import { ACTIVATE_TOOLS_NAME, readScopeRegisteredTool, readScopeRegisteredTools } from './deferred-tools.ts'
import type { ResolvedRule } from './rule-resolver.ts'
import { codexToolMetadata } from './tool-capabilities.ts'

export interface ComputedOverlayToolPlan {
  readonly mask: { readonly allow?: string[]; readonly deny?: string[] }
  readonly plan: boolean
  readonly patches: readonly string[]
  readonly sources: readonly string[]
  readonly deferredDefinitions: readonly ToolDefinition[]
  readonly inactiveConditionalTargets: readonly string[]
  readonly guidance: string
}

/** Compute effective masks, Codex replacements, and deferred tools for a scope without mutating it. */
export function computeOverlayToolPlan(
  tools: NonNullable<Context['tools']>,
  scope: ScopeKey,
  upstream: ScopeKey | undefined,
  rule: ResolvedRule,
  legacyCapabilities: Readonly<LegacyCapabilities>,
  defaults: {
    readonly hidden?: ReadonlySet<string>
    readonly deferred?: ReadonlySet<string>
    readonly allowed?: ReadonlySet<string>
  } = {},
): ComputedOverlayToolPlan {
  // Explicit source choices override both legacy masks and category defaults.
  // They can widen this rule's own allowlist, never another owner's restriction.
  const allow = rule.allow === undefined ? undefined : new Set(rule.allow)
  const deny = new Set(rule.deny)
  let hasDeny = rule.deny !== undefined
  for (const choice of rule.tools ?? []) {
    if (choice.action === 'hide') {
      deny.add(choice.name)
      hasDeny = true
      allow?.delete(choice.name)
    } else {
      deny.delete(choice.name)
      allow?.add(choice.name)
    }
  }
  for (const hiddenName of defaults.hidden ?? []) {
    const visible = readScopeRegisteredTool(tools, hiddenName, scope)
    if (visible !== undefined && readScopeRegisteredTool(tools, hiddenName, upstream) === visible
      && !rule.tools?.some(choice => choice.name === hiddenName)) {
      deny.add(hiddenName)
      hasDeny = true
      allow?.delete(hiddenName)
    }
  }
  const actionFor = (name: string) => {
    const definition = readScopeRegisteredTool(tools, name, scope)
    const codexTool = definition === undefined ? undefined : codexToolMetadata(definition)
    const defaultHidden = defaults.allowed !== undefined && !defaults.allowed.has(name)
    return effectiveToolAction(rule, name, {
      legacyCapabilities,
      ...(codexTool === undefined ? {} : { codexTool }),
      ...(defaults.deferred?.has(name) ? { defaultDeferred: true } : {}),
      ...(defaultHidden ? { defaultHidden: true } : {}),
    })
  }
  if (defaults.allowed !== undefined) {
    for (const definition of readScopeRegisteredTools(tools, upstream)) {
      if (defaults.allowed.has(definition.name)) continue
      const visible = readScopeRegisteredTool(tools, definition.name, scope)
      if (visible === undefined || readScopeRegisteredTool(tools, definition.name, upstream) !== visible) continue
      if (actionFor(definition.name) === 'hide') {
        deny.add(definition.name)
        hasDeny = true
        allow?.delete(definition.name)
      }
    }
  }
  // Preserve an old replacement whose shared Codex capability was off: its
  // source stays hidden, but no unavailable adapter is installed. Explicit
  // per-source replacements bypass that compatibility baseline as one plan.
  for (const name of ['todo_write', 'edit', 'write']) {
    const oldAction = legacyToolAction(rule, name)
    if (readScopeRegisteredTool(tools, name, scope) !== undefined
      && (oldAction === 'codex-plan' || oldAction === 'codex-patch')
      && actionFor(name) === 'hide') {
      deny.add(name)
      hasDeny = true
      allow?.delete(name)
    }
  }
  const mask = {
    ...(allow === undefined ? {} : { allow: [...allow] }),
    ...(!hasDeny ? {} : { deny: [...deny] }),
  }
  const permitted = (tool: string): boolean => (allow === undefined || allow.has(tool)) && !deny.has(tool)
  const inactiveConditionalTargets: string[] = []
  for (const name of ['todo_write', 'edit', 'write']) {
    const action = actionFor(name)
    if ((action === 'codex-plan' || action === 'codex-patch') && permitted(name)) {
      const inherited = readScopeRegisteredTool(tools, name, upstream)
      const visible = readScopeRegisteredTool(tools, name, scope)
      if (inherited !== undefined && visible === undefined && codexToolMetadata(inherited) === undefined) {
        inactiveConditionalTargets.push(name)
      }
    }
  }
  const plan = actionFor('todo_write') === 'codex-plan'
    && permitted('todo_write') && readScopeRegisteredTool(tools, 'todo_write', scope) !== undefined
  const patches = ['edit', 'write'].filter(tool => actionFor(tool) === 'codex-patch'
    && permitted(tool) && readScopeRegisteredTool(tools, tool, scope) !== undefined)
  const sources = [...(plan ? ['todo_write'] : []), ...patches]
  const deferredDefinitions: ToolDefinition[] = readScopeRegisteredTools(tools, upstream).filter(definition =>
    definition.name !== ACTIVATE_TOOLS_NAME
    && actionFor(definition.name) === 'defer'
    && permitted(definition.name)
    && !sources.includes(definition.name)
    && readScopeRegisteredTool(tools, definition.name, scope) !== undefined)
  const guidance = [
    ...(plan ? ['For this Agent, todo_write is replaced by update_plan. Follow its current schema; at most one plan item may be in_progress.'] : []),
    ...(patches.length === 0 ? [] : [`For this Agent, ${patches.join('/')} is replaced by apply_patch. Edit or create files with Codex Begin/End Patch hunks instead of calling ${patches.join('/')}.`]),
  ].join('\n')
  return { mask, plan, patches, sources, deferredDefinitions, inactiveConditionalTargets, guidance }
}
