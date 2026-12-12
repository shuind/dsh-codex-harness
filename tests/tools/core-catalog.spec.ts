import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, enrichCodexModel } from '../../src/entries/index.ts'
import { CODEX_SETTINGS_ENTRY, CODEX_SETTINGS_NAMESPACE } from '../../src/contracts/settings.ts'

function mount(
  settings?: { describe?: () => Array<{ ns: string; value: unknown }>; update?(ns: string, patch: object): Promise<void> },
  config: Parameters<typeof apply>[1] = {},
): {
  definitions: ToolDefinition[]
  promptSections: string[]
  listeners: Map<string, Array<(...args: any[]) => unknown>>
} {
  const definitions: ToolDefinition[] = []
  const promptSections: string[] = []
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>()
  const ctx = {
    tools: { register: (definition: ToolDefinition) => { definitions.push(definition) } },
    systemPrompt: { section: (section: { name: string }) => { promptSections.push(section.name) } },
    fs: { sandboxMode: undefined },
    get: (name: string) => name === 'tools' ? ctx.tools : name === 'shell' ? {} : name === 'settings' ? settings : undefined,
    on: (event: string, listener: (...args: any[]) => unknown) => {
      const entries = listeners.get(event) ?? []
      entries.push(listener)
      listeners.set(event, entries)
      return () => {}
    },
    inject: () => {},
    logger: { warn: () => {} },
  } as unknown as Context
  apply(ctx, config)
  return { definitions, promptSections, listeners }
}

