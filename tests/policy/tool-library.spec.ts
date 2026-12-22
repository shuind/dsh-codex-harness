import { describe, expect, it, vi } from 'vitest'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { FilteredNativeToolRegistry, markFilterAwareRootScope } from '../../src/policy/agent-tool-filter.ts'
import { registerPresetDefaultAllowedTools } from '../../src/policy/deferred-tools.ts'
import { additionsForPreset, resolveAdditions } from '../../src/policy/rule-resolver.ts'
import { harness, individualRule } from './policy-harness.ts'

describe('Cross-preset tool library additions', () => {
  it('validates additions strictly and deduplicates target presets', () => {
    expect(resolveAdditions({
      additions: [
        { name: ' read ', fromPreset: 'standard', presets: ['freehand', 'freehand', 'custom'] },
        { name: 'apply_patch', fromPreset: 'codex-hybrid', presets: ['freehand'] },
        { name: 'unused', fromPreset: 'standard', presets: [] },
      ],
    })).toEqual([
      { name: 'read', fromPreset: 'standard', presets: ['freehand', 'custom'] },
      { name: 'apply_patch', fromPreset: 'codex-hybrid', presets: ['freehand'] },
    ])

    expect(additionsForPreset([
      { name: 'read', fromPreset: 'standard', presets: ['freehand'] },
      { name: 'web_search', fromPreset: 'standard', presets: ['minimal'] },
    ], 'freehand')).toEqual([{ name: 'read', fromPreset: 'standard' }])

    expect(() => resolveAdditions({
      additions: [{ name: 'run_code', fromPreset: 'codex-hybrid', presets: ['freehand'] }],
    })).toThrow(/cannot be borrowed/)

    expect(() => resolveAdditions({
      additions: [{ name: 'exit_plan_mode', fromPreset: 'standard', presets: ['freehand'] }],
    })).toThrow(/cannot be borrowed/)

    expect(() => resolveAdditions({
      additions: [{ name: 'read', fromPreset: 'standard', presets: ['standard'] }],
    })).toThrow(/own source preset/)

    expect(() => resolveAdditions({
      additions: [
        { name: 'apply_patch', fromPreset: 'standard', presets: ['freehand'] },
        { name: 'apply_patch', fromPreset: 'codex-hybrid', presets: ['freehand'] },
      ],
    })).toThrow(/cannot borrow "apply_patch" from both/)
  })

  it('borrows tools (including Codex apply_patch & update_plan) into a Freehand-like allowedOnly preset and executes them', async () => {
    const h = await harness()
    const readExec = vi.fn(async () => ({ ok: true }))
    const standard = h.preset('standard', ['pwsh', 'web_search'])
    standard.ctx.get('tools')!.register(defineTool({
      name: 'read',
      description: 'Read UTF-8 file',
      guidance: { order: 'TOOL_READ', text: 'Prefer read over cat.' },
      parameters: { path: { type: 'string', required: true } },
      output: { schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false }, render: () => [] },
      execute: readExec,
    }))
    await h.corePreset('codex-hybrid', { codexCore: true })

    // Minimal Freehand-style preset: FilteredNativeToolRegistry + allowedOnly: ['pwsh'].
    const freehand = h.preset('freehand', ['pwsh'])
    freehand.ctx.get('tools')!.setRoot(new FilteredNativeToolRegistry('test-freehand'))
    markFilterAwareRootScope(freehand.key)
    registerPresetDefaultAllowedTools(freehand.ctx, new Set(['pwsh']))

    // Track source preset lease acquisition & disposal.
    const activeLeases = new Map<string, number>()
    const rawAcquire = h.ctx.get('agentPresets')!.acquireScope
    h.ctx.get('agentPresets')!.acquireScope = async (id: string) => {
      activeLeases.set(id, (activeLeases.get(id) ?? 0) + 1)
      const inner = await rawAcquire(id)
      let disposed = false
      return {
        key: inner.key,
        [Symbol.asyncDispose]: async () => {
          if (disposed) return
          disposed = true
          activeLeases.set(id, (activeLeases.get(id) ?? 1) - 1)
          await inner[Symbol.asyncDispose]()
        },
      }
    }

    await h.mount({
      additions: [
        { name: 'read', fromPreset: 'standard', presets: ['freehand'] },
        { name: 'apply_patch', fromPreset: 'codex-hybrid', presets: ['freehand'] },
        { name: 'update_plan', fromPreset: 'codex-hybrid', presets: ['freehand'] },
      ],
    })

    const created = h.prepare('freehand')
    await created.publish()
    const visibleTools = await h.visible(created.agent)
    expect(visibleTools).toEqual(expect.arrayContaining(['pwsh', 'read', 'apply_patch', 'update_plan']))
    // Unborrowed tools from `standard` must not leak into `freehand`.
    expect(visibleTools).not.toContain('web_search')
    expect(activeLeases.get('standard')).toBe(1)
    expect(activeLeases.get('codex-hybrid')).toBe(1)

    // Borrowed `read` executes and registers its `guidance`.
    await h.dispatch(created.agent, 'read', { path: 'a.txt' })
    expect(readExec).toHaveBeenCalledTimes(1)
    const prompt = await h.ctx.systemPrompt.assemble({ scope: created.agent })
    expect(prompt.sections.some(section => section.text.includes('Prefer read over cat.'))).toBe(true)

    // Borrowed Codex `apply_patch` writes through the target Agent's own `ctx.fs`.
    const patchText = '*** Begin Patch\n*** Add File: borrowed.txt\n+hello\n*** End Patch'
    const patchBatch = await h.dispatch(created.agent, 'apply_patch', { input: patchText })
    expect(patchBatch.results[0]?.isError).toBeFalsy()
    expect(h.patchWrites).toHaveBeenCalledTimes(1)

    // Disposing the Agent releases every borrowed source-preset lease cleanly.
    await created.scoped.dispose()
    await Promise.resolve()
    expect(activeLeases.get('standard')).toBe(0)
    expect(activeLeases.get('codex-hybrid')).toBe(0)
  })

  it('supports deferring and hiding borrowed tools through per-preset rules, including activation and cold compaction reclaim', async () => {
    const h = await harness()
    const searchExec = vi.fn(async () => ({}))
    const standard = h.preset('standard', ['pwsh', 'grep'])
    standard.ctx.get('tools')!.register(defineTool({
      name: 'web_search',
      description: 'Search the web.',
      parameters: { query: { type: 'string', required: true } },
      output: { schema: { type: 'object', properties: {}, additionalProperties: false }, render: () => [] },
      execute: searchExec,
    }))
    const freehand = h.preset('freehand', ['pwsh'])
    freehand.ctx.get('tools')!.setRoot(new FilteredNativeToolRegistry('test-freehand-defer'))
    markFilterAwareRootScope(freehand.key)
    registerPresetDefaultAllowedTools(freehand.ctx, new Set(['pwsh']))

    await h.mount({
      additions: [
        { name: 'web_search', fromPreset: 'standard', presets: ['freehand'] },
        { name: 'grep', fromPreset: 'standard', presets: ['freehand'] },
      ],
      rules: [
        individualRule('freehand', [
          { name: 'web_search', action: 'defer' },
          { name: 'grep', action: 'hide' },
        ]),
      ],
    })

    const created = h.prepare('freehand')
    await created.publish()

    // Step 1: `grep` is hidden, `web_search` is deferred (not in schema yet), `activate_tools` is exposed.
    const step1 = await h.visible(created.agent)
    expect(step1).toContain('pwsh')
    expect(step1).toContain('activate_tools')
    expect(step1).not.toContain('web_search')
    expect(step1).not.toContain('grep')

    // Activate `web_search`, verify step 2 exposes and executes it.
    const activateRes = await h.dispatch(created.agent, 'activate_tools', { names: ['web_search'] })
    expect(activateRes.results[0]?.isError).toBeFalsy()
    const step2 = await h.visible(created.agent)
    expect(step2).toContain('web_search')
    await h.dispatch(created.agent, 'web_search', { query: 'dsh' })
    expect(searchExec).toHaveBeenCalledTimes(1)

    // Advance 3 turns untouched, run compaction, and verify cold reclaim hides `web_search` again.
    created.agent.session.append('turn/start', { turn: 6 })
    created.agent.session.append('compaction/start', { compactionId: 'c-1', trigger: 'manual', turn: 6 })
    created.agent.session.append('compaction/summary', { compactionId: 'c-1', summary: 'compact', shadowedSeqs: [], shadowedTokenCount: 0 } as never)
    created.agent.session.append('compaction/end', { compactionId: 'c-1' } as never)
    const afterCompact = await h.visible(created.agent)
    expect(afterCompact).not.toContain('web_search')
  })

  it('applies newly saved additions only to future Agents and handles blank-session preset switching', async () => {
    const h = await harness()
    h.preset('standard', ['pwsh', 'read', 'web_search'])
    h.preset('minimal', ['pwsh'])

    const mounted = await h.mountWithLoader({
      additions: [{ name: 'web_search', fromPreset: 'standard', presets: ['minimal'] }],
    })

    // Blank session created under `standard`, then switches to `minimal` before Turn 1 -> gets borrowed `web_search`.
    const switcher = h.prepare('standard')
    await switcher.publish()
    switcher.switchPreset('minimal')
    expect(await h.visible(switcher.agent)).toEqual(expect.arrayContaining(['pwsh', 'web_search']))

    // Live config update adds `read` for future Agents only; `switcher` keeps its snapshot.
    await mounted.update({
      additions: [
        { name: 'web_search', fromPreset: 'standard', presets: ['minimal'] },
        { name: 'read', fromPreset: 'standard', presets: ['minimal'] },
      ],
    })
    expect(await h.visible(switcher.agent)).not.toContain('read')

    const newer = h.prepare('minimal')
    await newer.publish()
    expect(await h.visible(newer.agent)).toEqual(expect.arrayContaining(['pwsh', 'web_search', 'read']))
  })
})
