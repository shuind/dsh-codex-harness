/** Schema, choice validation, and rule detaching for `codex-tool-policy`. */

import z from '@deepseek-ai/schemastery'
import { PRESET_PROMPT_NAMES } from '../contracts/ui-contracts.ts'
import type { PresetPromptOverride } from '../contracts/ui-contracts.ts'
import type { ToolActionRule, ToolAdditionRule, ToolPolicyRule } from '../contracts/tool-policy-contract.ts'
import { NON_BORROWABLE_TOOLS } from '../contracts/tool-policy-contract.ts'
import { ACTIVATE_TOOLS_NAME } from './deferred-tools.ts'

export interface Config {
  /** Empty by default: no preset or existing Agent is changed implicitly. */
  rules?: readonly ToolPolicyRule[]
  /** Cross-preset tool library additions: each tool lists target presets that also receive it. */
  additions?: readonly ToolAdditionRule[]
}

// Root volatility keeps saving future-Agent rules from unloading live overlays.
export const Config: z<Config, Config, 'volatile'> = z.object({
  rules: z.array(z.object({
    preset: z.string().required().description('Exact preset id; only Agents created after this plugin loads are affected.'),
    // Bare Schemastery arrays default to []; a union preserves omitted masks.
    allow: z.union([z.array(z.string())]).description('Inherited source names to keep. Omit for no allowlist; [] removes all inherited tools, including file tools.'),
    deny: z.union([z.array(z.string())]).description('Inherited source names to remove; unknown and Agent-local names are rejected.'),
    replacePlan: z.boolean().default(true).description('Legacy default: replace permitted builtin todo_write with update_plan; explicit source choices override it.'),
    replacePatch: z.boolean().default(false).description('Legacy default: replace permitted builtin edit/write with apply_patch; explicit source choices override it.'),
    tools: z.union([z.array(z.object({
      name: z.string().required().description('Exact inherited source tool name.'),
      action: z.union([z.const('keep'), z.const('hide'), z.const('defer'), z.const('codex-plan'), z.const('codex-patch')]).required()
        .description('Per-tool override: keep/hide/defer any inherited tool; codex-plan only for todo_write, and codex-patch only for edit/write.'),
    }))]).description('Individual source choices, overriding allow/deny and legacy replacement defaults. Omission preserves legacy behavior.'),
    promptOverrides: z.union([z.array(z.object({
      name: z.union(PRESET_PROMPT_NAMES.map(name => z.const(name))).required(),
      text: z.string().max(1_000_000).required(),
    }))]).description('Exact current-preset prompt replacements. Order, interpolation and complete semantics remain Host-owned.'),
    disabledPromptSections: z.union([z.array(z.string())]).description('Prompt section names muted during system-prompt assembly for future Agents of this preset.'),
  })).default([]),
  additions: z.union([z.array(z.object({
    name: z.string().required().description('Exact source tool name to borrow from another preset.'),
    fromPreset: z.string().required().description('Source preset id that provides this tool.'),
    presets: z.array(z.string()).default([]).description('Target preset ids that also receive this tool.'),
  }))]).description('Cross-preset tool library additions: each tool lists extra presets that should receive it.'),
}).volatile() as unknown as z<Config, Config, 'volatile'>

/** Loader activations receive a volatile reference; direct callers may pass plain rules. */
export type ToolPolicyConfigSource = Config | ReturnType<typeof Config>

export interface ResolvedRule extends ToolPolicyRule {
  readonly replacePlan: boolean
  readonly replacePatch: boolean
}

