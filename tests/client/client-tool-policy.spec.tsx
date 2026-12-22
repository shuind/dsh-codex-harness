import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
const hooks = vi.hoisted(() => ({ values: [] as any[], cursor: 0, effects: [] as Array<() => unknown>, cleanups: [] as Array<() => unknown> }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState(initial: any) { const index = hooks.cursor++; if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? initial() : initial
    return [hooks.values[index], (next: any) => { hooks.values[index] = typeof next === 'function' ? next(hooks.values[index]) : next }] },
  useRef(initial: any) { const index = hooks.cursor++; return hooks.values[index] ??= { current: initial } },
  useEffect(effect: () => unknown, deps: any[]) { const index = hooks.cursor++; const previous = hooks.values[index]
    if (!previous || deps.some((value, i) => value !== previous[i])) hooks.effects.push(effect); hooks.values[index] = deps },
  useSyncExternalStore(_subscribe: unknown, read: () => unknown) { return read() },
}))
import { bindToolPolicy, resolveGptCapabilities, validateToolPolicyRules, saveToolPolicy, ToolPolicySection, ToolPolicySettingsCard, toolPolicyEn, toolPolicyZh, withToolAction } from '../../src/client/tool-policy.tsx'
import { normalizeToolAdditions, saveToolAdditions, toggleToolLibraryPreset, ToolLibraryCard, ToolLibrarySection } from '../../src/client/tool-library.tsx'
import { groupOf, humanLabels } from '../../src/client/policy-locale.ts'
import type { GptCapabilitiesState, ToolPolicyMode } from '../../src/client/tool-policy.tsx'
import { PresetDefinitionCard } from '../../src/client/preset-manager.tsx'
import { CodexSettingsTab, HelpGuideSection, RuntimeSettingsEditor, saveDesktopSettings } from '../../src/client/desktop.tsx'
import type { PresetPromptCatalog, PresetPromptName, ToolPolicyRule, PresetToolCatalog, PresetToolEntry } from '../../src/contracts/tool-policy-contract.ts'
import { effectiveToolAction } from '../../src/contracts/tool-policy-contract.ts'
import { cachePresetCatalog } from '../../src/client/preset-requests.ts'
beforeEach(() => { hooks.values = []; hooks.cursor = 0; hooks.effects = []; hooks.cleanups = [] })
function elements(tree: any, match: (node: ReactElement<any>) => boolean): ReactElement<any>[] {
  if (!tree || typeof tree !== 'object') return []
  return [...(match(tree) ? [tree] : []), ...[tree.props?.children].flat(Infinity).flatMap(child => elements(child, match))]
}
const element = (tree: any, match: (node: ReactElement<any>) => boolean) => elements(tree, match)[0]!
const labelled = (tree: any, label: string) => element(tree, node => node.props?.['aria-label'] === label)
const button = (tree: any, label: string) => element(tree, node => node.type === 'button' && node.props.children === label)
const actionGroup = (tree: any, name: string) => labelled(tree, `toolPolicyAction ${name}`)
const actionButton = (tree: any, name: string, value: string) =>
  actionGroup(tree, name) === undefined ? undefined : element(actionGroup(tree, name), node => node.type === 'button' && node.props?.['data-action'] === value)
const chosenAction = (tree: any, name: string) =>
  actionGroup(tree, name) === undefined ? undefined : elements(actionGroup(tree, name), node => node.type === 'button' && node.props?.['aria-pressed'] === true)[0]?.props['data-action']
