/** Pure overlay tool-plan computation shared by Agent installation and prompt preview. */

import type { Context } from '@deepseek-ai/cordis'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { effectiveToolAction, legacyToolAction } from '../contracts/tool-policy-contract.ts'
import type { LegacyCapabilities } from '../contracts/tool-policy-contract.ts'
import { CUA_TOOL_NAMES } from './agent-tool-filter.ts'
import { ACTIVATE_TOOLS_NAME, readScopeRegisteredTool, readScopeRegisteredTools } from './deferred-tools.ts'
import type { DeferredToolDescriptor } from './deferred-tools.ts'
import type { ResolvedRule } from './rule-resolver.ts'
import { codexToolMetadata } from './tool-capabilities.ts'

export interface BorrowedToolEntry {
  readonly name: string
  readonly fromPreset: string
  readonly definition: ToolDefinition
  readonly codexBuiltin?: 'plan' | 'patch'
}

export interface ComputedOverlayToolPlan {
  readonly mask: { readonly allow?: string[]; readonly deny?: string[] }
  readonly plan: boolean
  readonly patches: readonly string[]
  readonly sources: readonly string[]
  readonly deferredDefinitions: readonly ToolDefinition[]
  readonly borrowedKept: readonly BorrowedToolEntry[]
  readonly borrowedDeferred: readonly BorrowedToolEntry[]
  readonly agentOwnHidden: readonly string[]
  readonly agentOwnDeferred: readonly DeferredToolDescriptor[]
  readonly agentOwnAllowedOnly?: ReadonlySet<string>
  readonly agentOwnExplicitlyAdmitted: readonly string[]
  readonly suppressCuaPrompt: boolean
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
    readonly agentOwnDynamicTools?: readonly DeferredToolDescriptor[]
    readonly ignoredDynamicTools?: ReadonlySet<string>
    readonly borrowedTools?: readonly BorrowedToolEntry[]
  } = {},
): ComputedOverlayToolPlan {
  const dynamicAgentOwn = defaults.agentOwnDynamicTools ?? []
  const dynamicAgentOwnNames = new Set(dynamicAgentOwn.map(item => item.name))
  const borrowedTools = defaults.borrowedTools ?? []
  const borrowedNames = new Set(borrowedTools.map(item => item.name))
  const nonInheritedDynamic = new Set<string>([
    ...dynamicAgentOwnNames,
    ...borrowedNames,
    ...(defaults.ignoredDynamicTools ?? []),
  ])
  // Explicit source choices override both legacy masks and category defaults.
  // They can widen this rule's own allowlist, never another owner's restriction.
  const allow = rule.allow === undefined
    ? undefined
    : new Set(rule.allow.filter(name => !nonInheritedDynamic.has(name)))
  const deny = new Set((rule.deny ?? []).filter(name => !nonInheritedDynamic.has(name)))
  let hasDeny = rule.deny !== undefined && deny.size > 0
  for (const choice of rule.tools ?? []) {
    if (nonInheritedDynamic.has(choice.name)) continue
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
    && !dynamicAgentOwnNames.has(definition.name)
    && actionFor(definition.name) === 'defer'
    && permitted(definition.name)
    && !sources.includes(definition.name)
    && readScopeRegisteredTool(tools, definition.name, scope) !== undefined)

  const agentOwnHidden: string[] = []
  const agentOwnDeferred: DeferredToolDescriptor[] = []
  const agentOwnKept = new Set<string>()
  for (const descriptor of dynamicAgentOwn) {
    const defaultHidden = (defaults.allowed !== undefined && !defaults.allowed.has(descriptor.name))
      || defaults.hidden?.has(descriptor.name) === true
    const action = effectiveToolAction(rule, descriptor.name, {
      legacyCapabilities,
      ...(defaults.deferred?.has(descriptor.name) ? { defaultDeferred: true } : {}),
      ...(defaultHidden ? { defaultHidden: true } : {}),
    })
    if (action === 'hide') {
      agentOwnHidden.push(descriptor.name)
    } else if (action === 'defer') {
      agentOwnDeferred.push(descriptor)
    } else {
      agentOwnKept.add(descriptor.name)
    }
  }

  const borrowedKept: BorrowedToolEntry[] = []
  const borrowedDeferred: BorrowedToolEntry[] = []
  for (const entry of borrowedTools) {
    // Borrowed tools default to 'keep' (user explicitly opted them into this preset via Tool Library);
    // explicit per-preset rule.tools choices can still switch them to 'defer' or 'hide'.
    const explicit = rule.tools?.find(choice => choice.name === entry.name)?.action
    const action = explicit ?? 'keep'
    if (action === 'hide') continue
    if (action === 'defer') borrowedDeferred.push(entry)
    else borrowedKept.push(entry)
  }

  const agentOwnDeferredNames = new Set(agentOwnDeferred.map(item => item.name))
  const agentOwnHiddenNames = new Set(agentOwnHidden)
  const explicitlyAdmitted = new Set<string>()
  if (defaults.allowed !== undefined) {
    for (const name of agentOwnKept) explicitlyAdmitted.add(name)
    for (const entry of borrowedKept) explicitlyAdmitted.add(entry.name)
    for (const name of rule.allow ?? []) {
      if (!agentOwnHiddenNames.has(name) && !agentOwnDeferredNames.has(name)) explicitlyAdmitted.add(name)
    }
    for (const choice of rule.tools ?? []) {
      if (choice.action !== 'hide' && !agentOwnDeferredNames.has(choice.name) && !borrowedNames.has(choice.name)) {
        explicitlyAdmitted.add(choice.name)
      }
    }
    if (plan) explicitlyAdmitted.add('update_plan')
    if (patches.length > 0) explicitlyAdmitted.add('apply_patch')
    if (deferredDefinitions.length > 0 || agentOwnDeferred.length > 0 || borrowedDeferred.length > 0) {
      explicitlyAdmitted.add(ACTIVATE_TOOLS_NAME)
    }
  }

  const anyCuaActiveOrDeferred = [...CUA_TOOL_NAMES].some(name =>
    agentOwnKept.has(name)
    || agentOwnDeferredNames.has(name)
    || (readScopeRegisteredTool(tools, name, upstream) !== undefined && permitted(name)),
  )
  const anyCuaExplicitlyHidden = [...CUA_TOOL_NAMES].some(name =>
    agentOwnHiddenNames.has(name)
    || (readScopeRegisteredTool(tools, name, upstream) !== undefined && !permitted(name)),
  )
  const suppressCuaPrompt = anyCuaExplicitlyHidden
    || (defaults.allowed !== undefined && !anyCuaActiveOrDeferred)

  const guidance = [
    ...(plan ? ['For this Agent, todo_write is replaced by update_plan. Follow its current schema; at most one plan item may be in_progress.'] : []),
    ...(patches.length === 0 ? [] : [`For this Agent, ${patches.join('/')} is replaced by apply_patch. Edit or create files with Codex Begin/End Patch hunks instead of calling ${patches.join('/')}.`]),
  ].join('\n')
  return {
    mask,
    plan,
    patches,
    sources,
    deferredDefinitions,
    borrowedKept,
    borrowedDeferred,
    agentOwnHidden,
    agentOwnDeferred,
    ...(defaults.allowed === undefined ? {} : { agentOwnAllowedOnly: defaults.allowed }),
    agentOwnExplicitlyAdmitted: [...explicitlyAdmitted],
    suppressCuaPrompt,
    inactiveConditionalTargets,
    guidance,
  }
}