/** Reject ambiguous/unsupported overrides before any Agent registrations change. */
function resolveToolChoices(input: readonly ToolActionRule[] | undefined): readonly ToolActionRule[] | undefined {
  if (input === undefined) return undefined
  if (!Array.isArray(input)) throw new TypeError('codex-tool-policy: tools must be an array of source choices')
  const seen = new Set<string>()
  const choices: ToolActionRule[] = []
  for (const choice of input) {
    if (choice === null || typeof choice !== 'object'
      || typeof choice.name !== 'string' || choice.name.trim().length === 0) {
      throw new TypeError('codex-tool-policy: every tool choice requires a non-empty source name')
    }
    if (seen.has(choice.name)) {
      throw new Error(`codex-tool-policy: duplicate tool choice ${JSON.stringify(choice.name)}`)
    }
    seen.add(choice.name)
    if (!['keep', 'hide', 'defer', 'codex-plan', 'codex-patch'].includes(choice.action)) {
      throw new TypeError(`codex-tool-policy: invalid action for source tool ${JSON.stringify(choice.name)}`)
    }
    if (choice.action === 'defer' && choice.name === ACTIVATE_TOOLS_NAME) {
      throw new Error(`codex-tool-policy: cannot defer reserved tool ${JSON.stringify(ACTIVATE_TOOLS_NAME)}`)
    }
    if (choice.action === 'codex-plan' && choice.name !== 'todo_write'
      || choice.action === 'codex-patch' && choice.name !== 'edit' && choice.name !== 'write') {
      throw new Error(`codex-tool-policy: unsupported replacement ${JSON.stringify(choice.action)} for source tool ${JSON.stringify(choice.name)}`)
    }
    choices.push({ name: choice.name, action: choice.action })
  }
  return choices
}

function resolvePromptChoices(input: readonly PresetPromptOverride[] | undefined): readonly PresetPromptOverride[] | undefined {
  if (input === undefined) return undefined
  if (!Array.isArray(input) || input.length > PRESET_PROMPT_NAMES.length) throw new Error('invalid-preset-prompt-overrides')
  const seen = new Set<string>()
  return input.map(value => {
    if (value === null || typeof value !== 'object' || !PRESET_PROMPT_NAMES.includes(value.name)
      || typeof value.text !== 'string' || value.text.length > 1_000_000
      || Object.keys(value).some(key => key !== 'name' && key !== 'text') || seen.has(value.name)) {
      throw new Error('invalid-preset-prompt-override')
    }
    seen.add(value.name)
    return { name: value.name, text: value.text }
  })
}

function resolveDisabledPromptSections(input: readonly string[] | undefined): readonly string[] | undefined {
  if (input === undefined) return undefined
  if (!Array.isArray(input) || input.length > 200) throw new Error('invalid-disabled-prompt-sections')
  const seen = new Set<string>()
  const names: string[] = []
  for (const raw of input) {
    if (typeof raw !== 'string' || raw.trim().length === 0 || raw.trim() !== raw || raw.length > 256 || seen.has(raw)) {
      throw new Error('invalid-disabled-prompt-section')
    }
    seen.add(raw)
    names.push(raw)
  }
  return names.length === 0 ? undefined : names
}

/** Validate direct callers too, and detach configuration from later form mutations. */
export function resolveRules(config: Config): ReadonlyMap<string, ResolvedRule> {
  const input = config.rules ?? []
  if (!Array.isArray(input)) throw new TypeError('codex-tool-policy: rules must be an array')
  const rules = new Map<string, ResolvedRule>()
  for (const rule of input) {
    if (rule === null || typeof rule !== 'object'
      || typeof rule.preset !== 'string' || rule.preset.trim().length === 0) {
      throw new TypeError('codex-tool-policy: every rule requires a non-empty preset id')
    }
    if (rules.has(rule.preset)) throw new Error(`codex-tool-policy: duplicate preset rule ${JSON.stringify(rule.preset)}`)
    for (const key of ['allow', 'deny'] as const) {
      const names = rule[key]
      if (names !== undefined && (!Array.isArray(names)
        || names.some(tool => typeof tool !== 'string' || tool.trim().length === 0))) {
        throw new TypeError(`codex-tool-policy: ${key} must be an array of non-empty tool names`)
      }
    }
    for (const key of ['replacePlan', 'replacePatch'] as const) {
      if (rule[key] !== undefined && typeof rule[key] !== 'boolean') {
        throw new TypeError(`codex-tool-policy: ${key} must be a boolean`)
      }
    }
    const choices = resolveToolChoices(rule.tools)
    const prompts = resolvePromptChoices(rule.promptOverrides)
    const disabledPrompts = resolveDisabledPromptSections(rule.disabledPromptSections)
    rules.set(rule.preset, {
      preset: rule.preset,
      ...(rule.allow === undefined ? {} : { allow: [...rule.allow] }),
      ...(rule.deny === undefined ? {} : { deny: [...rule.deny] }),
      replacePlan: rule.replacePlan !== false,
      replacePatch: rule.replacePatch === true,
      ...(choices === undefined ? {} : { tools: choices }),
      ...(prompts === undefined ? {} : { promptOverrides: prompts }),
      ...(disabledPrompts === undefined ? {} : { disabledPromptSections: disabledPrompts }),
    })
  }
  return rules
}