const pickAction = (tree: any, name: string, value: string) => {
  actionButton(tree, name, value)?.props.onClick()
}
const subModeButton = (tree: any, mode: string) => element(tree, node => node.type === 'button' && node.props?.['data-submode'] === mode)
const filterButton = (tree: any, filter: string) => element(tree, node => node.type === 'button' && node.props?.['data-filter'] === filter)
const submit = (tree: any) => element(tree, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const registered: PresetToolEntry[] = [
  { name: 'read', description: 'Read file contents', conditional: false, replacements: [] },
  { name: 'write', description: 'Write a file', conditional: false, replacements: [{ action: 'codex-patch', tools: ['apply_patch'], available: true }] },
  { name: 'pwsh', description: 'Execute PowerShell', conditional: false, replacements: [] },
  { name: 'todo_write', description: 'Write a plan', conditional: false, replacements: [{ action: 'codex-plan', tools: ['update_plan'], available: true }] },
  { name: 'edit', description: 'Conditional edit', conditional: true, replacements: [{ action: 'codex-patch', tools: ['apply_patch'], available: false, reason: 'conditional' }] },
  { name: 'custom_tool', description: 'A real custom action', conditional: false, replacements: [] },
]
const inventory = (preset: string, tools = registered): PresetToolCatalog => ({ preset, registeredOnly: true, tools })
function managerFor(
  tools = vi.fn(async (id: string) => ({ ok: true, value: inventory(id) })),
  catalog?: any,
  prompts?: any,
) {
  const manager = { ready: Promise.resolve(), remote: { codexPresetEditor: { tools, catalog: catalog ?? vi.fn(), ...(prompts ? { prompts } : {}) } } }
  if (catalog === undefined) cachePresetCatalog(manager as never, { presets: ['standard', 'minimal'].map(id => ({ id, name: id, description: '', isDefault: false })), excludedCount: 0 })
  return manager
}
function editor(rules: readonly ToolPolicyRule[] = [], manager = managerFor(), gptCapabilities?: GptCapabilitiesState) {
  let snapshot = { status: 'ready', value: { rules }, base: {}, user: {}, revision: 7, writable: true }
  const mutate = vi.fn(async (ops: any[], revision?: number) => { if (revision !== snapshot.revision) return false
    snapshot = { ...snapshot, revision: snapshot.revision + 1, value: { rules: ops[0].value } }; return true })
  const form = { getSnapshot: () => snapshot, subscribe: () => () => {}, mutate }
  const props = { form, presetManager: manager, mode: 'tools', gptCapabilities, t: (key: string) => key } as any
  const render = () => { hooks.cursor = 0; const tree = ToolPolicySettingsCard(props)
    hooks.effects.splice(0).forEach(effect => { const cleanup = effect(); if (typeof cleanup === 'function') hooks.cleanups.push(cleanup as () => unknown) }); return tree }
  return { form, mutate, manager, render, mode: (mode: ToolPolicyMode) => { props.mode = mode; return render() }, snapshot: (patch: Partial<typeof snapshot>) => { snapshot = { ...snapshot, ...patch } },
    ready: async () => { render(); await settle(); return render() }, dispose: () => hooks.cleanups.splice(0).reverse().forEach(cleanup => cleanup()) }
}
async function navigate(ui: ReturnType<typeof editor>, id: string) {
  const tree = ui.render(); labelled(tree, 'toolPolicyPresetChoice').props.onChange({ target: { value: id } }); ui.render(); await settle(); return ui.render()
}
const saved = (ui: ReturnType<typeof editor>, call = 0) => ui.mutate.mock.calls[call]![0]![0].value as ToolPolicyRule[]

describe('target-scoped tool plans', () => {
  it('uses unified segmented actions, inline search/filters, and open DSH groups', async () => {
    const ui = editor(); const tree = await ui.ready()
    expect(element(tree, node => node.props?.['data-tool-group'] === 'command').props.open).toBe(true)
    expect(element(tree, node => node.props?.['data-tool-group'] === 'file').props.open).toBe(true)
    expect(element(tree, node => node.props?.['data-tool-group'] === 'other').props.open).toBe(true)
    expect(element(tree, node => node.type === 'span' && node.props.children === 'toolLabelRead')).toBeDefined()
    expect(element(tree, node => node.type === 'code' && node.props.children === 'read')).toBeDefined()
    expect(labelled(tree, 'toolPolicySearch')).toBeDefined(); expect(labelled(tree, 'toolPolicyAllow 0')).toBeUndefined()
    expect(button(tree, 'toolPolicySave').props.disabled).toBe(true); expect(ui.mutate).not.toHaveBeenCalled()
  })

  it('changes only one tool via 1-click pills and removes a redundant new rule', async () => {
    const ui = editor(); let tree = await ui.ready()
    expect(actionButton(tree, 'todo_write', 'codex-plan')?.props.title).toBe('update_plan')
    pickAction(tree, 'todo_write', 'codex-plan'); tree = ui.render()
    expect(chosenAction(tree, 'pwsh')).toBe('keep'); expect(chosenAction(tree, 'read')).toBe('keep')
    submit(tree); await settle(); expect(saved(ui)).toEqual([{ preset: 'standard', replacePlan: false, tools: [{ name: 'todo_write', action: 'codex-plan' }] }])
    tree = await navigate(ui, 'minimal'); pickAction(tree, 'read', 'hide'); tree = ui.render()
    pickAction(tree, 'read', 'keep'); tree = ui.render(); submit(tree); await settle()
    expect(saved(ui, 1)).toEqual(saved(ui))
  })

  it('saves only the current preset and safely rebases the other unchanged target after its own save', async () => {
    const untouched: ToolPolicyRule = { preset: 'unknown', allow: [], deny: [' original '], tools: [{ name: 'future', action: 'keep' }] }
    const ui = editor([untouched]); let tree = await ui.ready(); pickAction(tree, 'read', 'hide')
    tree = await navigate(ui, 'minimal'); pickAction(tree, 'todo_write', 'codex-plan')
    tree = await navigate(ui, 'standard'); submit(tree); await settle()
    expect(saved(ui)).toEqual([untouched, { preset: 'standard', replacePlan: false, tools: [{ name: 'read', action: 'hide' }] }])
    expect(ui.mutate.mock.calls[0]![1]).toBe(7)
    tree = await navigate(ui, 'minimal'); expect(chosenAction(tree, 'todo_write')).toBe('codex-plan'); submit(tree); await settle()
    expect(saved(ui, 1)).toHaveLength(3); expect(saved(ui, 1)[0]).toEqual(untouched); expect(ui.mutate.mock.calls[1]![1]).toBe(8)
    pickAction(tree, 'write', 'codex-patch'); tree = ui.render(); submit(tree); await settle()
    expect(saved(ui, 2).find(r => r.preset === 'minimal')?.tools).toEqual([
      { name: 'todo_write', action: 'codex-plan' },
      { name: 'write', action: 'codex-patch' },
    ])
  })

  it.each([true, false])('keeps another selected preset during a pending tool save, with target-labelled status (%s)', async accepted => {
    const ui = editor([{ preset: 'standard', replacePlan: false, tools: [{ name: 'read', action: 'hide' }] }]); let tree = await ui.ready()
    pickAction(tree, 'write', 'hide'); tree = ui.render(); let finish!: () => void
    ui.mutate.mockImplementationOnce((ops: any[]) => new Promise<boolean>(resolve => { finish = () => {
      if (accepted) ui.snapshot({ revision: 8, value: { rules: ops[0].value } }); resolve(accepted)
    } }))
    submit(tree); tree = await navigate(ui, 'minimal'); finish(); await settle(); tree = ui.render()
    expect(labelled(tree, 'toolPolicyPresetChoice').props.value).toBe('minimal')
    const status = element(tree, node => node.props?.role === (accepted ? 'status' : 'alert'))
    expect(status.props.children).toContain('standard:')
  })

  it('summarizes only this draft’s tool changes and preserves preset context across YAML sub-view', async () => {
    const ui = editor([{ preset: 'standard', replacePlan: false, tools: [{ name: 'read', action: 'hide' }] }]); let tree = await ui.ready()
    pickAction(tree, 'write', 'hide'); tree = ui.render()
    const summary = JSON.stringify(labelled(tree, 'toolPolicyDraftSummary').props.children)
    expect(summary).toContain('write'); expect(summary).not.toContain('(read)')
    button(tree, 'toolPolicyDiscard').props.onClick(); tree = await navigate(ui, 'minimal')
    for (const tool of registered) { pickAction(tree, tool.name, 'hide'); tree = ui.render() }
    expect(JSON.stringify(labelled(tree, 'toolPolicyDraftSummary').props.children)).toContain('(+2)')
    const definition = ui.mode('definition')
    expect(labelled(definition, 'toolPolicyPresetChoice').props.value).toBe('minimal')
    expect(element(definition, node => node.type === PresetDefinitionCard).props.id).toBe('minimal')
  })

  it('discards only this target and keeps drafts through inactive/runtime and prompts sub-views', async () => {
    const ui = editor(); let tree = await ui.ready(); pickAction(tree, 'read', 'hide')
    tree = await navigate(ui, 'minimal'); pickAction(tree, 'write', 'hide')
    expect(ui.mode('inactive')).toBeNull(); tree = ui.mode('tools'); expect(chosenAction(tree, 'write')).toBe('hide')
    button(tree, 'toolPolicyDiscard').props.onClick(); tree = ui.render(); expect(chosenAction(tree, 'write')).toBe('keep')
    tree = await navigate(ui, 'standard'); expect(chosenAction(tree, 'read')).toBe('hide'); expect(ui.mutate).not.toHaveBeenCalled()
  })

  it('preserves legacy fields and unknown choices when editing and restoring an ordinary tool', async () => {
    const original: ToolPolicyRule = { preset: 'standard', allow: ['pwsh'], deny: ['read'], replacePlan: true, tools: [{ name: 'future', action: 'hide' }] }
    const ui = editor([original]); let tree = await ui.ready(); expect(chosenAction(tree, 'read')).toBe('hide')
    pickAction(tree, 'read', 'keep'); tree = ui.render(); submit(tree); await settle()
    expect(saved(ui)[0]).toEqual({ ...original, tools: [...original.tools!, { name: 'read', action: 'keep' }] })
    labelled(tree, 'toolPolicyRestoreChoice read').props.onClick()
    tree = ui.render(); submit(tree); await settle()
    expect(saved(ui, 1)[0]).toEqual(original)
  })

  it('suppresses noisy conditional pills on codexTool entries while keeping non-codex conditional labels', async () => {
    const tools: PresetToolEntry[] = [
      { name: 'apply_patch', description: 'Patch', conditional: false, replacements: [], codexTool: { capability: 'patchToolEnabled', presetEnabled: true } },
      { name: 'update_plan', description: 'Plan', conditional: true, replacements: [], codexTool: { capability: 'planToolEnabled', presetEnabled: false } },
      { name: 'plan_override', description: 'Plan override', conditional: false, replacements: [], codexTool: { capability: 'planToolEnabled', presetEnabled: true, presetOverridesLegacy: true } },
      { name: 'bash', description: 'Conditional shell', conditional: true, replacements: [] },
    ]
    const manager = managerFor(vi.fn(async id => ({ ok: true, value: { ...inventory(id, tools), legacyCapabilities: { patchToolEnabled: false, planToolEnabled: false } } })))
    const ui = editor([], manager); let tree = await ui.ready()
    expect(chosenAction(tree, 'apply_patch')).toBe('hide'); expect(chosenAction(tree, 'plan_override')).toBe('keep')
    const planRow = element(tree, node => node.props?.['data-tool-name'] === 'update_plan')
    expect(elements(planRow, node => node.type === 'span' && node.props.children === 'toolPolicyPresetDisabled')).toHaveLength(1)
    expect(elements(planRow, node => node.type === 'span' && node.props.children === 'toolPolicyConditional')).toHaveLength(0)
    const bashRow = element(tree, node => node.props?.['data-tool-name'] === 'bash')
    expect(elements(bashRow, node => node.type === 'span' && node.props.children === 'toolPolicyConditional')).toHaveLength(1)
    pickAction(tree, 'apply_patch', 'keep'); tree = ui.render(); submit(tree); await settle()
    expect(saved(ui)[0]?.tools).toEqual([{ name: 'apply_patch', action: 'keep' }])
  })

  it('filters inline in unified tools view without inventing invalid replacements', async () => {
    const ui = editor(); let tree = await ui.ready()
    expect(actionButton(tree, 'write', 'codex-plan')).toBeUndefined()
    expect(actionButton(tree, 'edit', 'codex-patch')?.props.disabled).toBe(true)
    expect(button(tree, 'toolPolicySave').props.disabled).toBe(true)
    labelled(tree, 'toolPolicySearch').props.onChange({ target: { value: 'PowerShell' } }); tree = ui.render()
    expect(elements(tree, node => node.props?.['data-tool-name'] !== undefined).map(node => node.props['data-tool-name'])).toEqual(['pwsh'])
    filterButton(tree, 'modified').props.onClick(); tree = ui.render(); expect(actionGroup(tree, 'pwsh')).toBeUndefined()
    expect(ui.mutate).not.toHaveBeenCalled()
  })

  it('keeps stale choices and unrelated legacy targets intact across current-target changes', async () => {
    const original: ToolPolicyRule = { preset: 'standard', allow: [], deny: ['future_block'], tools: [{ name: 'old_tool', action: 'codex-plan' }] }
    const other: ToolPolicyRule = { preset: 'unknown-preset', replacePlan: true, tools: [{ name: 'another_future_tool', action: 'keep' }] }
    const ui = editor([original, other]); let tree = await ui.ready()
    pickAction(tree, 'read', 'keep'); tree = ui.render(); submit(tree); await settle()
    expect(saved(ui)).toEqual([{ ...original, tools: [...original.tools!, { name: 'read', action: 'keep' }] }, other])
    labelled(tree, 'toolPolicyRestoreChoice read').props.onClick(); tree = ui.render(); submit(tree); await settle()
    expect(saved(ui, 1)).toEqual([original, other])
  })

  it('keeps ordinary empty/duplicate ID validation without a configuration repair UI', async () => {
    expect(validateToolPolicyRules([{ preset: '' }])).toBe('toolPolicyInvalidPreset')
    expect(validateToolPolicyRules([{ preset: 'standard' }, { preset: ' standard ' }])).toBe('toolPolicyDuplicatePreset')
    const rules: ToolPolicyRule[] = [{ preset: 'standard', tools: [{ name: 'read', action: 'hide' }] }, { preset: 'standard', tools: [{ name: 'write', action: 'hide' }] }]
    const ui = editor(rules); const tree = await ui.ready()
    expect(actionGroup(tree, 'read')).toBeUndefined(); expect(button(tree, 'toolPolicySave').props.disabled).toBe(true)
    expect(element(tree, node => node.type === 'input')).toBeUndefined()
    submit(tree); await settle(); expect(ui.mutate).not.toHaveBeenCalled(); expect(ui.form.getSnapshot().value.rules).toEqual(rules)
  })

  it('retains drafts after refusal/transport and never rebases an external revision silently', async () => {
    const ui = editor(); let tree = await ui.ready(); pickAction(tree, 'read', 'hide')
    ui.mutate.mockResolvedValueOnce(false); tree = ui.render(); submit(tree); await settle(); expect(chosenAction(ui.render(), 'read')).toBe('hide')
    tree = await navigate(ui, 'minimal'); pickAction(tree, 'todo_write', 'codex-plan')
    ui.snapshot({ revision: 8, value: { rules: [{ preset: 'standard', deny: ['remote'] }] } }); tree = await navigate(ui, 'standard'); submit(tree); await settle()
    expect(ui.mutate).toHaveBeenCalledOnce(); expect(element(ui.render(), node => node.props?.role === 'alert').props.children).toContain('toolPolicyRefused')
    button(ui.render(), 'toolPolicyDiscard').props.onClick(); tree = ui.render(); pickAction(tree, 'read', 'hide')
    ui.mutate.mockRejectedValueOnce(new Error('offline')); tree = ui.render(); submit(tree); await settle()
    expect(ui.mutate.mock.calls[1]![1]).toBe(8); expect(chosenAction(ui.render(), 'read')).toBe('hide')
    tree = await navigate(ui, 'minimal'); expect(chosenAction(tree, 'todo_write')).toBe('codex-plan'); submit(tree); await settle(); expect(ui.mutate).toHaveBeenCalledTimes(2)
  })

  it('rejects late A responses after selecting B, and does not write after disposal', async () => {
    const pending = new Map<string, (value: any) => void>(); const tools = vi.fn((id: string) => new Promise<any>(resolve => pending.set(id, resolve)))
    const ui = editor([], managerFor(tools)); ui.render(); await settle(); await navigate(ui, 'minimal')
    pending.get('minimal')!({ ok: true, value: inventory('minimal', [{ name: 'B', description: 'B', conditional: false, replacements: [] }]) }); await settle()
    pending.get('standard')!({ ok: true, value: inventory('standard', [{ name: 'A', description: 'A', conditional: false, replacements: [] }]) }); await settle()
    let tree = ui.render(); expect(actionGroup(tree, 'B')).toBeDefined(); expect(actionGroup(tree, 'A')).toBeUndefined()
    button(tree, 'toolPolicyToolsRefresh').props.onClick(); ui.dispose(); pending.get('minimal')!({ ok: true, value: inventory('minimal', []) }); await settle(); expect(ui.mutate).not.toHaveBeenCalled()
  })

  it('preserves saved data on inventory failure and makes unsupported namespaces/readonly safe', async () => {
    const rules: ToolPolicyRule[] = [{ preset: 'standard', allow: [], tools: [{ name: 'saved', action: 'hide' }] }]
    const ui = editor(rules, managerFor(vi.fn(async () => { throw new Error('offline') })))
    let tree = await ui.ready(); expect(element(tree, node => node.props?.role === 'table')).toBeUndefined()
    expect(ui.form.getSnapshot().value.rules).toEqual(rules)
    expect(element(tree, node => node.props?.role === 'status' && node.props.children === 'toolPolicyToolsFailed')).toBeDefined()
    ui.snapshot({ writable: false }); tree = ui.render()
    expect(element(tree, node => node.type === 'fieldset').props.disabled).toBe(true); submit(tree); expect(ui.mutate).not.toHaveBeenCalled()
    ui.snapshot({ status: 'unavailable' }); expect(ui.render()).toBeNull()
  })

  it('still selects saved IDs and preserves their legacy/unknown data when the catalog fails', async () => {
    const catalog = vi.fn(async () => { throw new Error('offline') }); const tools = vi.fn(async id => ({ ok: true, value: inventory(id) }))
    const original: ToolPolicyRule = { preset: 'saved-custom-id', deny: ['future_tool'], replacePlan: false, tools: [{ name: 'unknown', action: 'hide' }] }
    const ui = editor([original], managerFor(tools, catalog)); let tree = await ui.ready()
    expect(labelled(tree, 'toolPolicyPresetChoice').props.value).toBe('saved-custom-id')
    expect(tools).toHaveBeenCalledWith('saved-custom-id'); pickAction(tree, 'read', 'hide'); tree = ui.render(); submit(tree); await settle()
    expect(saved(ui)[0]).toEqual({ ...original, tools: [...original.tools!, { name: 'read', action: 'hide' }] }); expect(catalog).toHaveBeenCalledOnce()
  })

  it('uses matching locales, exact baseline overrides, and localized annotations for official and MCP tools', async () => {
    expect(Object.keys(toolPolicyEn).sort()).toEqual(Object.keys(toolPolicyZh).sort())
    const context = { legacyCapabilities: { patchToolEnabled: false }, codexTool: { capability: 'patchToolEnabled' as const, presetEnabled: true } }
    const next = withToolAction({ preset: 'standard', replacePlan: false }, 'apply_patch', 'keep', context)
    expect(next.tools).toEqual([{ name: 'apply_patch', action: 'keep' }]); expect(effectiveToolAction(next, 'apply_patch', context)).toBe('keep')

    const tools: PresetToolEntry[] = [
      { name: 'job_list', description: 'List your background jobs (running and finished) with their ids, kinds, and statuses.', conditional: false, replacements: [] },
      { name: 'list_subagent_models', description: 'Inspect subagent models without changing the current Agent.', conditional: false, replacements: [] },
      { name: 'schedule_create', description: 'Create a recurring or one-shot schedule.', conditional: false, replacements: [] },
      { name: 'mcp__github__list_issues', description: 'List repository issues from GitHub', conditional: false, replacements: [] },
    ]
    const ui = editor([], managerFor(vi.fn(async id => ({ ok: true, value: inventory(id, tools) }))))
    const tree = await ui.ready()
    const labels = elements(tree, node => node.props?.className === 'codex-tool-policy-description').map(node => node.props.children)
    expect(labels).toEqual([
      'toolLabelJobList',
      'toolLabelSubagentModels',
      'toolLabelScheduleCreate',
      'toolLabelMcpDynamic (github · list_issues)',
    ])
  })

  it('supports deferring unconditional tools, respects defaultDeferred baselines, and guards conditional or activate_tools collisions', async () => {
    const tools: PresetToolEntry[] = [
      { name: 'read', description: 'Read files', conditional: false, replacements: [] },
      { name: 'bash', description: 'Conditional shell', conditional: true, replacements: [] },
      { name: 'workflow', description: 'Run workflow', conditional: false, defaultDeferred: true, replacements: [] },
    ]
    const ui = editor([], managerFor(vi.fn(async id => ({ ok: true, value: inventory(id, tools) }))))
    let tree = await ui.ready()

    expect(actionButton(tree, 'bash', 'defer')?.props.disabled).toBe(true)
    expect(actionButton(tree, 'read', 'defer')?.props.disabled).toBe(false)
    expect(chosenAction(tree, 'workflow')).toBe('defer')

    pickAction(tree, 'read', 'defer')
    pickAction(tree, 'workflow', 'keep')
    tree = ui.render(); submit(tree); await settle()
    expect(saved(ui)).toEqual([{
      preset: 'standard',
      replacePlan: false,
      tools: [{ name: 'read', action: 'defer' }, { name: 'workflow', action: 'keep' }],
    }])

    const colliding = editor([], managerFor(vi.fn(async id => ({
      ok: true,
      value: inventory(id, [...tools, { name: 'activate_tools', description: 'Collision', conditional: false, replacements: [] }]),
    }))))
    const collidingTree = await colliding.ready()
    expect(actionButton(collidingTree, 'read', 'defer')?.props.disabled).toBe(true)
  })
})

describe('policy form binding', () => {
  it('does not read unserved namespaces and disposes availability', () => {
    const ui = editor(); let register: (() => () => void) | undefined; let cleanup: (() => void) | undefined; const get = vi.fn(() => ui.form); const stop = vi.fn()
    const binding = bindToolPolicy({ effect: (setup: () => () => void) => { cleanup = setup(); return cleanup } } as never, {
      get, whileServed: (_ns: string[], setup: () => () => void) => { register = setup; return stop },
    } as never)
    expect(ToolPolicySection({ binding, t: (key: string) => key } as any)).toBeNull(); expect(get).not.toHaveBeenCalled(); const off = register!()
    expect(binding.getSnapshot()).toBe(ui.form); off(); expect(binding.getSnapshot()).toBeUndefined(); cleanup!(); expect(stop).toHaveBeenCalledOnce()
  })
  it('sends one rules array and the exact fence', async () => {
    const ui = editor(); const rules: ToolPolicyRule[] = [{ preset: 'standard', allow: [], tools: [{ name: 'read', action: 'keep' }] }]
    await saveToolPolicy(ui.form as never, rules, 7); expect(ui.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['rules'], value: rules }], 7)
  })
})

