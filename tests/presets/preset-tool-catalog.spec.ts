import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { mountSessionServices } from '../fixtures/session-helper.ts'
import { readPresetToolCatalog, readToolLibraryCatalog } from '../../src/presets/preset-tool-catalog.ts'
import { presetToolCatalogSchema, toolLibraryCatalogSchema } from '../../src/contracts/preset-editor-schema.ts'
import { registerHybridDefaultDeferredTools } from '../../src/policy/deferred-tools.ts'
import clientContract from '../../src/contracts/preset-editor-schema.ts'
import { TYPERT } from '../../src/entries/typert.host.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

function tool(name: string, description = name) {
  return defineTool({ name, description, parameters: {},
    output: { schema: { type: 'object', properties: {}, additionalProperties: false }, render: () => [] },
    execute: vi.fn(async () => ({})),
  })
}

async function registryFixture() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader, { baseUrl: import.meta.url })
  await mountSessionServices(ctx)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(Tools)
  await ctx.plugin(NativeRegistry)
  await ctx.plugin(AgentPresetRegistry, { default: 'first' })
  const condition = { calls: 0 }
  ctx.provide('catalogTestCounter', condition)
  ctx.provide('catalogTestDefaults', (presetCtx: Context, names: string[]) =>
    registerHybridDefaultDeferredTools(presetCtx, new Set(names)))
  const module = new URL('../fixtures/preset-catalog-tools.mjs', import.meta.url).href
  const registry = ctx.get('agentPresets')!
  const first = await registry.register({ id: 'first', plugins: [{ name: module, config: { names: ['pwsh', 'todo_write', 'read', 'edit'], conditional: ['todo_write'] } }] })
  const second = await registry.register({ id: 'second', plugins: [{ name: module, config: { names: ['todo_write', 'update_plan', 'other'] } }] })
  return { ctx, registry, first, second, condition, module }
}

