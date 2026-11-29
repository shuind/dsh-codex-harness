import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { CODEX_SETTINGS_ENTRY } from '../../src/contracts/settings.ts'
import type { CodexSettings } from '../../src/contracts/settings.ts'
import {
  CODEX_SUBAGENT_DEFAULT_PRESET,
  CODEX_SUBAGENT_PRESET_INHERIT,
  CODEX_SUBAGENT_TOOL_NAME,
  installCodexSubagent,
  readCodexSubagentModels,
} from '../../src/tools/codex-subagent.ts'
import { RuntimeSettingsEditor } from '../../src/client/desktop.tsx'
import { resolveGptCapabilities, toolPolicyZh } from '../../src/client/tool-policy.tsx'
import { groupOf, humanLabels } from '../../src/client/policy-locale.ts'

function createFakeHost(options: {
  hasCodexProvider?: boolean
  hasSpawnProvider?: boolean
  spawnSupportsPreset?: boolean
  presetBroken?: boolean
  maxDepth?: number
  models?: Array<{ id: string; name?: string; reasoning?: { efforts: Array<{ id: string }>; defaultEffort?: string } }>
} = {}) {
  let hasCodexProvider = options.hasCodexProvider ?? true
  let hasSpawnProvider = options.hasSpawnProvider ?? true
  const registered = new Map<string, any>()
  const events = new Map<string, Set<(...args: any[]) => void>>()
  const prefListeners = new Set<() => void>()
  const promptContexts: Array<{ name: string; text: (context: any) => string }> = []
  const disposers: Array<() => void> = []
  const resolveCallConfig = vi.fn(async () => ({}))
  const startActivation = vi.fn(async (spec: any) => ({ name: spec.name ?? 'agent-1', childId: 'child-1' }))

  const spawnProvider = {
    name: 'spawn',
    capabilities: {
      agentOptions: true,
      agentPreset: options.spawnSupportsPreset ?? true,
      outputSchema: true,
      depthLimit: true,
    },
    inheritsParentContext: false,
  }

  const catalogModels = options.models ?? [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }], defaultEffort: 'high' } },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', reasoning: { efforts: [{ id: 'medium' }, { id: 'high' }], defaultEffort: 'high' } },
  ]

  const services: Record<string, any> = {
    llm: {
      listProviders: () => hasCodexProvider ? [{ id: 'openai-codex', name: 'OpenAI Codex' }] : [{ id: 'openai', name: 'OpenAI' }],
      listModels: async () => catalogModels.map(({ id, name }) => ({ provider: 'openai-codex', id, name: name ?? id })),
      resolveModelInfo: async (_provider: string, id: string) => {
        const found = catalogModels.find(model => model.id === id)
        return { provider: 'openai-codex', id, name: found?.name ?? id, ...(found?.reasoning ? { reasoning: found.reasoning } : {}) }
      },
      resolveCallConfig,
    },
    subagents: {
      getProvider: (name: string) => (name === 'spawn' && hasSpawnProvider ? spawnProvider : undefined),
      resolveMaxDepth: () => options.maxDepth ?? 3,
      startActivation,
    },
    tools: {
      register: (def: any) => {
        registered.set(def.name, def)
        return () => {
          if (registered.get(def.name) === def) registered.delete(def.name)
        }
      },
      get: (name: string) => registered.get(name),
    },
    agentPresets: {
      resolve: async (id: string) => options.presetBroken ? { id, broken: 'missing' } : { id },
    },
    systemPrompt: {
      getContextOrder: () => 50,
      context: (entry: { name: string; text: (context: any) => string }) => {
        promptContexts.push(entry)
      },
    },
    codexPreferences: {
      subscribe: (listener: () => void) => {
        prefListeners.add(listener)
        return () => { prefListeners.delete(listener) }
      },
    },
  }

  const ctx: any = {
    ...services,
    logger: { warn: vi.fn(), info: vi.fn() },
    get: (name: string) => services[name],
    inject: (_deps: string[], callback: (child: any) => void) => {
      callback(ctx)
    },
    on: (event: string, listener: (...args: any[]) => void) => {
      const bucket = events.get(event) ?? new Set()
      bucket.add(listener)
      events.set(event, bucket)
      return () => { bucket.delete(listener) }
    },
    effect: (factory: () => (() => void) | void) => {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }

  return {
    ctx,
    registered,
    resolveCallConfig,
    startActivation,
    promptContexts,
    setCodexProvider(present: boolean) {
      hasCodexProvider = present
      for (const listener of events.get('llm/adapters-updated') ?? []) listener()
    },
    setSpawnProvider(present: boolean) {
      hasSpawnProvider = present
      if (present) {
        for (const listener of events.get('subagent/provider-added') ?? []) listener(spawnProvider)
      } else {
        for (const listener of events.get('subagent/provider-removed') ?? []) listener('spawn')
      }
    },
    notifyPreferences() {
      for (const listener of [...prefListeners]) listener()
    },
    dispose() {
      for (const fn of disposers.splice(0).reverse()) fn()
    },
  }
}

