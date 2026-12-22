/** Codex-compatible prompt overlay and core tools for a dsh agent preset. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import {
  DEFAULT_CODEX_PERSONA,
  DEFAULT_CODEX_SYSTEM_PROMPT,
  DEFAULT_DSH_CORE_SOURCE_PROMPT,
  DEFAULT_DSH_CORE_WEB_PROMPT,
  resolveCodexSystemPrompt,
} from '../contracts/prompt.ts'
import {
  CODEX_SETTINGS_ENTRY,
  CODEX_SETTINGS_NAMESPACE,
  isGptModel,
  readHostSettings,
} from '../contracts/settings.ts'
import type { CodexSettings } from '../contracts/settings.ts'
import {
  CODEX_CONTEXT_MAX,
  isOfficialOpenAiApiRoute,
  OPENAI_CODEX_MODEL_LIMITS,
  resolveConfiguredContextWindow,
} from '../contracts/ui-contracts.ts'
import type { LlmProvidersMap } from '../contracts/ui-contracts.ts'
import {
  FilteredNativeToolRegistry,
  installCuaPromptSuppression,
  markFilterAwareRootScope,
  registerAgentOwnToolFilter,
} from '../policy/agent-tool-filter.ts'
import { hasPresetPromptOverride } from '../policy/tool-capabilities.ts'
import { readScopeRegisteredTool, readScopeRegisteredTools, registerPresetDefaultAllowedTools } from '../policy/deferred-tools.ts'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import { registerCodexActivityProjection } from '../presets/activity.ts'
import { proModeStoreFor } from '../presets/pro-mode-store.ts'
import {
  applyCodexPresentationSettings,
  applyCodexRequestSettings,
  buildCodexSystemPrompt,
  enrichCodexModel,
  installCodexContextProjection,
  installPresetEditor,
  normalizeCodexPromptAssembly,
  syncCodexContextWindow,
  watchConfiguredGptModels,
  withPresetPrompt,
} from '../presets/runtime-enhancements.ts'
import type { CodexModelProfile, CodexRequestConfig } from '../presets/runtime-enhancements.ts'
import { installSmallWindowCompaction } from '../presets/small-window-compaction.ts'
import { collectTrustedCompactionMarkers } from '../responses/compact-checkpoint.ts'
import { installHostedWebSearch, hostedWebSearchStream } from '../responses/fetch-transport.ts'
import { hasDirectResponsesCompactRoute, remoteCompactStream } from '../responses/remote-compact.ts'
import { repairLegacyPiAiContextOverflow } from '../responses/sse-diagnostics.ts'
import {
  registerCodexPlanAndPatch,
  registerPlanTool,
} from '../tools/exec-plan-tools.ts'
import type { CodexPlanAndPatchOptions } from '../tools/exec-plan-tools.ts'
import { registerPatchTool } from '../tools/patch-tool.ts'
import { registerFreehandShellTool } from '../tools/freehand-shell.ts'
import { installCodexSubagent } from '../tools/codex-subagent.ts'
import { installGlobalCompactCommand } from './compact-command.ts'
import { codexCompactionMode, withExplicitLocalCompactionInstruction } from './compaction.ts'

export {
  DEFAULT_CODEX_PERSONA,
  DEFAULT_CODEX_SYSTEM_PROMPT,
  DEFAULT_DSH_CORE_SOURCE_PROMPT,
  DEFAULT_DSH_CORE_WEB_PROMPT,
}
export { CODEX_SETTINGS_NAMESPACE, CODEX_SETTINGS_SCHEMA } from '../contracts/settings.ts'
export type { CodexSettings }
export { registerCodexPlanAndPatch }
export type { CodexPlanAndPatchOptions }
export {
  enrichCodexModel,
  syncCodexContextWindow,
  applyCodexRequestSettings,
  normalizeCodexPromptAssembly,
  applyCodexPresentationSettings,
  buildCodexSystemPrompt,
  withPresetPrompt,
}
export type { CodexRequestConfig, CodexModelProfile }

export const name = 'codex'
export const inject = ['tools', 'systemPrompt', 'shell', 'fs', 'llm', 'credentials', 'settings']

/** Configuration for the Codex harness plugin. */
export interface Config {
  /** Install request/transport/activity enhancements for every agent scope. */
  globalEnhancements?: boolean
  /** Install the Codex operating prompt and core tools (`apply_patch`, `update_plan`) in this scope. */
  codexCore?: boolean
  /** Isolate this preset to a single shell tool (`bash` / `pwsh`) by default. */
  freehandCore?: boolean
  /** Send GPT Responses requests with the native hosted web_search tool first. */
  hostedWebSearch?: boolean
  /** Use the provider's /responses/compact endpoint before local compaction. */
  remoteCompact?: boolean
  /** Complete plugin-owned Codex operating prompt. */
  systemPrompt?: string
  /** Explicit per-preset operating prompt; overrides the shared prompt only. */
  presetPrompt?: string
  /** Per-preset Codex capability overrides. Omitted values follow shared settings. */
  promptEnabled?: boolean
  patchToolEnabled?: boolean
  planToolEnabled?: boolean
  hostedWebSearchEnabled?: boolean
  remoteCompactionEnabled?: boolean
  /** Deployment Persona template. */
  persona?: string
  /** DSH Core source-checkout guidance template. */
  harnessSourcePrompt?: string
  /** DSH Core Web GUI guidance template. */
  webSurfacePrompt?: string
}

