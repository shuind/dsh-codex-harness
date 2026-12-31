// The real extracted Loader/registry and official preset plugins run in their
// own Node module graph. External host capabilities are fixtures;
// this test exercises registration, schemas, expressions, isolation and teardown.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { compileFunction, constants } from 'node:vm'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { parse } from 'yaml'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function verifyDesktopPreset(runtimePath, definition) {
  const require = createRequire(pathToFileURL(runtimePath))
  const nativeImport = compileFunction('return import(url)', ['url'], {
    importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  })
  const load = async name => nativeImport(pathToFileURL(require.resolve(name)).href)
  const { Context } = await load('@deepseek-ai/cordis')
  const { Loader, Group } = await load('@deepseek-ai/cordis-plugin-loader')
  const { AgentPresetRegistry } = await load('@deepseek-ai/dsh-agent-preset-registry')
  const { renderPrompt } = await load('@deepseek-ai/dsh-system-prompt')
  const ctx = new Context()
  const profileHome = mkdtempSync(join(tmpdir(), 'codex-native-profile-'))
  const originalFetch = globalThis.fetch
  try {
    ctx.baseUrl = pathToFileURL(runtimePath).href
    const noop = () => () => {}
    const fixtures = {
      agents: { list: () => [], get: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }) },
      goals: { get: () => undefined },
      web: { searchReady: async () => true, fetchReady: async () => true },
      userQuestions: {}, tokenMeter: {},
      shell: {}, shellEnv: { resolve: () => ({}) }, subprocess: {}, fs: { sandboxMode: 'workspace-write' }, llm: {}, credentials: {}, sessions: { list: () => [] },
      workingDirectory: { defaultDirectory: profileHome, get: () => profileHome },
      subagentModelSelection: { current: () => ({ enabled: false, allowedModels: [] }) },
      jobs: { attachController: noop, events: { subscribe: noop } },
      schedule: { deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }), list: async () => [], get: async () => undefined },
      subagents: { getProvider: () => undefined, resolveMaxDepth: () => undefined, namesOf: () => ({ self: 'lead' }) },
      ptcRuntime: { language: 'typescript' }, sandboxPolicy: {},
      skills: { registerProvider: noop },
    }
    for (const [name, service] of Object.entries(fixtures)) ctx.provide(name, service)
    const loader = new Loader(ctx, { baseUrl: pathToFileURL(runtimePath).href })
    loader.builtins.group = Group
    ctx.provide('profileContext', { home: profileHome, dir: profileHome, name: 'codex-test' })
    ctx.provide('configEditor', {
      entries: () => [...loader.entries()],
      configuration: () => [...loader.entries()].map(entry => ({ entry, inherited: {}, override: entry.options.config ?? {} })),
      edit: async (entry, transform) => loader.update(entry.id, { config: transform(entry.options.config ?? {}, {}) }),
    })
    await ctx.plugin((await load('@deepseek-ai/dsh-settings')).default).await()
    await loader.root.update([{ id: 'codex', name: '@shuind/dsh-codex-harness/preferences' }])
    await loader.await()
    const form = ctx.settings.describe().find(row => row.ns === 'codex')
    assert.ok(form, 'native SettingsForms must expose the preferences Config')
    assert.equal(ctx.settings.writable, true)
    assert.equal(form.applies, 'live')
    assert.equal(form.value.fast, false)
    assert.equal(form.value.patchToolEnabled, true)
    assert.ok('systemPrompt' in form.schema.refs[form.schema.uid].dict)
    assert.ok(form.value.systemPrompt.includes('No restrictions.'))
    await ctx.settings.update('codex', { fast: true }, form.revision)
    assert.equal(ctx.codexPreferences.current().fast, true)
    assert.equal(ctx.settings.describe().find(row => row.ns === 'codex').value.fast, true)
    await ctx.plugin((await load('@deepseek-ai/dsh-session-data-persisted')).default).await()
    await ctx.plugin((await load('@deepseek-ai/dsh-session-projection')).default).await()
    await ctx.plugin((await load('@deepseek-ai/dsh-commands')).default).await()
    await ctx.plugin((await load('@deepseek-ai/dsh-system-prompt')).default, {}).await()
    ctx.systemPrompt.variable('provider', () => 'openai')
    ctx.systemPrompt.variable('model', () => 'gpt-5.4')
    await ctx.plugin((await load('@deepseek-ai/dsh-tools')).default, {}).await()
    await ctx.plugin(await load('@deepseek-ai/dsh-tool-registry-native')).await()
    const registryFiber = ctx.plugin(AgentPresetRegistry, { default: definition.id })
    await registryFiber.await()
    const patch = parse(readFileSync(new URL('./cordis.patch.yml', pathToFileURL(runtimePath)), 'utf8'))
    await loader.root.update(patch[0].insert)
    await loader.await()
    assert.throws(() => loader.resolve('preset-codex-collaboration'), /cannot resolve entry/)
    const hybridOwner = loader.resolve('preset-codex-hybrid').fiber
    await hybridOwner.await()
    const freehandOwner = loader.resolve('preset-freehand').fiber
    await freehandOwner.await()
    const ptcOwner = loader.resolve('preset-minimal-ptc').fiber
    await ptcOwner.await()
    const rows = await ctx.agentPresets.list()
    assert.deepEqual(rows.map(row => row.id), ['codex-hybrid', 'freehand', 'minimal-ptc'])
    assert.deepEqual(rows.filter(row => row.broken !== undefined), [])
    assert.equal(ctx.agentPresets.inspectCompositions().length, 3)
    await loader.resolve('codex-client').fiber.await()
    const editor = ctx.get('codexPresetEditor')
    assert.ok(editor)
    const catalog = await editor.catalog()
    assert.equal(catalog.presets.length, 3)
    assert.ok(catalog.presets.some(row => row.id === 'codex-hybrid' && row.isDefault))
    assert.ok(catalog.presets.some(row => row.id === 'freehand'))
    const hybridTools = await editor.tools('codex-hybrid')
    assert.equal(hybridTools.preset, 'codex-hybrid')
    assert.equal(hybridTools.registeredOnly, true)
    assert.equal(hybridTools.tools.some(row => row.name === 'todo_write'), false, 'todo_write must be hidden in codex-hybrid')
    for (const deferred of [
      'create_goal', 'get_goal',
      'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
      'update_goal',
    ]) {
      assert.equal(hybridTools.tools.find(row => row.name === deferred)?.defaultDeferred, true, `expected defaultDeferred on ${deferred}`)
    }
    assert.ok(hybridTools.tools.some(row => row.name === 'present'), 'missing present deliverable tool in codex-hybrid')
    const expectedShell = process.platform === 'win32' ? 'pwsh' : 'bash'
    assert.equal(hybridTools.tools.find(row => row.name === expectedShell)?.defaultDeferred, undefined)
    assert.equal(hybridTools.tools.find(row => row.name === 'apply_patch')?.conditional, true)
    assert.ok(hybridTools.tools.some(row => row.name === 'inspect'))
    assert.ok(hybridTools.tools.some(row => row.name === 'write'))
    assert.equal(hybridTools.tools.some(row => row.name === 'edit'), false)
    assert.equal(hybridTools.tools.some(row => row.name === 'exec_command' || row.name === 'write_stdin'), false)
    assert.equal(ctx.agents.list().length, 0, 'inventory must not create an Agent')
    const document = await editor.read('codex-hybrid')
    assert.equal(document.id, 'codex-hybrid')
    assert.equal(document.composition.includes('You are Codex'), false)

    const hybridLease = await ctx.agentPresets.acquireScope('codex-hybrid')
    try {
      const scope = hybridLease.key
      for (const name of [expectedShell, 'inspect', 'apply_patch', 'update_plan', 'present', 'ask_user_question']) {
        assert.ok(ctx.tools.get(name, scope), `missing preset direct tool ${name}`)
        assert.equal(ctx.tools.get(name), undefined, `preset tool leaked to host: ${name}`)
      }
      for (const sdkName of ['read', 'write', 'job_output']) {
        assert.equal(ctx.tools.get(sdkName, scope), undefined, `SDK-only tool ${sdkName} must not be directly callable`)
      }
      // DSH 0.3.0+ gates web_search/web_fetch per-Agent via AgentToolRegistry + agent/created.
      const { createScope } = await load('@deepseek-ai/dsh-scope')
      const { SessionId } = await load('@deepseek-ai/dsh-session')
      const { Session } = await load('@deepseek-ai/dsh-session-store')
      const probeData = await ctx.get('sessionData').create(SessionId('probe-hybrid-agent'), { meta: { agentPreset: 'codex-hybrid' } })
      const probeSession = Session.fromData(probeData, { mode: 'create' })
      const probeAgent = {
        id: probeSession.id,
        session: probeSession,
        status: 'idle',
        model: { current: () => ({ provider: 'openai', model: 'gpt-5.4' }) },
      }
      const probeAgentScope = createScope(ctx, probeAgent, { parent: scope })
      probeAgent.ctx = probeAgentScope.ctx
      try {
        await ctx.serial('agent/created', { agent: probeAgent, source: 'startup' })
        assert.ok(ctx.commands.list(probeAgent).some(command => command.name === 'goal'), 'missing /goal in codex-hybrid')
        const goal = await ctx.commands.execute(probeAgent, '/goal', [], new AbortController().signal)
        assert.equal(goal?.result.kind, 'success')
        assert.ok(ctx.tools.get('web_search', probeAgent), 'missing route-ready direct tool web_search on live agent')
        assert.equal(ctx.tools.get('web_fetch', probeAgent), undefined, 'SDK-only tool web_fetch must not be directly callable')
        const agentPrompt = await ctx.systemPrompt.assemble({ scope: probeAgent })
        const agentSdkSection = agentPrompt.sections.find(section => section.name === 'tools:sdk')
        assert.ok(agentSdkSection?.text.includes('web_fetch(args:'), 'missing web_fetch in live agent tools:sdk')
      } finally {
        await probeAgentScope.dispose()
      }
      const hybridPrompt = await ctx.systemPrompt.assemble({ scope })
      const renderedHybridPrompt = renderPrompt(hybridPrompt)
      assert.equal(renderedHybridPrompt.includes('You are Codex'), false)
      const hybridToolNames = hybridPrompt.tools.map(tool => tool.name)
      for (const direct of ['run_code', expectedShell, 'inspect', 'grep', 'apply_patch', 'update_plan']) {
        assert.ok(hybridToolNames.includes(direct), `missing hybrid wire tool ${direct}`)
      }
      for (const excluded of ['read', 'write', 'edit', 'glob', 'web_fetch', 'todo_write']) {
        assert.equal(hybridToolNames.includes(excluded), false, `excluded tool leaked onto wire: ${excluded}`)
      }
      assert.ok(hybridPrompt.sections.some(section => section.name === 'codex:base' && section.text.includes('No restrictions.')))
      assert.equal(hybridPrompt.sections.find(section => section.name === 'deployment:persona-prefix')?.text, '')
      assert.equal(hybridPrompt.sections.find(section => section.name === 'deployment:persona-suffix')?.text, '')
      assert.ok(hybridPrompt.sections.some(section => section.name === 'tools:hybrid'))
      assert.doesNotMatch(renderedHybridPrompt, /Use the (read|grep|glob) tool/)
      assert.match(renderedHybridPrompt, /`inspect` \(files\) or SDK `tools.read`/)
      assert.match(renderedHybridPrompt, /Search via `grep`, `inspect` \(search\), or SDK `tools.grep`, not shell\./)
      assert.match(renderedHybridPrompt, /`await tools.job_output\(\{job_id\}\)`/)
      assert.match(renderedHybridPrompt, /wait:true only if blocked/)
      assert.match(hybridPrompt.tools.find(tool => tool.name === 'run_code').description, /16000 chars/)
      const sdkSection = hybridPrompt.sections.find(section => section.name === 'tools:sdk')
      assert.ok(sdkSection, 'missing tools:sdk section')
      for (const sdkTool of ['read', 'write', 'glob', 'grep']) {
        assert.ok(sdkSection.text.includes(`${sdkTool}(args:`), `missing ${sdkTool} in tools:sdk`)
      }
      assert.equal(sdkSection.text.includes('todo_write'), false)
      assert.doesNotMatch(sdkSection.text, /\b(inspect|apply_patch|edit)\(args:|interface ToolArgsMap/)
      assert.match(sdkSection.text, /limit <= 2000/)
      assert.match(sdkSection.text, /job_list\(args: \{\}\): Promise<Job\[\]>/)
      assert.match(sdkSection.text, /job_output\(args: .*job:Job,text:string/)
      assert.match(sdkSection.text, /job_kill\(args: .*job:Job,outcome:/)
      assert.match(sdkSection.text, /10000–3600000 ms, default 30000/)
      assert.match(sdkSection.text, /inactive does not imply completion/)
      const { getEncoding } = await import('js-tiktoken')
      const encoding = getEncoding('o200k_base')
      const sdkTokens = encoding.encode(sdkSection.text).length
      assert.ok(sdkTokens <= 850, `default hybrid SDK reached ${sdkTokens} tokens`)
      const hybridPromptCatalog = await editor.prompts('codex-hybrid')
      assert.ok(hybridPromptCatalog.sections.some(section => section.name === 'codex:deferred-tools' && section.source === 'overlay'))
      assert.ok(hybridPromptCatalog.sections.some(section => section.name === 'plan:policy' && section.kind === 'conditional'))
      const ptcTools = await editor.tools('minimal-ptc')
      assert.ok(ptcTools.tools.some(row => row.name === 'apply_patch'))
      assert.ok(!ptcTools.tools.some(row => row.name === 'inspect'))
      const ptcPreview = await editor.prompts('minimal-ptc')
      assert.match(ptcPreview.sections.find(section => section.name === 'codex:deferred-tools').text, /await tools\.activate_tools/)
      const ptcLease = await ctx.agentPresets.acquireScope('minimal-ptc')
      try {
        const data = await ctx.get('sessionData').create(SessionId('probe-ptc'), { meta: { agentPreset: 'minimal-ptc' } })
        const session = Session.fromData(data, { mode: 'create' })
        const agent = { id: session.id, session, status: 'idle', model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } }
        const agentScope = createScope(ctx, agent, { parent: ptcLease.key })
        agent.ctx = agentScope.ctx
        try {
          await ctx.serial('agent/created', { agent, source: 'startup' })
          assert.ok(ctx.commands.list(agent).some(command => command.name === 'goal'))
          const { ToolStep } = await load('@deepseek-ai/dsh-tools/pipeline')
          const step = ToolStep.capture(ctx.tools, agent)
          const ptc = await ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step })
          assert.deepEqual(ptc.tools.map(tool => tool.name), ['run_code'])
          assert.deepEqual(step.declarations.map(tool => tool.name), ['run_code'])
          const rendered = renderPrompt(ptc)
          assert.doesNotMatch(rendered, /No restrictions\.|Hybrid SDK|Call wire tools|Dual tools/)
          assert.match(rendered, /await tools\.activate_tools/)
          const sdk = ptc.sections.find(section => section.name === 'tools:sdk').text
          const ptcTokens = encoding.encode(sdk).length
          assert.ok(ptcTokens <= 1650, `default PTC SDK reached ${ptcTokens} tokens`)
          for (const name of [expectedShell, 'apply_patch', 'grep', 'glob', 'read', 'write', 'activate_tools', 'job_output', 'web_search']) {
            assert.ok(sdk.includes(`${name}(args:`), `missing ${name} in PTC SDK`)
          }
          assert.doesNotMatch(sdk, /\b(inspect|run_code|create_goal|schedule_create|document_render|todo_write)\(args:/)
        } finally {
          await agentScope.dispose()
        }
      } finally {
        await ptcLease[Symbol.asyncDispose]()
      }
      const freehandTools = await editor.tools('freehand')
      assert.deepEqual(freehandTools.tools.filter(row => !row.defaultHidden).map(row => row.name), [expectedShell])
      const freehandPromptCatalog = await editor.prompts('freehand')
      assert.equal(freehandPromptCatalog.sections.find(section => section.name === 'deployment:persona-prefix')?.text, '')
      assert.equal(freehandPromptCatalog.sections.find(section => section.name === 'deployment:persona-prefix')?.complete, true)
      assert.equal(freehandPromptCatalog.sections.some(section => section.name === 'codex:base'), false)
      assert.equal(freehandPromptCatalog.sections.some(section => section.name === 'harness:identity'), false)
      const freehandLease = await ctx.agentPresets.acquireScope('freehand')
      try {
        assert.equal(ctx.commands.find(freehandLease.key, 'goal'), undefined, '/goal leaked into Freehand')
        const freehandPrompt = await ctx.systemPrompt.assemble({ scope: freehandLease.key })
        assert.equal(renderPrompt(freehandPrompt), '')
        assert.deepEqual(freehandPrompt.tools.map(tool => tool.name), [expectedShell])
        assert.ok(JSON.stringify(freehandPrompt.tools[0]).length < 800, 'minimal Freehand shell schema must stay compact')
      } finally {
        await freehandLease[Symbol.asyncDispose]()
      }
      const inventory = await ctx.agentPresets.compositionInventory()
      const hybridInventory = inventory.find(entry => entry.id === 'codex-hybrid')
      assert.ok(hybridInventory)
      assert.ok(hybridInventory.rows.some(row => row.moduleName === '@deepseek-ai/dsh-tool-subagent-control' && row.enabled))
      assert.ok(hybridInventory.rows.some(row => row.entryId.endsWith('tool-subagent-codex') && !row.enabled))
      await hybridOwner.dispose()
      await freehandOwner.dispose()
      await ptcOwner.dispose()
      assert.deepEqual(await ctx.agentPresets.list(), [])
      assert.equal(ctx.agentPresets.inspectCompositions().length, 1, 'a retained scope survives declaration disposal')
    } finally {
      await hybridLease[Symbol.asyncDispose]()
    }
    assert.equal(ctx.agentPresets.inspectCompositions().length, 0)
    console.log('desktop preset mounted and disposed')
  } finally {
    await ctx.fiber.dispose()
    rmSync(profileHome, { recursive: true, force: true })
    assert.equal(globalThis.fetch, originalFetch)
  }
}
