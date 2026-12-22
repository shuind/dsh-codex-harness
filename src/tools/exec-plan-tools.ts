/** Shared Codex plan and patch tool registration (decoupled from Host preset editor). */

import type { Context } from '@deepseek-ai/cordis'
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerPatchTool } from './patch-tool.ts'
import { CODEX_SETTINGS_ENTRY, CODEX_SETTINGS_NAMESPACE, readHostSettings } from '../contracts/settings.ts'
import type { CodexSettings } from '../contracts/settings.ts'
import { assertCapabilityEnabled, registerConditionalCodexTool } from '../policy/tool-capabilities.ts'
import type { CodexCapability } from '../contracts/tool-policy-contract.ts'

const UPDATE_PLAN_DESCRIPTION =
  'Updates the task plan.\nProvide an optional explanation and a list of plan items, each with a step and status.\nAt most one step can be in_progress at a time.'

const PLAN_STATUSES = ['pending', 'in_progress', 'completed'] as const
type PlanStatus = typeof PLAN_STATUSES[number]

interface PlanArgumentItem {
  step: string
  status: PlanStatus
}

interface UpdatePlanArgs {
  explanation?: string
  plan: PlanArgumentItem[]
}

function planTodos(args: UpdatePlanArgs): TodoItem[] {
  const seen = new Set<string>()
  let active = 0
  const todos: TodoItem[] = []
  for (const item of args.plan) {
    const content = item.step.trim()
    if (content.length === 0) throw new Error('update_plan: every step must be non-empty')
    if (seen.has(content)) throw new Error(`update_plan: duplicate step ${JSON.stringify(content)}`)
    seen.add(content)
    if (item.status === 'in_progress') active++
    todos.push({ content, status: item.status })
  }
  if (active > 1) throw new Error('update_plan: at most one step may be in_progress')
  return todos
}

/** Release every registration once, even when one release fails. */
export function composeToolDisposers(disposers: Array<() => void>): () => void {
  return () => {
    const errors: unknown[] = []
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { errors.push(error) }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Could not unregister Codex tools')
  }
}

export function buildPlanToolDefinition(
  ctx: Context,
  currentSettings: () => CodexSettings,
  metadata: { readonly capability: 'planToolEnabled'; readonly presetEnabled: boolean; readonly presetOverridesLegacy?: boolean },
  authority?: boolean,
) {
  return defineTool({
    name: 'update_plan',
    description: UPDATE_PLAN_DESCRIPTION,
    parameters: {
      explanation: { type: 'string', description: 'Optional explanation for this plan update.' },
      plan: {
        type: 'array',
        required: true,
        description: 'The list of steps',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            step: { type: 'string', required: true, description: 'Task step text.' },
            status: { type: 'string', required: true, enum: [...PLAN_STATUSES], description: 'Step status.' },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {} },
      render: () => [{ type: 'text', text: 'Plan updated' }],
    },
    execute(args: UpdatePlanArgs, exec): Promise<Record<string, never>> {
      assertCapabilityEnabled(ctx, currentSettings, 'update_plan', exec.agent, metadata, authority)
      const agent = exec.agent
      if (agent === undefined) throw new Error('update_plan requires an owning agent session')
      const events = typeof agent.session.snapshotEvents === 'function'
        ? agent.session.snapshotEvents() as ReadonlyArray<{ type: string; data?: unknown }>
        : undefined
      const planEvent = events?.findLast(event => event.type === 'plan/mode')
      if ((planEvent?.data as { active?: unknown } | undefined)?.active === true) {
        throw new Error('update_plan is a task-execution checklist tool and is not allowed in plan mode; submit your plan via exit_plan_mode')
      }
      agent.session.append('todo/write', { todos: planTodos(args) })
      return Promise.resolve({})
    },
  })
}

export function registerPlanTool(
  ctx: Context,
  currentSettings: () => CodexSettings,
  presetEnabled = true,
  authority?: boolean,
  presetOverridesLegacy = false,
): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) throw new Error('Codex plan tools require ctx.tools')
  const metadata = {
    capability: 'planToolEnabled' as const,
    presetEnabled,
    ...(presetOverridesLegacy ? { presetOverridesLegacy: true } : {}),
  }
  const definition = buildPlanToolDefinition(ctx, currentSettings, metadata, authority)
  return registerConditionalCodexTool(ctx, definition, metadata, currentSettings, authority)
}

/** Select only the plan/patch contributions; omitted plan flag means enabled, patch defaults false. */
export interface CodexPlanAndPatchOptions {
  plan?: boolean
  patch?: boolean
  /** Internal compiled-plan authority; omitted preserves the unsnapshotted compatibility path. */
  capabilityAuthority?: Partial<Record<CodexCapability, boolean>>
}

/**
 * Register selected Codex tools through the existing pipeline, without prompt hooks.
 * Compiled adapters receive authority once; the disposer supports an additional owner.
 */
export function registerCodexPlanAndPatch(ctx: Context, options: CodexPlanAndPatchOptions = {}): () => void {
  const currentSettings = (): CodexSettings => ({
    ...CODEX_SETTINGS_ENTRY,
    ...readHostSettings<CodexSettings>(ctx, CODEX_SETTINGS_NAMESPACE),
  })
  const disposers: Array<() => void> = []
  const dispose = composeToolDisposers(disposers)
  try {
    if (options.plan !== false) disposers.push(registerPlanTool(ctx, currentSettings, true, options.capabilityAuthority?.planToolEnabled))
    if (options.patch === true) disposers.push(registerPatchTool(ctx, currentSettings, true, options.capabilityAuthority?.patchToolEnabled))
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}