describe('prompt overrides, runtime settings, and read-only preset definition viewer', () => {
  it('loads prompts lazily via sub-view pill, saves prompt and tool edits in one draft, and guards readonly', async () => {
    const prefix: PresetPromptName = 'deployment:persona-prefix'
    const promptCatalog = (preset: string): PresetPromptCatalog => ({
      preset,
      sections: [
        { name: prefix, label: 'Persona', text: `${preset} native persona`, editable: true, order: -10, complete: true, interpolate: true },
        { name: 'native:dynamic', label: 'Dynamic', text: 'Dynamic text', editable: false, reason: 'dynamic' },
      ],
    })
    const prompts = vi.fn(async (id: string) => ({ ok: true as const, value: promptCatalog(id) }))
    const ui = editor([], managerFor(undefined, undefined, prompts))
    let tree = ui.render(); await settle()
    expect(prompts).not.toHaveBeenCalled()

    subModeButton(tree, 'prompts').props.onClick(); tree = ui.render(); await settle(); tree = ui.render()
    expect(prompts).toHaveBeenCalledWith('standard')
    expect(labelled(tree, `settingsPresetPrompts ${prefix}`).props.value).toBe('standard native persona')
    expect(labelled(tree, 'settingsPresetPrompts native:dynamic')).toBeUndefined()

    labelled(tree, `settingsPresetPrompts ${prefix}`).props.onChange({ target: { value: '' } })
    subModeButton(tree, 'tools').props.onClick(); tree = ui.render()
    pickAction(tree, 'read', 'hide')
    tree = ui.render(); submit(tree); await settle()
    expect(saved(ui)).toEqual([{
      preset: 'standard', replacePlan: false,
      tools: [{ name: 'read', action: 'hide' }],
      promptOverrides: [{ name: prefix, text: '' }],
    }])

    tree = ui.mode('prompts'); await settle(); tree = ui.render()
    labelled(tree, `presetPromptRestore ${prefix}`).props.onClick()
    tree = ui.render(); submit(tree); await settle()
    expect(saved(ui, 1)[0]).toEqual({ preset: 'standard', replacePlan: false, tools: [{ name: 'read', action: 'hide' }] })

    ui.snapshot({ writable: false })
    tree = ui.render()
    expect(labelled(tree, `settingsPresetPrompts ${prefix}`).props.disabled).toBe(true)
  })

  it('mutes removable prompt sections, shows runtime contexts, and saves disabledPromptSections', async () => {
    const promptCatalog: PresetPromptCatalog = {
      preset: 'standard',
      sections: [
        { name: 'deployment:persona-prefix', label: 'Persona', text: 'P', editable: true, order: 0, complete: false, interpolate: true },
        { name: 'harness:identity', label: 'harness:identity', text: 'You are an AI agent.', editable: false, kind: 'section', removable: true },
        { name: 'working-directory:current', label: 'Working directory', text: 'Current working directory: /tmp', editable: false, kind: 'context', removable: true },
      ],
      toolSummary: { count: 1, schemaChars: 120 },
    }
    const prompts = vi.fn(async () => ({ ok: true as const, value: promptCatalog }))
    const ui = editor([], managerFor(undefined, undefined, prompts))
    let tree = ui.render(); await settle()
    subModeButton(tree, 'prompts').props.onClick(); tree = ui.render(); await settle(); tree = ui.render()
    const contextGroup = element(tree, node => node.props?.['data-prompt-group'] === 'contexts')
    expect(contextGroup).toBeDefined()
    const muteGroup = labelled(tree, 'presetPromptMute harness:identity')
    expect(muteGroup).toBeDefined()
    const muteBtn = element(muteGroup, node => node.type === 'button' && node.props?.['data-action'] === 'hide')
    muteBtn.props.onClick()
    const ctxMuteGroup = labelled(tree, 'presetPromptMute working-directory:current')
    expect(ctxMuteGroup).toBeDefined()
    const ctxMuteBtn = element(ctxMuteGroup, node => node.type === 'button' && node.props?.['data-action'] === 'hide')
    ctxMuteBtn.props.onClick()
    tree = ui.render(); submit(tree); await settle()
    expect(saved(ui)).toEqual([{
      preset: 'standard', replacePlan: false,
      disabledPromptSections: ['harness:identity', 'working-directory:current'],
    }])
  })

  it('reads one fixed read-only preset definition without write actions and navigates settings pages', async () => {
    const read = vi.fn(async (id: string) => ({ ok: true as const, value: { id, name: id, description: 'desc', composition: `definition:${id}` } }))
    const props = { presetManager: { ready: Promise.resolve(), remote: { codexPresetEditor: { read } } }, id: 'standard', t: (key: string) => key } as any
    const renderCard = () => { hooks.cursor = 0; const tree = PresetDefinitionCard(props); hooks.effects.splice(0).forEach(effect => effect()); return tree }
    renderCard(); await settle()
    let cardTree = renderCard()
    expect(element(cardTree, node => node.type === 'pre').props.children).toBe('definition:standard')
    expect(button(cardTree, 'pmSave')).toBeUndefined()
    props.id = 'minimal'; renderCard(); await settle()
    cardTree = renderCard()
    expect(element(cardTree, node => node.type === 'pre').props.children).toBe('definition:minimal')
    expect(read.mock.calls.map(call => call[0])).toEqual(['standard', 'minimal'])

    hooks.values = []; hooks.cursor = 0; hooks.effects = []
    const mutate = vi.fn(async () => true)
    const runtimeProps = { active: true, t: (key: string) => key,
      useSettings: (select: (v: unknown) => unknown) => select({ status: 'ready', writable: true, revision: 3, value: { contextWindow: 96000 }, base: {} }),
      saveSettings: (edits: Record<string, unknown>, revision?: number) => saveDesktopSettings({ mutate }, edits, revision),
    } as any
    hooks.cursor = 0
    let tabTree = CodexSettingsTab({ t: (key: string) => key, toolPolicy: {}, presetManager: {} } as any)
    const navButtons = elements(element(tabTree, node => node.type === 'nav'), node => node.type === 'button').map(node => node.props.children)
    expect(navButtons).toEqual(['settingsToolsPage', 'settingsLibraryPage', 'settingsRuntimePage', 'settingsHelpPage'])
    expect(element(tabTree, node => node.type === ToolPolicySection).props.mode).toBe('tools')
    expect(element(tabTree, node => node.type === ToolLibrarySection).props.active).toBe(false)
    button(tabTree, 'settingsLibraryPage').props.onClick(); hooks.cursor = 0
    tabTree = CodexSettingsTab({ t: (key: string) => key, toolPolicy: {}, presetManager: {} } as any)
    expect(element(tabTree, node => node.type === ToolLibrarySection).props.active).toBe(true)
    expect(element(tabTree, node => node.type === ToolPolicySection).props.mode).toBe('inactive')
    button(tabTree, 'settingsRuntimePage').props.onClick(); hooks.cursor = 0
    tabTree = CodexSettingsTab({ t: (key: string) => key, toolPolicy: {}, presetManager: {} } as any)
    expect(element(tabTree, node => node.type === RuntimeSettingsEditor).props.active).toBe(true)
    expect(element(tabTree, node => node.type === ToolPolicySection).props.mode).toBe('inactive')
    button(tabTree, 'settingsHelpPage').props.onClick(); hooks.cursor = 0
    tabTree = CodexSettingsTab({ t: (key: string) => key, toolPolicy: {}, presetManager: {} } as any)
    expect(element(tabTree, node => node.type === HelpGuideSection).props.active).toBe(true)
    expect(element(tabTree, node => node.type === RuntimeSettingsEditor).props.active).toBe(false)

    hooks.values = []; hooks.cursor = 0
    const rt = RuntimeSettingsEditor(runtimeProps)
    const walk = (node: any): any[] => node == null || typeof node !== 'object' ? []
      : Array.isArray(node) ? node.flatMap(walk)
        : [node, ...walk(node.props?.children)]
    expect(walk(rt).some(node => node.type === 'input' && node.props?.type === 'number')).toBe(false)
    expect(walk(rt).some(node => node.type === 'form')).toBe(false)
    element(rt, node => node.type === 'input' && node.props['aria-label'] === 'fast').props.onChange({ target: { checked: true } })
    await settle()
    expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['fast'], value: true }], 3)
  })

  it('keeps web_search and codex_connect_image_generate under Web & extensions with source badges and no fake GPT group', async () => {
    const gptTools: PresetToolEntry[] = [
      ...registered,
      { name: 'web_search', description: 'Search the web', conditional: false, replacements: [] },
      { name: 'codex_connect_image_generate', description: 'Generate or edit images', conditional: false, replacements: [] },
    ]
    const caps = resolveGptCapabilities(
      { hostedWebSearchEnabled: true, remoteCompactionEnabled: true },
      {
        status: 'ready',
        writable: true,
        searchEnabled: true,
        searchModel: 'gpt-6.2-sol',
        imageGenerationEnabled: true,
        imageModelHint: 'gpt-image-2.6-sunburst',
      },
    )
    const ui = editor([], managerFor(vi.fn(async (id: string) => ({ ok: true, value: inventory(id, gptTools) }))), caps)
    const tree = await ui.ready()
    expect(element(tree, node => node.props?.['data-tool-group'] === 'gpt')).toBeUndefined()
    const otherGroup = element(tree, node => node.props?.['data-tool-group'] === 'other')
    expect(element(otherGroup, node => node.props?.['data-tool-name'] === 'web_search')).toBeDefined()
    expect(element(otherGroup, node => node.props?.['data-tool-name'] === 'codex_connect_image_generate')).toBeDefined()
    expect(element(otherGroup, node => node.props?.['data-tone'] === 'gpt' && node.props.children === 'toolPolicyGptDualSearch')).toBeDefined()
    expect(element(otherGroup, node => node.props?.['data-tone'] === 'gpt' && node.props.children === 'toolPolicyGptCodexSearch · GPT-Image-2.6 Sunburst')).toBeDefined()

    hooks.values = []; hooks.cursor = 0; hooks.effects = []
    const uiCodexOnlySearch = editor(
      [],
      managerFor(vi.fn(async (id: string) => ({ ok: true, value: inventory(id, gptTools) }))),
      resolveGptCapabilities(
        { hostedWebSearchEnabled: false, remoteCompactionEnabled: true },
        { status: 'ready', writable: true, searchEnabled: true, imageGenerationEnabled: true, imageModelHint: '' },
      ),
    )
    const treeCodexOnlySearch = await uiCodexOnlySearch.ready()
    expect(element(treeCodexOnlySearch, node => node.props?.['data-tool-group'] === 'gpt')).toBeUndefined()
    expect(element(treeCodexOnlySearch, node => node.props?.['data-tone'] === 'gpt' && node.props.children === 'toolPolicyGptCodexSearch')).toBeDefined()
    expect(element(treeCodexOnlySearch, node => node.props?.['data-tone'] === 'gpt' && node.props.children === 'toolPolicyGptCodexSearch · GPT-Image-2.6 Sunburst')).toBeDefined()

    hooks.values = []; hooks.cursor = 0; hooks.effects = []
    const uiImage2 = editor(
      [],
      managerFor(vi.fn(async (id: string) => ({ ok: true, value: inventory(id, gptTools) }))),
      resolveGptCapabilities(
        { hostedWebSearchEnabled: true, remoteCompactionEnabled: true },
        { status: 'ready', writable: true, imageGenerationEnabled: true, imageModelHint: 'gpt-image-2' },
      ),
    )
    const treeImage2 = await uiImage2.ready()
    expect(element(treeImage2, node => node.props?.['data-tone'] === 'gpt' && node.props.children === 'toolPolicyGptCodexSearch · GPT-Image-2')).toBeDefined()

    hooks.values = []; hooks.cursor = 0; hooks.effects = []
    const nonGptTools: PresetToolEntry[] = [
      ...registered,
      { name: 'web_search', description: 'Search the web', conditional: false, replacements: [] },
    ]
    const offCaps = resolveGptCapabilities(
      { hostedWebSearchEnabled: false, remoteCompactionEnabled: false },
      { status: 'ready', writable: true, searchEnabled: false, nativeCompaction: false, imageGenerationEnabled: false },
    )
    const uiOff = editor([], managerFor(vi.fn(async (id: string) => ({ ok: true, value: inventory(id, nonGptTools) }))), offCaps)
    const treeOff = await uiOff.ready()
    expect(element(treeOff, node => node.props?.['data-tool-group'] === 'gpt')).toBeUndefined()
    const offOtherGroup = element(treeOff, node => node.props?.['data-tool-group'] === 'other')
    expect(element(offOtherGroup, node => node.props?.['data-tool-name'] === 'web_search')).toBeDefined()
    expect(element(offOtherGroup, node => node.props?.['data-tone'] === 'gpt')).toBeUndefined()
  })

  it('toggles global Codex Connect capability registrations inside Global settings and reports unavailable or failed states cleanly', async () => {
    const setSearchEnabled = vi.fn(async () => {})
    const setImageGenerationEnabled = vi.fn(async () => {})
    const onImageRegistrationChanged = vi.fn()
    const connectScope = {
      getSnapshot: () => ({ status: 'ready', writable: true, searchEnabled: true, searchModel: 'gpt-5.6-sol', imageGenerationEnabled: false, imageModelHint: '' }),
      subscribe: () => () => {},
      setModelOverride: async () => {},
      setSearchEnabled,
      setImageGenerationEnabled,
    }
    const renderGlobal = (patch: Record<string, unknown> = {}) => {
      hooks.cursor = 0
      return RuntimeSettingsEditor({
        active: true,
        useSettings: (select: (v: unknown) => unknown) => select({ status: 'ready', writable: true, revision: 3, value: { hostedWebSearchEnabled: false, remoteCompactionEnabled: true }, base: {} }),
        saveSettings: async () => {},
        connectScope,
        connectSnapshot: connectScope.getSnapshot(),
        onImageRegistrationChanged,
        t: (key: string) => key,
        ...patch,
      } as any)
    }

    let tree = renderGlobal()
    expect(element(tree, node => node.props?.['data-global-capability'] === 'web_search')).toBeDefined()
    expect(element(tree, node => node.props?.['data-global-capability'] === 'codex_connect_image_generate')).toBeDefined()
    expect(element(tree, node => node.type === 'span' && node.props.children === 'capabilitySearchNoteAll')).toBeDefined()
    labelled(tree, 'capabilitySearchTitle').props.onChange({ target: { checked: false } })
    await settle()
    expect(setSearchEnabled).toHaveBeenCalledWith(false)
    expect(onImageRegistrationChanged).not.toHaveBeenCalled()

    tree = renderGlobal()
    labelled(tree, 'capabilityImageTitle').props.onChange({ target: { checked: true } })
    await settle()
    expect(setImageGenerationEnabled).toHaveBeenCalledWith(true)
    expect(onImageRegistrationChanged).toHaveBeenCalledOnce()

    hooks.values = []; hooks.cursor = 0
    const unavailableTree = renderGlobal({ connectScope: undefined, connectSnapshot: { status: 'unavailable', writable: false } })
    const collapsed = element(unavailableTree, node => node.type === 'details' && node.props?.['data-collapsed'] === 'true')
    expect(collapsed).toBeDefined()
    expect(element(unavailableTree, node => node.type === 'span' && node.props.children === 'capabilitiesConnectCollapsedTitle')).toBeDefined()
    expect(elements(unavailableTree, node => node.type === 'span' && node.props.children === 'capabilityUnavailable')).toHaveLength(0)
    expect(elements(unavailableTree, node => node.props?.['data-global-capability'] !== undefined)).toHaveLength(0)

    hooks.values = []; hooks.cursor = 0
    setSearchEnabled.mockRejectedValueOnce(new Error('rejected'))
    const failingTree = renderGlobal()
    labelled(failingTree, 'capabilitySearchTitle').props.onChange({ target: { checked: false } })
    await settle()
    const errorTree = renderGlobal()
    expect(element(errorTree, node => node.props?.role === 'alert').props.children).toBe('capabilityWriteFailed')
  })

  it('defaults the preset picker to the host default preset and follows default changes on reactivation', async () => {
    let activeDefault = 'freehand'
    const catalog = vi.fn(async () => ({
      ok: true,
      value: {
        presets: [
          { id: 'standard', name: 'standard', description: '', isDefault: activeDefault === 'standard' },
          { id: 'codex-hybrid', name: 'Codex 混合模式', description: '', isDefault: activeDefault === 'codex-hybrid' },
          { id: 'freehand', name: 'Freehand 极简模式', description: '', isDefault: activeDefault === 'freehand' },
        ],
        excludedCount: 0,
      },
    }))
    const tools = vi.fn(async (id: string) => ({ ok: true, value: inventory(id) }))
    const manager = managerFor(tools, catalog)
    const ui = editor([], manager)

    // Initial load selects the default preset (`freehand`), not `ids[0]` (`standard`).
    let tree = await ui.ready()
    const select = labelled(tree, 'toolPolicyPresetChoice')
    expect(select.props.value).toBe('freehand')
    const defaultOption = element(tree, node => node.type === 'option' && node.props?.['data-preset-id'] === 'freehand')
    expect(JSON.stringify(defaultOption.props.children)).toContain('toolPolicyDefaultPresetBadge')

    // Host default preset changes while panel is inactive; reactivating silently refreshes and follows it.
    activeDefault = 'codex-hybrid'
    expect(ui.mode('inactive')).toBeNull()
    ui.mode('tools')
    await settle()
    tree = ui.render()
    expect(labelled(tree, 'toolPolicyPresetChoice').props.value).toBe('codex-hybrid')

    // Once the user explicitly chooses a preset, subsequent reactivations keep their explicit choice.
    tree = await navigate(ui, 'standard')
    activeDefault = 'freehand'
    expect(ui.mode('inactive')).toBeNull()
    ui.mode('tools')
    await settle()
    tree = ui.render()
    expect(labelled(tree, 'toolPolicyPresetChoice').props.value).toBe('standard')
  })

  it('groups and labels DSH 0.3.0 CUA, document, exec-host, worktree, and session tools in EN and ZH', () => {
    const expectedGroups: Record<string, string> = {
      cua_run_code: 'command',
      cua: 'command',
      change_host: 'command',
      list_host: 'command',
      enter_worktree: 'command',
      exit_worktree: 'command',
      user_terminal_list: 'command',
      user_terminal_read: 'command',
      document_convert: 'file',
      document_recalculate: 'file',
      document_render: 'file',
      session_send_message: 'collab',
      cordis_inspect: 'other',
      list_session: 'other',
      list_workspace: 'other',
    }
    for (const [name, group] of Object.entries(expectedGroups)) {
      expect(groupOf({ name, description: name, conditional: false, replacements: [] })).toBe(group)
      const labelKey = humanLabels[name as keyof typeof humanLabels]
      expect(labelKey, `missing humanLabel for ${name}`).toBeDefined()
      expect(toolPolicyEn[labelKey].length).toBeGreaterThan(0)
      expect(toolPolicyZh[labelKey].length).toBeGreaterThan(0)
    }
  })

  it('toggles per-tool preset arrays in ToolLibraryCard, enforces variant exclusion, and saves additions cleanly', async () => {
    const step1 = toggleToolLibraryPreset([], { name: 'apply_patch', fromPreset: 'codex-hybrid' }, 'freehand')
    expect(step1).toEqual([{ name: 'apply_patch', fromPreset: 'codex-hybrid', presets: ['freehand'] }])
    const step2 = toggleToolLibraryPreset(step1, { name: 'apply_patch', fromPreset: 'standard' }, 'freehand')
    expect(step2).toEqual([{ name: 'apply_patch', fromPreset: 'standard', presets: ['freehand'] }])
    const step3 = toggleToolLibraryPreset(step2, { name: 'apply_patch', fromPreset: 'standard' }, 'freehand')
    expect(step3).toEqual([])
    expect(normalizeToolAdditions([
      { name: 'read', fromPreset: 'standard', presets: ['freehand', 'standard', 'freehand'] },
    ])).toEqual([{ name: 'read', fromPreset: 'standard', presets: ['freehand'] }])

    let revision = 7
    let value: { rules: ToolPolicyRule[]; additions?: Array<{ name: string; fromPreset: string; presets: string[] }> } = {
      rules: [],
      additions: [],
    }
    const mutate = vi.fn(async (ops: Array<{ op: 'set'; path: string[]; value: unknown }>, expectedRevision?: number) => {
      if (expectedRevision !== revision) return false
      for (const op of ops) {
        if (op.path[0] === 'additions') value = { ...value, additions: op.value as any }
      }
      revision++
      return true
    })
    const form = {
      getSnapshot: () => ({ status: 'ready', writable: true, revision, value }),
      subscribe: () => () => {},
      mutate,
    }
    const onSaved = vi.fn()
    const manager = {
      ready: Promise.resolve(),
      remote: {
        codexPresetEditor: {
          toolLibrary: vi.fn(async () => ({
            ok: true as const,
            value: {
              presets: [
                { id: 'standard', name: 'Standard', isDefault: true },
                { id: 'codex-hybrid', name: 'Codex Hybrid', isDefault: false },
                { id: 'freehand', name: 'Freehand', isDefault: false },
              ],
              tools: [
                {
                  name: 'read',
                  fromPreset: 'standard',
                  description: 'Read UTF-8 text file.',
                  nativePresets: ['standard', 'codex-hybrid'],
                },
                {
                  name: 'apply_patch',
                  fromPreset: 'codex-hybrid',
                  description: 'Codex apply_patch.',
                  nativePresets: ['codex-hybrid'],
                  conflictPresets: ['standard'],
                  distinctVariant: true,
                },
              ],
            },
          })),
        },
      },
    } as any

    hooks.values = []; hooks.cursor = 0; hooks.effects = []
    const render = () => {
      hooks.cursor = 0
      const tree = ToolLibraryCard({ form, presetManager: manager, active: true, onSaved, t: (key: string) => key } as any)
      for (const fn of hooks.effects.splice(0)) fn()
      return tree
    }
    render()
    await settle()
    let tree = render()

    const readRow = element(tree, node => node.props?.['data-library-tool'] === 'read')
    const stdChip = element(readRow, node => node.props?.['data-preset-id'] === 'standard')
    const fhChip = element(readRow, node => node.props?.['data-preset-id'] === 'freehand')
    expect(stdChip.props['data-chip-state']).toBe('native')
    expect(stdChip.props.disabled).toBe(true)
    expect(fhChip.props['data-chip-state']).toBe('available')

    const patchRow = element(tree, node => node.props?.['data-library-tool'] === 'apply_patch')
    const patchStdChip = element(patchRow, node => node.props?.['data-preset-id'] === 'standard')
    expect(patchStdChip.props['data-chip-state']).toBe('conflict')
    expect(patchStdChip.props.disabled).toBe(true)

    fhChip.props.onClick()
    tree = render()
    const fhChipAfter = element(element(tree, node => node.props?.['data-library-tool'] === 'read'), node => node.props?.['data-preset-id'] === 'freehand')
    expect(fhChipAfter.props['data-chip-state']).toBe('added')

    element(tree, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    await settle()
    expect(mutate).toHaveBeenCalledWith(
      [{ op: 'set', path: ['additions'], value: [{ name: 'read', fromPreset: 'standard', presets: ['freehand'] }] }],
      7,
    )
    expect(onSaved).toHaveBeenCalledTimes(1)

    await expect(saveToolAdditions(form, [], 8)).resolves.toBe(true)
    expect(value.additions).toEqual([])
  })
})
