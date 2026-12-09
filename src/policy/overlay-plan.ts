/** Pure overlay tool-plan computation shared by Agent installation and prompt preview. */

import type { Context } from '@deepseek-ai/cordis'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { effectiveToolAction, legacyToolAction } from '../contracts/tool-policy-contract.ts'
import type { LegacyCapabilities } from '../contracts/tool-policy-contract.ts'
import { ACTIVATE_TOOLS_NAME } from './deferred-tools.ts'
import type { ResolvedRule } from './rule-resolver.ts'
import { codexToolMetadata } from './tool-capabilities.ts'

export interface ComputedOverlayToolPlan {
  readonly mask: { readonly allow?: string[]; readonly deny?: string[] }
  readonly shells: readonly string[]
  readonly plan: boolean
  readonly patches: readonly string[]
  readonly sources: readonly string[]
  readonly deferredDefinitions: readonly ToolDefinition[]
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
    const visible = tools.get(hiddenName, scope)
    if (visible !== undefined && tools.get(hiddenName, upstream) === visible
      && !rule.tools?.some(choice => choice.name === hiddenName)) {
      deny.add(hiddenName)
      hasDeny = true
      allow?.delete(hiddenName)
    }
  }
  const actionFor = (name: string) => {
    const definition = tools.get(name, scope)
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
    for (const definition of tools.definitions(upstream)) {
      if (defaults.allowed.has(definition.name)) continue
      const visible = tools.get(definition.name, scope)
      if (visible === undefined || tools.get(definition.name, upstream) !== visible) continue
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
  for (const name of ['bash', 'pwsh', 'todo_write', 'edit', 'write']) {
    const oldAction = legacyToolAction(rule, name)
    if (tools.get(name, scope) !== undefined
      && (oldAction === 'codex-exec' || oldAction === 'codex-plan' || oldAction === 'codex-patch')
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
  const shells = ['bash', 'pwsh'].filter(tool => actionFor(tool) === 'codex-exec'
    && permitted(tool) && tools.get(tool, scope) !== undefined)
  const plan = actionFor('todo_write') === 'codex-plan'
    && permitted('todo_write') && tools.get('todo_write', scope) !== undefined
  const patches = ['edit', 'write'].filter(tool => actionFor(tool) === 'codex-patch'
    && permitted(tool) && tools.get(tool, scope) !== undefined)
  const sources = [...shells, ...(plan ? ['todo_write'] : []), ...patches]
  const deferredDefinitions: ToolDefinition[] = tools.definitions(upstream).filter(definition =>
    definition.name !== ACTIVATE_TOOLS_NAME
    && actionFor(definition.name) === 'defer'
    && permitted(definition.name)
    && !sources.includes(definition.name)
    && tools.get(definition.name, scope) !== undefined)
  const guidance = [
    ...(shells.length === 0 ? [] : [`For this Agent, ${shells.join('/')} is replaced by exec_command and write_stdin. Follow their current schemas; command status uses exit_code (rendered as Process exited with code N), not the old shell status markers.`]),
    ...(plan ? ['For this Agent, todo_write is replaced by update_plan. Follow its current schema; at most one plan item may be in_progress.'] : []),
    ...(patches.length === 0 ? [] : [`For this Agent, ${patches.join('/')} is replaced by apply_patch. Edit or create files with Codex Begin/End Patch hunks instead of calling ${patches.join('/')}.`]),
  ].join('\n')
  return { mask, shells, plan, patches, sources, deferredDefinitions, guidance }
}