/** Runtime configuration schema for the Codex harness plugin. */
export const Config: z<Config> = z.object({
  globalEnhancements: z.boolean().default(true),
  codexCore: z.boolean().default(true),
  freehandCore: z.boolean().default(false),
  hostedWebSearch: z.boolean().default(true),
  remoteCompact: z.boolean().default(true),
  systemPrompt: z.string().default(DEFAULT_CODEX_SYSTEM_PROMPT),
  presetPrompt: z.string(),
  promptEnabled: z.boolean(),
  patchToolEnabled: z.boolean(),
  planToolEnabled: z.boolean(),
  hostedWebSearchEnabled: z.boolean(),
  remoteCompactionEnabled: z.boolean(),
  persona: z.string().default(DEFAULT_CODEX_PERSONA),
  harnessSourcePrompt: z.string().default(DEFAULT_DSH_CORE_SOURCE_PROMPT),
  webSurfacePrompt: z.string().default(DEFAULT_DSH_CORE_WEB_PROMPT),
})

/** Mount the Codex prompt/tool layer inside one fixed agent preset. */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = {
    globalEnhancements: config.globalEnhancements ?? true,
    codexCore: config.codexCore ?? true,
    freehandCore: config.freehandCore ?? false,
    hostedWebSearch: config.hostedWebSearch ?? true,
    remoteCompact: config.remoteCompact ?? true,
    systemPrompt: config.systemPrompt ?? DEFAULT_CODEX_SYSTEM_PROMPT,
    persona: config.persona ?? DEFAULT_CODEX_PERSONA,
    harnessSourcePrompt: config.harnessSourcePrompt ?? DEFAULT_DSH_CORE_SOURCE_PROMPT,
    webSurfacePrompt: config.webSurfacePrompt ?? DEFAULT_DSH_CORE_WEB_PROMPT,
  }
  if (resolved.codexCore
    && ctx.fs.sandboxMode !== undefined
    && ctx.get('sandboxPolicy') === undefined) {
    throw new Error('codex: a sandboxing filesystem requires ctx.sandboxPolicy')
  }
  const baseSettings: CodexSettings = {
    ...CODEX_SETTINGS_ENTRY,
    systemPrompt: resolved.systemPrompt,
    persona: resolved.persona,
    harnessSourcePrompt: resolved.harnessSourcePrompt,
    webSurfacePrompt: resolved.webSurfacePrompt,
  }
  const sharedSettings = {
    current: (): CodexSettings => ({
      ...baseSettings,
      ...readHostSettings<CodexSettings>(ctx, CODEX_SETTINGS_NAMESPACE),
    }),
  }
  const codexSettings = { current: () => {
    const shared = withPresetPrompt(sharedSettings.current(), config.presetPrompt)
    return {
      ...shared,
      ...(config.promptEnabled === undefined ? {} : { promptEnabled: config.promptEnabled }),
      ...(config.patchToolEnabled === undefined ? {} : { patchToolEnabled: config.patchToolEnabled }),
      ...(config.planToolEnabled === undefined ? {} : { planToolEnabled: config.planToolEnabled }),
      ...(config.hostedWebSearchEnabled === undefined ? {} : { hostedWebSearchEnabled: config.hostedWebSearchEnabled }),
      ...(config.remoteCompactionEnabled === undefined ? {} : { remoteCompactionEnabled: config.remoteCompactionEnabled }),
    }
  } }

  if (resolved.globalEnhancements) {
    // Native presets reject host services in their isolated composition.
    installPresetEditor(ctx)
    installGlobalCompactCommand(ctx)
    installCodexSubagent(ctx, codexSettings.current)
    // The generic pi-ai plugin remains the owner of provider routes. This
    // layer adds only request metadata and remote-first transport behavior.
    watchConfiguredGptModels(ctx)
    registerCodexActivityProjection(ctx)
    installCodexContextProjection(ctx, codexSettings.current)
    const lastRequestByAgent = new WeakMap<object, unknown>()
    installSmallWindowCompaction(ctx, codexSettings.current, lastRequestByAgent)
    ctx.on('agent/request', async (payload, next) => {
      const request = await next()
      const updated = applyCodexRequestSettings(request, codexSettings.current())
      const agent = (payload as { agent?: unknown } | undefined)?.agent
      if (agent !== null && typeof agent === 'object') lastRequestByAgent.set(agent, updated)
      return updated
    })
    const proModeStore = proModeStoreFor(ctx)
    if (typeof (ctx as unknown as { effect?: unknown }).effect === 'function') {
      const disposeHostedWebSearch = installHostedWebSearch()
      ctx.effect(() => () => {
        disposeHostedWebSearch()
        proModeStore.clear()
      }, 'codex: Responses transport wrapper')
    }
    ctx.on('llm/stream', ((options: any, next: any) => {
      if (!isGptModel(options.model) || (options.purpose !== undefined && options.purpose !== 'compaction')) return next()
      const settings = codexSettings.current()
      const isCodexConnect = options.provider === 'openai-codex'
      const sessionId = typeof options.sessionId === 'string'
        ? options.sessionId
        : options.sessionId !== undefined && options.sessionId !== null
          ? String(options.sessionId)
          : undefined
      const proModeEnabled = options.purpose === undefined
        && !isCodexConnect
        && proModeStore.get(sessionId)
        && isOfficialOpenAiApiRoute(options.provider, options.model,
          readHostSettings<{ providers?: LlmProvidersMap }>(ctx, 'llm-pi-ai')?.providers)
      const contextWindow = options.contextWindow
        ?? (isCodexConnect ? undefined : resolveConfiguredContextWindow(settings, options.provider, options.model))
      const modelMax = typeof options.model === 'string'
        ? OPENAI_CODEX_MODEL_LIMITS[options.model]?.maxTokens
        : undefined
      const repairCeiling = isCodexConnect
        ? (modelMax ?? CODEX_CONTEXT_MAX)
        : options.purpose === 'compaction'
          ? Math.max(contextWindow ?? 0, modelMax ?? CODEX_CONTEXT_MAX)
          : contextWindow
      const serviceTier: string | undefined = options.serviceTier ?? (!isCodexConnect && settings.fast ? 'priority' : undefined)
      const trustedCheckpoints = Array.isArray(options.messages) ? collectTrustedCompactionMarkers(options.messages) : undefined
      const legacySafeNext = () => repairLegacyPiAiContextOverflow(
        next(),
        options.model,
        repairCeiling,
      )
      if (options.purpose === 'compaction') {
        const compactionMode = codexCompactionMode()
        if (compactionMode === 'local') {
          const localOptions = withExplicitLocalCompactionInstruction(options)
          if (localOptions !== options) {
            if (!Object.isFrozen(options)) {
              options.messages = localOptions.messages
            } else {
              return repairLegacyPiAiContextOverflow(
                ctx.llm.stream(localOptions),
                options.model,
                repairCeiling,
              )
            }
          }
          return legacySafeNext()
        }
        const useRemoteCompaction = compactionMode === 'remote'
          || (compactionMode !== 'local' && resolved.remoteCompact && settings.remoteCompactionEnabled)
        if (useRemoteCompaction && hasDirectResponsesCompactRoute(ctx, options.provider)) {
          return remoteCompactStream(ctx, options, legacySafeNext, {
            ...serviceTier === undefined ? {} : { serviceTier },
            hostedWebSearch: resolved.hostedWebSearch && settings.hostedWebSearchEnabled,
            customApplyPatch: settings.patchToolEnabled,
            ...trustedCheckpoints === undefined ? {} : { trustedCheckpoints },
          })
        }
        return legacySafeNext()
      }
      // Connect serializes only declared tools. Single-shell presets need no
      // apply_patch rewrite, so the fetch wrapper can forward zstd bodies as-is.
      const customApplyPatch = settings.patchToolEnabled && (!isCodexConnect || !Array.isArray(options.tools)
        || options.tools.some((tool: { name: string }) => tool.name === 'apply_patch'))
      return repairLegacyPiAiContextOverflow(
        hostedWebSearchStream(next, {
          ...serviceTier === undefined ? {} : { serviceTier },
          ...proModeEnabled ? { reasoningMode: 'pro' as const, backgroundStream: true } : {},
          hostedWebSearch: !isCodexConnect && resolved.hostedWebSearch && settings.hostedWebSearchEnabled,
          customApplyPatch,
          ...trustedCheckpoints === undefined ? {} : { trustedCheckpoints },
        }),
        options.model,
        repairCeiling,
      )
    }) as any)
  }

  if (resolved.freehandCore) {
    const allowedTools: ReadonlySet<string> = new Set(['bash', 'pwsh'])
    const parentScope = scopeOf(ctx)
    if (typeof ctx.tools.setRoot === 'function') {
      const freehandRoot = new FilteredNativeToolRegistry('freehand-native')
      ctx.effect(function* () {
        yield ctx.tools.setRoot(freehandRoot)
        if (parentScope !== undefined) yield markFilterAwareRootScope(parentScope)
      }, 'freehand: filtered native root')
    }
    ctx.effect(() => registerFreehandShellTool(ctx), 'freehand: minimal shell tool')
    ctx.effect(() => registerPresetDefaultAllowedTools(ctx, allowedTools), 'freehand: default allowed tools')
    if (typeof (ctx as Partial<Context>).on === 'function') {
      ctx.on('agent/created', ({ agent }) => {
        if (agent.ctx.get('codexToolPolicy') !== undefined) return
        if (parentScope !== undefined && scopeParentOf(agent) !== parentScope) return
        const agentTools = agent.ctx.get('tools')
        if (agentTools === undefined) return
        const upstream = scopeParentOf(agent)
        const deny = readScopeRegisteredTools(agentTools, upstream)
          .map(def => def.name)
          .filter(toolName => !allowedTools.has(toolName)
            && readScopeRegisteredTool(agentTools, toolName, agent) !== undefined
            && readScopeRegisteredTool(agentTools, toolName, upstream) === readScopeRegisteredTool(agentTools, toolName, agent))
        agent.ctx.effect(function* () {
          if (deny.length > 0) yield agentTools.restrict({ deny })
          yield registerAgentOwnToolFilter(agent, { allowedOnly: allowedTools })
          yield installCuaPromptSuppression(agent.ctx, () => true)
        }, 'freehand: standalone single-shell tools')
      })
    }
  }

  if (resolved.codexCore) {
    ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const protectedNames = new Set(['deployment:persona-prefix', 'deployment:persona-suffix', 'codex:base']
        .filter(name => hasPresetPromptOverride(ctx, context, name)))
      return applyCodexPresentationSettings(await next(), codexSettings.current(), protectedNames)
    })
    ctx.systemPrompt.section({
      name: 'codex:base',
      order: 10,
      text: () => codexSettings.current().promptEnabled
        ? resolveCodexSystemPrompt(codexSettings.current().systemPrompt)
        : '',
    })
    registerPatchTool(ctx, codexSettings.current, config.patchToolEnabled !== false, undefined, config.patchToolEnabled !== undefined)
    registerPlanTool(ctx, codexSettings.current, config.planToolEnabled !== false, undefined, config.planToolEnabled !== undefined)
  }
}

export default { name, inject, Config, apply }
