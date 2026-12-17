import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import { ToolEntries } from '@deepseek-ai/dsh-tools/pipeline'
import { CUA_PROMPT_SECTION_NAME } from '../../src/policy/agent-tool-filter.ts'
import { capability, harness, individualRule } from './policy-harness.ts'

function attachAgentCua(agent: Agent, name = 'cua_run_code') {
  agent.ctx.get('tools')!.register(defineTool({
    name,
    description: `Agent-own ${name}`,
    parameters: {},
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false }, render: () => [] },
    execute: async () => ({ ok: true }),
  }))
  agent.ctx.get('systemPrompt')!.section({
    name: CUA_PROMPT_SECTION_NAME,
    order: 3000,
    text: 'Desktop Computer Use instructions (~3300 tokens).',
  })
}

const expectedShell = process.platform === 'win32' ? 'pwsh' : 'bash'

describe('DSH 0.3.0 CUA policy across freehand, native, and PTC presets', () => {
  it.each(['before', 'after'] as const)('hides Agent-own cua_run_code and suppresses CUA prompt in standalone freehand when CUA attaches %s agent/created', async order => {
    const h = await harness()
    h.ctx.provide('cuaEnabled', true as never)
    h.ctx.tools.register(capability('codex_subagent'))
    const freehand = await h.corePreset('freehand', { codexCore: false, freehandCore: true })
    // Remove harness fixture read tool so freehand mirrors real preset with only shell + global tools.
    void freehand
    if (order === 'before') {
      h.ctx.on('agent/created', ({ agent }) => { attachAgentCua(agent) }, { prepend: true })
    }
    const candidate = h.prepare('freehand')
    await candidate.publish()
    if (order === 'after') attachAgentCua(candidate.agent)

    expect(h.names(candidate.agent)).toEqual([expectedShell])
    const assembly = await h.ctx.systemPrompt.assemble({ scope: candidate.agent, agent: candidate.agent })
    expect(assembly.tools.map(t => t.name)).toEqual([expectedShell])
    expect(assembly.sections.some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(false)
  })

  it('lets freehand opt in to cua_run_code via keep or defer and preserves other opted-in inherited tools', async () => {
    const h = await harness()
    h.ctx.provide('cuaEnabled', true as never)
    h.ctx.tools.register(capability('codex_subagent'))
    await h.corePreset('freehand', { codexCore: false, freehandCore: true })
    await h.corePreset('freehand-keep', { codexCore: false, freehandCore: true })
    await h.corePreset('freehand-defer', { codexCore: false, freehandCore: true })
    await h.corePreset('freehand-subagent', { codexCore: false, freehandCore: true })

    await h.mount({
      rules: [
        individualRule('freehand-keep', [{ name: 'cua_run_code', action: 'keep' }]),
        individualRule('freehand-defer', [{ name: 'cua_run_code', action: 'defer' }]),
        individualRule('freehand-subagent', [{ name: 'codex_subagent', action: 'keep' }]),
      ],
    })

    // Default freehand (no explicit rule): hides cua_run_code and codex_subagent.
    const defAgent = h.prepare('freehand')
    await defAgent.publish()
    attachAgentCua(defAgent.agent)
    expect(h.names(defAgent.agent)).toEqual([expectedShell])
    expect((await h.ctx.systemPrompt.assemble({ scope: defAgent.agent, agent: defAgent.agent })).sections
      .some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(false)

    // Opt-in keep: admits cua_run_code and CUA prompt while keeping codex_subagent hidden.
    const keepAgent = h.prepare('freehand-keep')
    await keepAgent.publish()
    attachAgentCua(keepAgent.agent)
    expect(h.names(keepAgent.agent).sort()).toEqual(['cua_run_code', expectedShell].sort())
    expect((await h.ctx.systemPrompt.assemble({ scope: keepAgent.agent, agent: keepAgent.agent })).sections
      .some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(true)

    // Opt-in defer: initially [shell, activate_tools] + CUA prompt suppressed; activate_tools enables both.
    const deferAgent = h.prepare('freehand-defer')
    await deferAgent.publish()
    attachAgentCua(deferAgent.agent)
    expect(h.names(deferAgent.agent).sort()).toEqual(['activate_tools', expectedShell].sort())
    expect((await h.ctx.systemPrompt.assemble({ scope: deferAgent.agent, agent: deferAgent.agent })).sections
      .some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(false)
    const activated = await h.dispatch(deferAgent.agent, 'activate_tools', { names: ['cua_run_code'] })
    expect(activated.results[0]!.result).toMatchObject({ isError: false, value: { activated: ['cua_run_code'] } })
    expect(h.names(deferAgent.agent).sort()).toEqual(['activate_tools', 'cua_run_code', expectedShell].sort())
    expect((await h.ctx.systemPrompt.assemble({ scope: deferAgent.agent, agent: deferAgent.agent })).sections
      .some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(true)

    // Opt-in inherited codex_subagent: admits codex_subagent while keeping Agent-own cua_run_code hidden.
    const subAgent = h.prepare('freehand-subagent')
    await subAgent.publish()
    attachAgentCua(subAgent.agent)
    expect(h.names(subAgent.agent).sort()).toEqual(['codex_subagent', expectedShell].sort())
  })

  it('supports defer and hide of Agent-own cua_run_code on native-root standard preset and unwinds cleanly on unload', async () => {
    const h = await harness()
    h.ctx.provide('cuaEnabled', true as never)
    h.preset('standard', ['pwsh', 'read'])
    h.preset('standard-hide', ['pwsh', 'read'])

    const policy = await h.mount({
      rules: [
        individualRule('standard', [{ name: 'cua_run_code', action: 'defer' }]),
        individualRule('standard-hide', [{ name: 'cua_run_code', action: 'hide' }]),
      ],
    })

    // Blank session locks its native filter root when status transitions to running.
    const deferred = h.prepare('standard')
    await deferred.publish()
    attachAgentCua(deferred.agent)
    deferred.setStatus('running')
    h.ctx.emit('agent/status', { agent: deferred.agent, status: 'running' })

    expect(h.names(deferred.agent)).not.toContain('cua_run_code')
    expect(h.names(deferred.agent)).toContain('activate_tools')
    expect((await h.ctx.systemPrompt.assemble({ scope: deferred.agent, agent: deferred.agent })).sections
      .some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(false)

    await h.dispatch(deferred.agent, 'activate_tools', { names: ['cua_run_code'] })
    expect(h.names(deferred.agent)).toContain('cua_run_code')
    expect((await h.ctx.systemPrompt.assemble({ scope: deferred.agent, agent: deferred.agent })).sections
      .some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(true)
    const call = await h.dispatch(deferred.agent, 'cua_run_code', {})
    expect(call.results[0]!.result).toMatchObject({ isError: false, value: { ok: true } })

    // Hidden on native-root standard: hides tool + prompt, then restores without error when plugin unloads.
    const hidden = h.prepare('standard-hide')
    await hidden.publish()
    attachAgentCua(hidden.agent)
    hidden.setStatus('running')
    h.ctx.emit('agent/status', { agent: hidden.agent, status: 'running' })
    expect(h.names(hidden.agent)).not.toContain('cua_run_code')
    expect((await h.ctx.systemPrompt.assemble({ scope: hidden.agent, agent: hidden.agent })).sections
      .some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(false)

    await policy.dispose()
    // Unloading codex-tool-policy clears the filter without leaving a broken root.
    expect(h.names(hidden.agent)).toContain('cua_run_code')
    expect((await h.ctx.systemPrompt.assemble({ scope: hidden.agent, agent: hidden.agent })).sections
      .some(s => s.name === CUA_PROMPT_SECTION_NAME)).toBe(true)
  })

  it('does not shadow a foreign PtcToolRegistry when a blank standard session switches to ptc before starting', async () => {
    const h = await harness()
    h.ctx.provide('cuaEnabled', true as never)
    h.preset('standard', ['pwsh', 'read'])
    const ptcPreset = h.preset('ptc', ['read'])
    const runCodeDef = capability(RUN_CODE_NAME)
    const foreignPtcRoot: ToolRegistry = {
      entries: new ToolEntries('foreign-ptc'),
      register(def) { return this.entries.register(def) },
      include(reg) { return this.entries.include(reg) },
      get(name) { return name === RUN_CODE_NAME ? runCodeDef : undefined },
      getAll() { return [runCodeDef] },
    } as ToolRegistry & { entries: ToolEntries }
    ptcPreset.ctx.get('tools')!.setRoot(foreignPtcRoot)

    await h.mount({
      rules: [individualRule('standard', [{ name: 'cua_run_code', action: 'hide' }])],
    })

    const blank = h.prepare('standard')
    await blank.publish()
    // Switch from standard to ptc while blank (before any turn starts).
    blank.switchPreset('ptc')
    expect(h.names(blank.agent)).toEqual([RUN_CODE_NAME])
  })

  it('gracefully ignores saved cua_run_code rules when Computer Use is disabled in DSH', async () => {
    const h = await harness()
    h.preset('standard', ['pwsh', 'read'])
    await h.mount({
      rules: [individualRule('standard', [{ name: 'cua_run_code', action: 'hide' }])],
    })
    const candidate = h.prepare('standard')
    await expect(candidate.publish()).resolves.toBeUndefined()
    expect(h.names(candidate.agent)).toEqual(['pwsh', 'read'])
  })
})
