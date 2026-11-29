/** Opt-in global `codex_subagent` tool backed by Codex Connect (`openai-codex`) + DSH `spawn`. */

import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { CODEX_SETTINGS_NAMESPACE } from '../contracts/settings.ts'
import type { CodexSettings } from '../contracts/settings.ts'
import {
  CODEX_SUBAGENT_DEFAULT_PRESET,
  CODEX_SUBAGENT_PRESET_INHERIT,
  CODEX_SUBAGENT_TOOL_NAME,
  OPENAI_CODEX_PROVIDER,
} from '../contracts/ui-contracts.ts'
import type { CodexSubagentModelCatalog, CodexSubagentModelOption } from '../contracts/ui-contracts.ts'

export {
  CODEX_SUBAGENT_DEFAULT_PRESET,
  CODEX_SUBAGENT_PRESET_INHERIT,
  CODEX_SUBAGENT_TOOL_NAME,
}

const SPAWN_PROVIDER = 'spawn'

function delegationDepthOf(agent: { options?: { subagentDepth?: number }; session?: { header?: { delegationDepth?: number } } }): number {
  const runtime = agent.options?.subagentDepth ?? 0
  const persisted = agent.session?.header?.delegationDepth ?? 0
  return Math.max(persisted, runtime)
}

interface AgentPresetsResolver {
  resolve?(id: string): Promise<{ readonly id: string; readonly broken?: string }>
}

interface SubscribablePreferences {
  subscribe?(listener: () => void): () => void
}

function hasOpenAICodexProvider(ctx: Context): boolean {
  const llm = ctx.get('llm')
  if (llm === undefined || typeof llm.listProviders !== 'function') return false
  try {
    return llm.listProviders().some(provider => provider.id === OPENAI_CODEX_PROVIDER)
  } catch {
    return false
  }
}

/** Query live `openai-codex` models and advertised reasoning efforts from the Host LLM registry. */
export async function readCodexSubagentModels(ctx: Context): Promise<CodexSubagentModelCatalog> {
  const llm = ctx.get('llm')
  if (llm === undefined || !hasOpenAICodexProvider(ctx) || typeof llm.listModels !== 'function') {
    return { available: false, models: [] }
  }
  try {
    const listed = await llm.listModels(OPENAI_CODEX_PROVIDER)
    const models: CodexSubagentModelOption[] = await Promise.all(listed.map(async model => {
      let efforts: string[] = []
      let defaultEffort: string | undefined
      if (typeof llm.resolveModelInfo === 'function') {
        try {
          const resolved = await llm.resolveModelInfo(OPENAI_CODEX_PROVIDER, model.id)
          efforts = (resolved.reasoning?.efforts ?? []).map(effort => effort.id)
          defaultEffort = resolved.reasoning?.defaultEffort
        } catch {}
      }
      return {
        id: model.id,
        name: model.name || model.id,
        efforts,
        ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      }
    }))
    return { available: true, models }
  } catch {
    return { available: true, models: [] }
  }
}

async function resolveChildPreset(
  ctx: Context,
  spawnProvider: SubagentProvider,
  configured: string | undefined,
): Promise<string | undefined> {
  const trimmed = configured?.trim()
  if (trimmed === CODEX_SUBAGENT_PRESET_INHERIT) return undefined
  const target = trimmed && trimmed.length > 0 ? trimmed : CODEX_SUBAGENT_DEFAULT_PRESET
  if (!spawnProvider.capabilities.agentPreset || spawnProvider.inheritsParentContext) return undefined
  const presets = ctx.get('agentPresets') as AgentPresetsResolver | undefined
  if (presets === undefined || typeof presets.resolve !== 'function') return undefined
  try {
    const resolved = await presets.resolve(target)
    return resolved.broken === undefined ? resolved.id : undefined
  } catch {
    return undefined
  }
}

