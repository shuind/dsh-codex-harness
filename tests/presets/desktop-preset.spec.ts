import { existsSync, readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  desktopCodexHybridPreset,
  desktopCodexPreset,
  desktopFreehandPreset,
  desktopMinimalPtcPreset,
  type DesktopPresetRow,
} from '../../src/presets/desktop-preset.ts'
import { verifyDesktopPreset } from './desktop-preset.runtime.mjs'

const hybridSource = fileURLToPath(new URL('../../presets/codex-hybrid/', import.meta.url))
const freehandSource = fileURLToPath(new URL('../../presets/freehand/', import.meta.url))
const ptcSource = fileURLToPath(new URL('../../presets/minimal-ptc/', import.meta.url))
const runtime = new URL('../../package.json', import.meta.url)
const stagedPlugin = new URL('../../lib/index.js', import.meta.url)

function flatten(rows: DesktopPresetRow[]): DesktopPresetRow[] {
  return rows.flatMap(row => row.group && Array.isArray(row.config) ? flatten(row.config) : [row])
}

describe('Desktop Codex hybrid preset', () => {
  it('builds the sole Codex 混合模式 preset with deferred and hidden tools', () => {
    const preset = desktopCodexHybridPreset(hybridSource)
    expect(desktopCodexPreset(hybridSource)).toEqual(preset)
    const rows = flatten(preset.plugins)
    expect(preset.id).toBe('codex-hybrid')
    expect(preset.name).toBe('Codex 混合模式')
    expect(preset.order).toBe(5)
    expect(rows.find(row => row.id === 'codex-tools')?.config)
      .toEqual({ globalEnhancements: false, codexCore: true })
    expect(rows.find(row => row.id === 'persona')?.config).toMatchObject({
      prefix: '', includeRuntimeContext: true,
    })
    expect(rows.find(row => row.id === 'tool-bash')?.disabled)
      .toEqual({ __jsExpr: "process.platform === 'win32'" })
    expect(rows.find(row => row.id === 'tool-pwsh')?.disabled)
      .toEqual({ __jsExpr: "process.platform !== 'win32'" })
    expect(rows.find(row => row.id === 'tool-pwsh')?.config)
      .toEqual({ enableRunInBackground: true, promoteOnTimeout: true })
    expect(rows.find(row => row.id === 'tool-fs')?.config)
      .toEqual({ read: true, readImage: true, write: true, edit: false, applyPatch: false })
    expect(rows.some(row => row.id === 'tool-fs-search')).toBe(true)
    expect(rows.find(row => row.id === 'codex-web-search')?.config).toEqual({ search: true, fetch: true })
    expect(rows.find(row => row.name === '@shuind/dsh-codex-harness/hybrid-executor')?.config).toEqual({
      enableInspect: true, compactSdk: true, maxRunCodeOutputChars: 16000,
      dualTools: ['grep'],
      hiddenTools: ['todo_write'],
      deferredTools: [
        'create_goal',
        'cua_run_code',
        'get_goal',
        'schedule_create',
        'schedule_edit',
        'schedule_list',
        'schedule_view',
        'subagent_fork',
        'update_goal',
      ],
    })
    expect(rows.find(row => row.id === 'compaction-basic')?.config)
      .toEqual({ thresholdRatio: 0.9 })
    expect(rows.find(row => row.id === 'tool-result-pruner')?.config)
      .toEqual({ thresholdChars: 40_960, headChars: 20_000, tailChars: 20_000 })
    expect(rows.map(row => row.name)).not.toContain('@deepseek-ai/dsh-workflow-ptc')
    expect(rows.map(row => row.name)).not.toContain('@deepseek-ai/dsh-tool-workflow')
    expect(rows.map(row => row.name)).not.toContain('@deepseek-ai/dsh-tool-ralph')
    expect(rows.filter(row => row.disabled === true).map(row => row.id))
      .toEqual(['tool-subagent-codex', 'tool-subagent-claude-code'])
    expect(rows.find(row => row.id === 'plan-mode')?.config)
      .toMatchObject({ section: expect.stringContaining('Make exit_plan_mode the only and final tool call') })
    expect(rows.map(row => row.id)).toEqual(expect.arrayContaining([
      'time-context', 'codex-jobs', 'tool-schedule', 'codex-web-search', 'tool-fs', 'hybrid-executor', 'tool-bash', 'tool-pwsh',
      'compaction-basic', 'command-compact', 'tool-skill', 'command-goal', 'tool-goal', 'tool-subagent',
      'tool-subagent-fork', 'tool-subagent-control', 'tool-ask-user', 'tool-todo',
      'present', 'tool-document',
    ]))
  })

  it('builds the zero-prompt single-shell Freehand 极简模式 preset', () => {
    const preset = desktopFreehandPreset(freehandSource)
    const rows = flatten(preset.plugins)
    expect(preset.id).toBe('freehand')
    expect(preset.name).toBe('Freehand 极简模式')
    expect(preset.order).toBe(6)
    expect(rows.find(row => row.id === 'persona')?.config).toEqual({
      prefix: '',
      complete: true,
      includeRuntimeContext: false,
    })
    expect(rows.find(row => row.id === 'freehand-isolation')?.config).toEqual({
      globalEnhancements: false,
      codexCore: false,
      freehandCore: true,
    })
    expect(rows.find(row => row.id === 'tool-bash')).toBeUndefined()
    expect(rows.find(row => row.id === 'tool-pwsh')).toBeUndefined()
  })

  it('publishes all three independent presets in cordis.patch.yml without codex-collaboration', () => {
    const rows = parse(readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8'))[0].insert
    expect(rows.find((row: { id: string }) => row.id === 'preset-codex-collaboration')).toBeUndefined()
    const declaration = rows.find((row: { id: string }) => row.id === 'preset-codex-hybrid')
    expect(declaration.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(declaration.config).toEqual(desktopCodexHybridPreset(hybridSource))
    const freehandDeclaration = rows.find((row: { id: string }) => row.id === 'preset-freehand')
    expect(freehandDeclaration.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(freehandDeclaration.config).toEqual(desktopFreehandPreset(freehandSource))
    const ptc = rows.find((row: { id: string }) => row.id === 'preset-minimal-ptc')
    expect(ptc.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(ptc.config).toEqual(desktopMinimalPtcPreset(ptcSource))
    expect(ptc.config).toMatchObject({ id: 'minimal-ptc', name: '极简 PTC 模式', order: 7 })
    const ptcPlugins = flatten(ptc.config.plugins)
    expect(ptcPlugins.find(row => row.id === 'codex-tools')?.config).toMatchObject({
      globalEnhancements: false, codexCore: true, promptEnabled: false,
    })
    expect(ptcPlugins.find(row => row.id === 'hybrid-executor')?.config).toMatchObject({
      directTools: [], dualTools: [], enableInspect: false, compactSdk: true, maxRunCodeOutputChars: 16000,
    })
    expect(rows.some((row: { name: string }) => row.name.endsWith('/installer'))).toBe(false)
    const plugins = flatten(declaration.config.plugins)
    expect(plugins.find(row => row.id === 'tool-subagent')?.config).toEqual({
      provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true,
    })
    expect(plugins.find(row => row.id === 'tool-subagent-fork')?.config).toEqual({ provider: 'fork', toolName: 'subagent_fork' })
    expect(plugins.some(row => row.name.endsWith('/list-agents'))).toBe(false)
    expect(JSON.stringify(plugins)).not.toMatch(/modelSelectionSettings|backgroundMode/)
  })

  it.skipIf(!existsSync(runtime) || !existsSync(stagedPlugin))('mounts all built presets in the current Harness registry and Loader', async () => {
    await verifyDesktopPreset(fileURLToPath(runtime), desktopCodexHybridPreset(hybridSource))
  }, 35000)
})