describe('Codex tool catalog and model enrichment', () => {
  it('adds image and reasoning defaults only to GPT models', () => {
    expect(enrichCodexModel({ id: 'gpt-5.4' })).toMatchObject({
      input: ['text', 'image'],
      reasoningEfforts: {
        low: 'low',
        medium: 'medium',
        high: 'high',
        xhigh: 'xhigh',
        max: 'max',
      },
    })
    expect(enrichCodexModel({ id: 'qwen3' })).toEqual({ id: 'qwen3' })
    expect(enrichCodexModel({
      id: 'gpt-5.4',
      input: ['text'],
      reasoningEfforts: { off: null, minimal: 'minimal', low: 'low' },
    })).toEqual({ id: 'gpt-5.4', input: ['text'], reasoningEfforts: { low: 'low' } })
    expect(enrichCodexModel({ id: 'gpt-5.4', input: ['text'], reasoningEfforts: false }))
      .toEqual({ id: 'gpt-5.4', input: ['text'], reasoningEfforts: false })
  })

  it('writes missing GPT capabilities into the configured llm-pi-ai model profile', async () => {
    const updates: object[] = []
    const settings = {
      describe: () => [{ ns: 'llm-pi-ai', value: {
        providers: {
          relay: {
            models: [{ id: 'gpt-5.4', input: [], reasoningEfforts: {} }, { id: 'qwen3' }],
          },
        },
      } }],
      update: (_ns: unknown, patch: object) => { updates.push(patch); return Promise.resolve() },
    }
    mount(settings)
    await Promise.resolve()
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      providers: {
        relay: {
          models: [{ id: 'gpt-5.4', input: ['text', 'image'] }, { id: 'qwen3' }],
        },
      },
    })
  })

  it('keeps modelOverrides keyed by id without inserting an invalid id field', async () => {
    const updates: object[] = []
    const settings = {
      describe: () => [{ ns: 'llm-pi-ai', value: { providers: { relay: { modelOverrides: { 'gpt-5.4': {} } } } } }],
      update: (_ns: unknown, patch: object) => { updates.push(patch); return Promise.resolve() },
    }
    mount(settings)
    await Promise.resolve()
    expect(updates[0]).toMatchObject({
      providers: {
        relay: {
          modelOverrides: {
            'gpt-5.4': { input: ['text', 'image'], reasoningEfforts: { medium: 'medium' } },
          },
        },
      },
    })
    expect(JSON.stringify(updates[0])).not.toContain('"id":"gpt-5.4"')
  })

  it('registers only the two Codex core tools with exact descriptions', () => {
    const { definitions, promptSections } = mount()
    expect(definitions.map(definition => definition.name)).toEqual([
      'apply_patch',
      'update_plan',
    ])
    expect(promptSections).toEqual(['codex:base'])
    expect(definitions.map(definition => definition.description)).toEqual([
      'Edits files using Codex patch syntax with Begin/End Patch markers and file update directives. In hunk lines, the first character is the operation marker; repeat a source-leading marker when the source line itself starts with one.',
      'Updates the task plan.\nProvide an optional explanation and a list of plan items, each with a step and status.\nAt most one step can be in_progress at a time.',
    ])
  })

  it('keeps Codex prompt and core tools out of the global enhancement layer', () => {
    const global = mount(undefined, { globalEnhancements: true, codexCore: false })
    expect(global.definitions).toEqual([])
    expect(global.promptSections).toEqual([])

    const codex = mount(undefined, { globalEnhancements: false, codexCore: true })
    expect(codex.definitions.map(tool => tool.name)).toEqual([
      'apply_patch',
      'update_plan',
    ])
    expect(codex.promptSections).toEqual(['codex:base'])
  })

  it('rejects stale calls after a Codex tool capability is disabled', async () => {
    const settingsValue = {
      ...CODEX_SETTINGS_ENTRY,
      patchToolEnabled: false,
      planToolEnabled: false,
    }
    const { definitions } = mount({
      describe: () => [{ ns: CODEX_SETTINGS_NAMESPACE, value: settingsValue }],
      update: async () => {},
    })
    const execution = {
      signal: new AbortController().signal,
      deferContext: () => {},
      concludeTurn: () => {},
    } as unknown as ToolRunContext

    await expect(definitions.find(tool => tool.name === 'apply_patch')!.execute({
      input: '*** Begin Patch\n*** End Patch',
    }, execution)).rejects.toThrow('disabled in Codex Harness plugin settings')
    await expect(definitions.find(tool => tool.name === 'update_plan')!.execute({
      plan: [],
    }, execution)).rejects.toThrow('disabled in Codex Harness plugin settings')
  })

  it('keeps Codex parameter names and result schemas model-visible', () => {
    const { definitions } = mount()
    const patch = definitions.find(definition => definition.name === 'apply_patch')
    expect(patch?.parameters).toEqual({
      type: 'object',
      properties: {
        input: { type: 'string', description: 'The complete patch text.' },
      },
      required: ['input'],
    })
    const plan = definitions.find(definition => definition.name === 'update_plan')
    expect(plan?.parameters).toEqual({
      type: 'object',
      properties: {
        explanation: { type: 'string', description: 'Optional explanation for this plan update.' },
        plan: {
          type: 'array',
          description: 'The list of steps',
          items: {
              type: 'object',
              additionalProperties: false,
              properties: {
              step: { type: 'string', description: 'Task step text.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'Step status.' },
            },
            required: ['step', 'status'],
          },
        },
      },
      required: ['plan'],
    })
  })

  it('renders Codex-compatible apply_patch and plan results', () => {
    const { definitions } = mount()
    const patch = definitions.find(definition => definition.name === 'apply_patch')!
    const plan = definitions.find(definition => definition.name === 'update_plan')!
    expect(patch.output.render({}, { files: [{ path: 'a.ts', operation: 'updated' }] } as never))
      .toEqual([{ type: 'text', text: 'Success. Updated the following files:\nM a.ts\n' }])
    expect(plan.output.render({}, {} as never)).toEqual([{ type: 'text', text: 'Plan updated' }])
  })

  it('writes update_plan state to the session event stream', async () => {
    const { definitions } = mount()
    const plan = definitions.find(definition => definition.name === 'update_plan')!
    const events: unknown[] = []
    const execution = {
      agent: { session: { append: (type: string, data: unknown) => { events.push({ type, data }) } } },
      deferContext: () => {},
      concludeTurn: () => {},
    } as unknown as ToolRunContext
    await plan.execute({
      plan: [{ step: 'Inspect the repository', status: 'completed' }, { step: 'Implement the fix', status: 'in_progress' }],
    }, execution)
    expect(events).toEqual([{
      type: 'todo/write',
      data: { todos: [
        { content: 'Inspect the repository', status: 'completed' },
        { content: 'Implement the fix', status: 'in_progress' },
      ] },
    }])
  })
})