describe('codex_subagent global tool', () => {
  it('discovers live openai-codex models and reasoning efforts', async () => {
    const unavailable = createFakeHost({ hasCodexProvider: false })
    expect(await readCodexSubagentModels(unavailable.ctx)).toEqual({ available: false, models: [] })

    const available = createFakeHost({ hasCodexProvider: true })
    expect(await readCodexSubagentModels(available.ctx)).toEqual({
      available: true,
      models: [
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['medium', 'high'], defaultEffort: 'high' },
      ],
    })
  })

  it('registers and unregisters reactively based on setting, spawn provider, and openai-codex availability', () => {
    let settings: CodexSettings = { ...CODEX_SETTINGS_ENTRY, codexSubagentEnabled: false }
    const host = createFakeHost({ hasCodexProvider: false })
    installCodexSubagent(host.ctx, () => settings)
    expect(host.registered.has(CODEX_SUBAGENT_TOOL_NAME)).toBe(false)

    // Turning on before Codex Connect mounts keeps it unregistered until provider arrives.
    settings = { ...settings, codexSubagentEnabled: true }
    host.notifyPreferences()
    expect(host.registered.has(CODEX_SUBAGENT_TOOL_NAME)).toBe(false)

    // Codex Connect mounts -> tool appears immediately.
    host.setCodexProvider(true)
    expect(host.registered.has(CODEX_SUBAGENT_TOOL_NAME)).toBe(true)

    // Disabling setting -> tool disappears immediately.
    settings = { ...settings, codexSubagentEnabled: false }
    host.notifyPreferences()
    expect(host.registered.has(CODEX_SUBAGENT_TOOL_NAME)).toBe(false)

    // Re-enabling then removing spawn provider -> unmounts cleanly.
    settings = { ...settings, codexSubagentEnabled: true }
    host.notifyPreferences()
    expect(host.registered.has(CODEX_SUBAGENT_TOOL_NAME)).toBe(true)
    host.setSpawnProvider(false)
    expect(host.registered.has(CODEX_SUBAGENT_TOOL_NAME)).toBe(false)

    host.setSpawnProvider(true)
    expect(host.registered.has(CODEX_SUBAGENT_TOOL_NAME)).toBe(true)
    host.dispose()
    expect(host.registered.has(CODEX_SUBAGENT_TOOL_NAME)).toBe(false)
  })

  it('delegates to spawn with configured openai-codex model, effort, and preset (or auto/inherit)', async () => {
    let settings: CodexSettings = {
      ...CODEX_SETTINGS_ENTRY,
      codexSubagentEnabled: true,
      codexSubagentPreset: CODEX_SUBAGENT_DEFAULT_PRESET,
    }
    const host = createFakeHost()
    installCodexSubagent(host.ctx, () => settings)
    const tool = host.registered.get(CODEX_SUBAGENT_TOOL_NAME)
    expect(tool).toBeDefined()

    const parent = { id: 'root', options: {}, session: { header: { delegationDepth: 0 } } }
    const signal = new AbortController().signal

    // Auto model (picks first enabled openai-codex model) + default codex-hybrid preset.
    const first = await tool.execute(
      { description: 'Inspect tests', prompt: 'Check failing specs', name: 'reviewer' },
      { agent: parent, signal },
    )
    expect(first).toEqual({ kind: 'activation', name: 'reviewer' })
    expect(host.resolveCallConfig).toHaveBeenCalledWith(
      { provider: 'openai-codex', model: 'gpt-6.2-sol' },
      signal,
    )
    expect(host.startActivation).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'spawn',
      label: 'Inspect tests',
      name: 'reviewer',
      agentPreset: 'codex-hybrid',
      agentOptions: { provider: 'openai-codex', model: 'gpt-6.2-sol' },
      maxDepth: 3,
      delivery: 'parent',
    }))

    // Explicit model, reasoning effort, and inherit preset.
    settings = {
      ...settings,
      codexSubagentModel: 'gpt-6.1-sol',
      codexSubagentEffort: 'high',
      codexSubagentPreset: CODEX_SUBAGENT_PRESET_INHERIT,
    }
    const second = await tool.execute(
      { description: 'Audit patch', prompt: 'Review diff', cwd: 'packages/core' },
      { agent: parent, signal },
    )
    expect(second).toEqual({ kind: 'activation', name: 'agent-1' })
    const lastCall = host.startActivation.mock.calls.at(-1)?.[0]
    expect(lastCall.agentPreset).toBeUndefined()
    expect(lastCall.cwd).toBe('packages/core')
    expect(lastCall.agentOptions).toEqual({
      provider: 'openai-codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
    })

    // Depth-cap guidance activates at maxDepth.
    const depthCtx = host.promptContexts.find(entry => entry.name === 'tool:codex_subagent:depth')
    expect(depthCtx).toBeDefined()
    expect(depthCtx!.text({ agent: { options: {}, session: { header: { delegationDepth: 1 } } }, scope: undefined })).toBe('')
    expect(depthCtx!.text({ agent: { options: {}, session: { header: { delegationDepth: 3 } } }, scope: undefined }))
      .toContain('Do not call `codex_subagent` at this depth')
  })

  it('falls back to inheriting parent preset when configured preset is broken', async () => {
    const settings: CodexSettings = {
      ...CODEX_SETTINGS_ENTRY,
      codexSubagentEnabled: true,
      codexSubagentModel: 'gpt-6.2-sol',
      codexSubagentPreset: 'codex-hybrid',
    }
    const host = createFakeHost({ presetBroken: true })
    installCodexSubagent(host.ctx, () => settings)
    const tool = host.registered.get(CODEX_SUBAGENT_TOOL_NAME)
    await tool.execute(
      { description: 'Quick check', prompt: 'Run check' },
      { agent: { id: 'root', options: {}, session: { header: {} } }, signal: new AbortController().signal },
    )
    expect(host.startActivation.mock.calls[0]?.[0].agentPreset).toBeUndefined()
  })

  it('renders subscription subagent controls in Global settings and groups codex_subagent under collab', () => {
    expect(groupOf({ name: CODEX_SUBAGENT_TOOL_NAME, description: '', conditional: false, replacements: [] })).toBe('collab')
    expect(humanLabels.codex_subagent).toBe('toolLabelCodexSubagent')
    expect(resolveGptCapabilities(
      { hostedWebSearchEnabled: false, remoteCompactionEnabled: true, codexSubagentEnabled: true, codexSubagentModel: 'gpt-6.2-sol' },
      { status: 'ready', writable: true },
    )).toMatchObject({ codexSubagent: true, codexSubagentModel: 'gpt-6.2-sol' })

    const html = renderToStaticMarkup(createElement(RuntimeSettingsEditor, {
      active: true,
      useSettings: (() => ({
        status: 'ready',
        writable: true,
        revision: 1,
        value: {
          ...CODEX_SETTINGS_ENTRY,
          codexSubagentEnabled: true,
          codexSubagentModel: 'gpt-6.2-sol',
          codexSubagentEffort: 'high',
          codexSubagentPreset: 'codex-hybrid',
        },
      })) as any,
      setSetting: async () => {},
      unsetSetting: async () => {},
      saveSettings: async () => {},
      connectSnapshot: { status: 'ready', writable: true, searchEnabled: true, imageGenerationEnabled: false },
      t: (key: string) => (toolPolicyZh as Record<string, string>)[key] ?? key,
    } as any))

    expect(html).toContain('data-global-capability="codex_subagent"')
    expect(html).toContain('订阅子代理')
    expect(html).toContain('gpt-6.2-sol · high')
    expect(html).toContain('<option value="gpt-6.2-sol" selected="">gpt-6.2-sol</option>')
    expect(html).not.toContain('首个可用')
    expect(html).toContain('Codex 混合模式')
    expect(html).toContain('跟随当前对话')
  })
})