describe('read-only preset tool inventory', () => {
  it('reads the selected actual preset with no Agent, model call, body execution, or condition evaluation', async () => {
    const h = await registryFixture()
    const created = vi.fn()
    h.ctx.on('agent/created', created)
    const first = await readPresetToolCatalog(h.ctx, 'first')
    const second = await readPresetToolCatalog(h.ctx, 'second')
    expect(first.preset).toBe('first')
    expect(first.tools.map(row => row.name)).toEqual(['edit', 'pwsh', 'read', 'todo_write'])
    expect(second.tools.map(row => row.name)).toEqual(['other', 'todo_write', 'update_plan'])
    expect(first.tools.find(row => row.name === 'pwsh')?.replacements).toEqual([])
    expect(first.tools.find(row => row.name === 'edit')?.replacements).toEqual([
      { action: 'codex-patch', tools: ['apply_patch'], available: true },
    ])
    expect(first.tools.find(row => row.name === 'todo_write')).toMatchObject({ conditional: false,
      replacements: [{ action: 'codex-plan', tools: ['update_plan'], available: true }] })
    expect(second.tools.find(row => row.name === 'todo_write')?.replacements).toEqual([
      { action: 'codex-plan', tools: ['update_plan'], available: false, reason: 'target-exists' },
    ])
    expect(first.tools.find(row => row.name === 'read')?.description).toHaveLength(300)
    expect(first.tools.find(row => row.name === 'read')?.replacements).toEqual([])
    expect(h.condition.calls).toBe(0)
    expect(created).not.toHaveBeenCalled()
    expect(h.ctx.get('agents')!.list()).toEqual([])
    expect(h.ctx.get('tools')!.getAll()).toEqual([])
    expect(presetToolCatalogSchema.safeParse(first).success).toBe(true)
  })

  it('releases every revision lease instead of retaining retired preset generations', async () => {
    const h = await registryFixture()
    await readPresetToolCatalog(h.ctx, 'first')
    await h.first()
    expect(h.registry.inspectCompositions().some(row => row.id === 'first')).toBe(false)
  })

  it('uses a child inheritance view rather than leaking a preset-local shadow through its own mask', async () => {
    const h = await registryFixture()
    h.ctx.get('tools')!.register(tool('masked'))
    // Construct the real inherited mask before the preset-local shadow.
    await h.registry.register({ id: 'shadow-view', plugins: [{ name: h.module,
      config: { names: ['masked'], deniedBeforeShadow: ['masked'] } }] })
    const result = await readPresetToolCatalog(h.ctx, 'shadow-view')
    expect(result.tools.some(row => row.name === 'masked')).toBe(false)
  })

  it('releases the lease on a registry projection error', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const dispose = vi.fn(async () => {})
    ctx.provide('agentPresets', { acquireScope: vi.fn(async () => ({ key: {}, [Symbol.asyncDispose]: dispose })) } as never)
    ctx.provide('tools', { getAll: () => { throw new Error('projection-failed') } } as never)
    await expect(readPresetToolCatalog(ctx, 'first')).rejects.toThrow('projection-failed')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('fails explicitly when the host cannot inspect preset scopes; never substitutes the current Agent tools', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('agentPresets', {} as never)
    ctx.provide('tools', { getAll: vi.fn() } as never)
    await expect(readPresetToolCatalog(ctx, 'first')).rejects.toThrow('preset-tool-catalog-unavailable')
    await expect(readPresetToolCatalog(ctx, '')).rejects.toThrow('invalid-preset-id')
    expect(ctx.get('tools')!.getAll).not.toHaveBeenCalled()
  })

  it('reports defaultDeferred on preset-declared deferred tools and passes schema validation', async () => {
    const h = await registryFixture()
    await h.registry.register({
      id: 'deferred-preset',
      plugins: [{ name: h.module, config: { names: ['pwsh', 'edit', 'read'], defaultDeferred: ['edit'] } }],
    })
    const result = await readPresetToolCatalog(h.ctx, 'deferred-preset')
    expect(result.tools.find(row => row.name === 'edit')?.defaultDeferred).toBe(true)
    expect(result.tools.find(row => row.name === 'read')?.defaultDeferred).toBeUndefined()
    expect(presetToolCatalogSchema.safeParse(result).success).toBe(true)
  })

  it('exposes cua_run_code with preset defaults when Computer Use is enabled and omits it when disabled', async () => {
    const h = await registryFixture()
    await h.registry.register({
      id: 'hybrid-like',
      plugins: [{ name: h.module, config: { names: ['pwsh', 'read'], defaultDeferred: ['cua_run_code'] } }],
    })
    // Disabled: no synthetic cua_run_code entry.
    expect((await readPresetToolCatalog(h.ctx, 'hybrid-like')).tools.some(row => row.name === 'cua_run_code')).toBe(false)

    // Enabled: cua_run_code appears with defaultDeferred on hybrid-like, normal on first, omitted on raw ptc preset.
    h.ctx.provide('cuaEnabled', true as never)
    const hybrid = await readPresetToolCatalog(h.ctx, 'hybrid-like')
    expect(hybrid.tools.find(row => row.name === 'cua_run_code')).toMatchObject({
      name: 'cua_run_code',
      conditional: false,
      defaultDeferred: true,
    })
    const standard = await readPresetToolCatalog(h.ctx, 'first')
    const stdCua = standard.tools.find(row => row.name === 'cua_run_code')
    expect(stdCua).toBeDefined()
    expect(stdCua?.defaultDeferred).toBeUndefined()
    expect(stdCua?.defaultHidden).toBeUndefined()
    expect(presetToolCatalogSchema.safeParse(hybrid).success).toBe(true)
  })

  it('publishes the same strict tools endpoint in the Host and Client contracts', () => {
    const host = TYPERT.invocations.find(row => row.method === 'tools')!
    const client = clientContract.descriptors.find(row => row.method === 'tools')!
    expect(host.id).toBe(client.id)
    expect(host.parameters.map(row => row.name)).toEqual(['id'])
    expect(host.parameters[0]!.codec.create().safeParse('').success).toBe(false)
    const sample = { preset: 'x', registeredOnly: true, tools: [] }
    expect(host.result.create().parse(sample)).toEqual(client.result.create().parse(sample))
  })

  it('aggregates a cross-preset tool library, splits distinct same-name variants, filters non-borrowable tools, and releases leases', async () => {
    const h = await registryFixture()
    await h.registry.register({
      id: 'minimal',
      plugins: [{ name: h.module, config: { names: ['pwsh', 'enter_plan_mode', 'exit_plan_mode', 'activate_tools', 'cua_run_code'] } }],
    })
    await h.registry.register({
      id: 'hybrid',
      plugins: [{ name: h.module, config: { names: ['inspect', 'read'] } }],
    })
    const library = await readToolLibraryCatalog(h.ctx)
    expect(toolLibraryCatalogSchema.safeParse(library).success).toBe(true)
    expect(library.presets.map(p => p.id)).toEqual(['first', 'hybrid', 'minimal', 'second'])

    const toolNames = library.tools.map(item => item.name)
    expect(toolNames).not.toContain('enter_plan_mode')
    expect(toolNames).not.toContain('exit_plan_mode')
    expect(toolNames).not.toContain('activate_tools')
    expect(toolNames).not.toContain('cua_run_code')

    // Identical `read` across `first` and `hybrid` is deduplicated into one entry with both native presets.
    const readEntries = library.tools.filter(item => item.name === 'read')
    expect(readEntries).toHaveLength(1)
    expect(readEntries[0]).toMatchObject({
      name: 'read',
      fromPreset: 'first',
      nativePresets: ['first', 'hybrid'],
    })
    expect(readEntries[0]?.distinctVariant).toBeUndefined()

    // `inspect` advertises its peer prerequisites.
    expect(library.tools.find(item => item.name === 'inspect')).toMatchObject({
      fromPreset: 'hybrid',
      nativePresets: ['hybrid'],
      requires: ['read', 'grep'],
    })

    // Borrowed tools targeting `minimal` appear in `readPresetToolCatalog('minimal')` tagged with `addedFromPreset`.
    h.ctx.provide('codexToolPolicy', {
      enabled: () => undefined,
      additionsFor: (preset: string) => preset === 'minimal'
        ? [
          { name: 'read', fromPreset: 'first' },
          { name: 'pwsh', fromPreset: 'first' }, // already native in minimal — skipped
          { name: 'other', fromPreset: 'second' },
        ]
        : [],
    } as never)
    const minimalCatalog = await readPresetToolCatalog(h.ctx, 'minimal')
    expect(minimalCatalog.tools.find(row => row.name === 'read')).toMatchObject({
      name: 'read',
      conditional: false,
      addedFromPreset: 'first',
    })
    expect(minimalCatalog.tools.find(row => row.name === 'other')).toMatchObject({
      name: 'other',
      addedFromPreset: 'second',
    })
    expect(minimalCatalog.tools.find(row => row.name === 'pwsh')?.addedFromPreset).toBeUndefined()
    expect(presetToolCatalogSchema.safeParse(minimalCatalog).success).toBe(true)

    // Unregistering a preset after library scan releases all generations cleanly.
    await h.first()
    expect(h.registry.inspectCompositions().some(row => row.id === 'first')).toBe(false)
  })
})