function buildCodexSubagentTool(
  ctx: Context,
  currentSettings: () => CodexSettings,
): ToolDefinition {
  return defineTool({
    name: CODEX_SUBAGENT_TOOL_NAME,
    description: 'Delegate a self-contained task to an isolated subagent powered by the configured Codex subscription model (openai-codex), running in its own context without consuming this conversation\'s context or main-model API quota. Starts the subagent immediately and returns its name; when it finishes, the runtime delivers its completion notice automatically. Use `send_message` to steer it while running or continue it afterward.',
    parameters: {
      cwd: {
        type: 'string',
        description: 'Initial child working directory. Relative paths use your current directory; omitted inherits it.',
      },
      description: {
        type: 'string',
        required: true,
        description: 'A short (3-5 word) description of the delegated task, for display. Use the language of the user\'s current request.',
      },
      name: {
        type: 'string',
        description: 'Optional short name for the subagent, unique among the subagents you create: lower-case letters, digits, and hyphens, starting with a letter, at most 32 characters; lead is reserved for the root agent.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'The complete, self-contained task for the subagent. It does not share this conversation\'s context, so include everything it needs.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'activation' },
          name: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `started subagent ${value.name}`,
      }],
      presentationMeta: (_args, value) => ({
        kind: value.kind,
        name: value.name,
      }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) {
        throw new Error('codex_subagent requires a calling agent (exec.agent was undefined)')
      }
      const subagents = ctx.get('subagents')
      const spawnProvider = subagents?.getProvider(SPAWN_PROVIDER)
      if (subagents === undefined || spawnProvider === undefined) {
        throw new Error('codex_subagent requires the native `spawn` subagent provider')
      }
      const llm = ctx.get('llm')
      if (llm === undefined || !hasOpenAICodexProvider(ctx)) {
        throw new Error('codex_subagent requires Codex Connect (openai-codex) to be enabled')
      }
      const settings = currentSettings()
      let model = settings.codexSubagentModel?.trim() || ''
      if (model.length === 0) {
        const available = await llm.listModels(OPENAI_CODEX_PROVIDER)
        exec.signal.throwIfAborted()
        model = available[0]?.id ?? ''
        if (model.length === 0) {
          throw new Error('codex_subagent has no enabled openai-codex models available')
        }
      }
      const effortText = settings.codexSubagentEffort?.trim() || ''
      const reasoningEffort = effortText.length > 0 ? ReasoningEffortId(effortText) : undefined
      await llm.resolveCallConfig({
        provider: OPENAI_CODEX_PROVIDER,
        model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      }, exec.signal)
      exec.signal.throwIfAborted()
      if (subagents.getProvider(SPAWN_PROVIDER) !== spawnProvider) {
        throw new Error('subagent provider "spawn" changed while resolving codex_subagent; retry the delegation')
      }
      const agentPreset = await resolveChildPreset(ctx, spawnProvider, settings.codexSubagentPreset)
      exec.signal.throwIfAborted()
      const maxDepth = subagents.resolveMaxDepth(undefined)
      const activation = await subagents.startActivation({
        provider: SPAWN_PROVIDER,
        label: args.description,
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        ...(agentPreset === undefined ? {} : { agentPreset }),
        agentOptions: {
          provider: OPENAI_CODEX_PROVIDER,
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        },
        ...(maxDepth === undefined ? {} : { maxDepth }),
        signal: exec.signal,
        delivery: 'parent',
      })
      return { kind: 'activation' as const, name: activation.name }
    },
  })
}

/**
 * Mount a reactive global registration controller for `codex_subagent`.
 * Registers immediately when enabled + `spawn` + `openai-codex` are ready, and unregisters on disable.
 */
export function installCodexSubagent(ctx: Context, currentSettings: () => CodexSettings): void {
  if (typeof (ctx as unknown as { inject?: unknown }).inject !== 'function') return
  ctx.inject(['subagents', 'tools'], subagentCtx => {
    let mounted: { definition: ToolDefinition; dispose: () => void } | undefined
    let stopped = false

    const unmount = (): void => {
      if (mounted === undefined) return
      const current = mounted
      mounted = undefined
      try { current.dispose() } catch {}
    }

    const reconcile = (): void => {
      if (stopped) return
      const settings = currentSettings()
      const ready = settings.codexSubagentEnabled === true
        && subagentCtx.subagents.getProvider(SPAWN_PROVIDER) !== undefined
        && hasOpenAICodexProvider(subagentCtx)
      if (!ready) {
        unmount()
        return
      }
      if (mounted !== undefined) return
      try {
        const definition = buildCodexSubagentTool(subagentCtx, currentSettings)
        const dispose = subagentCtx.tools.register(definition)
        mounted = { definition, dispose }
      } catch (error) {
        subagentCtx.logger.warn(`codex: could not register global ${CODEX_SUBAGENT_TOOL_NAME} tool`)
        subagentCtx.logger.warn(error)
      }
    }

    subagentCtx.on('subagent/provider-added', provider => {
      if (provider.name === SPAWN_PROVIDER) reconcile()
    })
    subagentCtx.on('subagent/provider-removed', providerName => {
      if (providerName === SPAWN_PROVIDER) reconcile()
    })
    ;(subagentCtx as unknown as { on?: (event: string, listener: (...args: any[]) => void) => void }).on?.('llm/adapters-updated', () => {
      reconcile()
    })
    subagentCtx.on('settings/document-updated', ns => {
      if (ns === CODEX_SETTINGS_NAMESPACE) reconcile()
    })
    subagentCtx.inject(['codexPreferences'], prefCtx => {
      const preferences = prefCtx.get('codexPreferences') as SubscribablePreferences | undefined
      if (typeof preferences?.subscribe !== 'function') return
      const unsubscribe = preferences.subscribe(() => reconcile())
      prefCtx.effect(() => unsubscribe, 'codex: codex_subagent preferences listener')
      reconcile()
    })

    const systemPrompt = subagentCtx.get('systemPrompt')
    if (systemPrompt !== undefined) {
      systemPrompt.context({
        name: `tool:${CODEX_SUBAGENT_TOOL_NAME}:depth`,
        order: systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
        text: context => {
          if (context.agent === undefined || mounted === undefined) return ''
          if (subagentCtx.tools.get(CODEX_SUBAGENT_TOOL_NAME, context.scope) !== mounted.definition) return ''
          const maxDepth = subagentCtx.subagents.resolveMaxDepth(undefined)
          if (maxDepth === undefined) return ''
          const depth = delegationDepthOf(context.agent)
          if (depth < maxDepth) return ''
          return `Delegation depth for \`${CODEX_SUBAGENT_TOOL_NAME}\`: current ${depth}, maximum ${maxDepth}, remaining levels 0. Do not call \`${CODEX_SUBAGENT_TOOL_NAME}\` at this depth; carry out the work directly.`
        },
      })
    }

    subagentCtx.effect(() => () => {
      stopped = true
      unmount()
    }, 'codex: global codex_subagent lifecycle')

    reconcile()
  })
}
