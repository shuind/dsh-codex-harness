import { describe, expect, it } from 'vitest'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { CodexPresetEditor, type AgentPresetsForEditor } from '../../src/presets/preset-editor.ts'
import { createSessionProModeStore } from '../../src/presets/pro-mode-store.ts'
import { TYPERT } from '../../src/entries/typert.host.ts'
import clientContract from '../../src/contracts/preset-editor-schema.ts'

describe('CodexPresetEditor', () => {
  it('ships symmetric Host and Client RPC contracts', () => {
    expect(TYPERT.face).toBe('host')
    expect(TYPERT.package).toBe('@shuind/dsh-codex-harness')
    expect(TYPERT.invocations.map(invocation => invocation.method)).toEqual([
      'catalog', 'tools', 'toolLibrary', 'prompts', 'read', 'proModeGet', 'proModeSet', 'updateCheck', 'codexSubagentModels',
    ])
    expect(clientContract.descriptors.map(d => d.method)).toEqual([
      'catalog', 'tools', 'toolLibrary', 'prompts', 'read', 'proModeGet', 'proModeSet', 'updateCheck', 'codexSubagentModels',
    ])
    for (const invocation of TYPERT.invocations) {
      expect(typeof invocation.result.create).toBe('function')
      expect(invocation.result.create()).toBeTypeOf('object')
      for (const parameter of invocation.parameters) expect(typeof parameter.codec.create).toBe('function')
    }
  })

  it('marks every editor and session control method for the Typert gateway', () => {
    const service = Object.create(CodexPresetEditor.prototype) as object
    expect(remoteMethods(service).map(method => method.exportName ?? method.method)).toEqual([
      'catalog', 'tools', 'toolLibrary', 'prompts', 'read', 'proModeGet', 'proModeSet', 'updateCheck', 'codexSubagentModels',
    ])
  })

  it('lists healthy presets and reads raw declarative definitions', async () => {
    const composition = '- id: persona\n  name: "@deepseek-ai/dsh-persona"\n'
    const fake: AgentPresetsForEditor = {
      remoteExportList: async () => ({
        presets: [
          { id: 'codex-collaboration', name: 'Codex', description: 'Built-in', isDefault: true },
          { id: 'broken-one', name: 'Broken', isDefault: false, broken: 'invalid-yaml' },
        ],
      }),
      resolve: async (id: string) => id === 'broken-one'
        ? { id, broken: 'invalid-yaml' }
        : { id, name: 'Codex', description: 'Built-in' },
      readDocument: async () => ({ content: composition, name: 'Codex', description: 'Built-in' }),
    }
    const service = Object.create(CodexPresetEditor.prototype) as CodexPresetEditor & { agentPresets: AgentPresetsForEditor }
    service.agentPresets = fake

    const catalog = await service.catalog()
    expect(catalog).toEqual({
      presets: [{ id: 'codex-collaboration', name: 'Codex', description: 'Built-in', isDefault: true }],
      excludedCount: 1,
    })

    const doc = await service.read('codex-collaboration')
    expect(doc).toEqual({
      id: 'codex-collaboration',
      name: 'Codex',
      description: 'Built-in',
      composition,
    })

    await expect(service.read('')).rejects.toThrow('invalid-preset-id')
    await expect(service.read('broken-one')).rejects.toThrow('invalid-preset')
  })

  it('stores ephemeral per-session Pro mode flags in memory with LRU bounds', async () => {
    const root = {}
    const service = Object.create(CodexPresetEditor.prototype) as CodexPresetEditor & { toolContext: { root: object } }
    service.toolContext = { root }

    expect(await service.proModeGet('session-a')).toEqual({ enabled: false })
    expect(await service.proModeSet({ sessionId: 'session-a', enabled: true })).toEqual({ enabled: true })
    expect(await service.proModeGet('session-a')).toEqual({ enabled: true })
    expect(await service.proModeGet('session-b')).toEqual({ enabled: false })
    expect(await service.proModeSet({ sessionId: 'session-a', enabled: false })).toEqual({ enabled: false })
    expect(await service.proModeGet('session-a')).toEqual({ enabled: false })
    await expect(service.proModeGet('   ')).rejects.toThrow('invalid-session-id')
    await expect(service.proModeSet({ sessionId: '', enabled: true })).rejects.toThrow('invalid-session-id')

    const bounded = createSessionProModeStore(2)
    bounded.set('s1', true)
    bounded.set('s2', true)
    expect(bounded.get('s1')).toBe(true) // refresh s1 as MRU
    bounded.set('s3', true) // evicts s2
    expect(bounded.get('s1')).toBe(true)
    expect(bounded.get('s2')).toBe(false)
    expect(bounded.get('s3')).toBe(true)
    expect(bounded.size).toBe(2)
  })
})