/** Validate and detach cross-preset tool library additions. */
export function resolveAdditions(config: Config): readonly ToolAdditionRule[] {
  const input = config.additions ?? []
  if (!Array.isArray(input)) throw new TypeError('codex-tool-policy: additions must be an array')
  const seenKeys = new Set<string>()
  const claimedTarget = new Map<string, string>()
  const resolved: ToolAdditionRule[] = []
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('codex-tool-policy: every addition must be an object')
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    const fromPreset = typeof entry.fromPreset === 'string' ? entry.fromPreset.trim() : ''
    if (!name) throw new TypeError('codex-tool-policy: every addition requires a non-empty tool name')
    if (NON_BORROWABLE_TOOLS.has(name)) {
      throw new Error(`codex-tool-policy: tool ${JSON.stringify(name)} cannot be borrowed across presets`)
    }
    if (!fromPreset) throw new TypeError(`codex-tool-policy: addition ${JSON.stringify(name)} requires a non-empty fromPreset`)
    const key = `${name}\0${fromPreset}`
    if (seenKeys.has(key)) {
      throw new Error(`codex-tool-policy: duplicate addition ${JSON.stringify(name)} from ${JSON.stringify(fromPreset)}`)
    }
    seenKeys.add(key)
    if (!Array.isArray(entry.presets)) {
      throw new TypeError(`codex-tool-policy: addition ${JSON.stringify(name)} presets must be an array`)
    }
    const presets: string[] = []
    const seenTargets = new Set<string>()
    for (const rawTarget of entry.presets) {
      if (typeof rawTarget !== 'string' || rawTarget.trim().length === 0) {
        throw new TypeError(`codex-tool-policy: addition ${JSON.stringify(name)} contains an empty target preset id`)
      }
      const target = rawTarget.trim()
      if (target === fromPreset) {
        throw new Error(`codex-tool-policy: addition ${JSON.stringify(name)} cannot target its own source preset ${JSON.stringify(fromPreset)}`)
      }
      if (seenTargets.has(target)) continue
      seenTargets.add(target)
      const targetKey = `${target}\0${name}`
      const priorSource = claimedTarget.get(targetKey)
      if (priorSource !== undefined) {
        throw new Error(`codex-tool-policy: preset ${JSON.stringify(target)} cannot borrow ${JSON.stringify(name)} from both ${JSON.stringify(priorSource)} and ${JSON.stringify(fromPreset)}`)
      }
      claimedTarget.set(targetKey, fromPreset)
      presets.push(target)
    }
    if (presets.length > 0) {
      resolved.push({ name, fromPreset, presets })
    }
  }
  return resolved
}

/** Return the ordered cross-preset additions targeting one preset. */
export function additionsForPreset(
  additions: readonly ToolAdditionRule[],
  preset: string,
): readonly { readonly name: string; readonly fromPreset: string }[] {
  const out: Array<{ readonly name: string; readonly fromPreset: string }> = []
  for (const entry of additions) {
    if (entry.presets.includes(preset)) out.push({ name: entry.name, fromPreset: entry.fromPreset })
  }
  return out
}
