import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as FsTools from '@deepseek-ai/dsh-tool-fs'
import * as SearchTools from '@deepseek-ai/dsh-tool-fs-search'
import * as BashTools from '@deepseek-ai/dsh-tool-bash'
import * as PwshTools from '@deepseek-ai/dsh-tool-pwsh'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import PwshLocalExecutor from '@deepseek-ai/dsh-pwsh-local'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { ESCALATION_SCHEMA_FIELDS } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { createAssistantMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { PtcImage, PtcInspectableValue } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcOutput, PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { defineTool, projectToolSchema } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import CodexHybridExecutorPlugin, { compactPresentGuide } from '../../src/entries/hybrid-executor.ts'
import { renderHybridToolsSdk } from '../../src/hybrid/hybrid-sdk.ts'
import { desktopMinimalPtcPreset } from '../../src/presets/desktop-preset.ts'
import { CODEX_SETTINGS_ENTRY } from '../../src/contracts/settings.ts'
import { registerPatchTool } from '../../src/tools/patch-tool.ts'
import { ControlledShell } from '../fixtures/tool-execution-fixture.ts'
import { createLiveSession, mountSessionServices, publishAgent } from '../fixtures/session-helper.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>

function stubImageRef() {
  return {
    attachmentId: AttachmentId('att-hybrid-1'),
    mediaType: 'image/png' as const,
    bytes: 42,
    width: 16,
    height: 16,
  }
}

async function setupHybrid(config: Parameters<typeof CodexHybridExecutorPlugin.apply>[1] = {}, cwd = '/workspace') {
  const ctx = new Context()
  contexts.push(ctx)
  await mountSessionServices(ctx)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolsService)

  ctx.provide('workingDirectory', {
    defaultDirectory: cwd,
    get: () => cwd,
    ensure: async () => cwd,
  } as never)

  ctx.provide('ptcRuntime', {
    language: 'typescript',
    isolation: 'in-memory',
    programFormat: 'function-body',
    retainsState: false,
    release: async () => {},
    resolve: (req: PtcRunRequest): PtcRunSpec => ({
      ...req,
      cwd: req.cwd ?? cwd,
      timeoutMs: req.timeoutMs === undefined ? 60_000 : req.timeoutMs,
    }),
    run: async (spec: PtcRunSpec): Promise<PtcRunResult> => {
      const output: PtcOutput[] = []
      const inspectText = new WeakMap<object, string>()
      const consoleStub = {
        log: (...parts: unknown[]) => {
          output.push({ type: 'text', text: `${parts.map(part => typeof part === 'string' ? part : JSON.stringify(part)).join(' ')}\n` })
        },
      }
      const inspectStub = (...values: unknown[]) => {
        for (const item of values) {
          if (item instanceof PtcImage) {
            output.push({ type: 'image', attachment: item.attachment })
          } else if (item !== null && typeof item === 'object' && inspectText.has(item)) {
            const text = inspectText.get(item)!
            if (text.length > 0) output.push({ type: 'text', text: `${text}\n` })
          } else {
            output.push({ type: 'text', text: `${typeof item === 'string' ? item : JSON.stringify(item)}\n` })
          }
        }
      }
      const wrappedFunctions: Record<string, (args: unknown) => Promise<unknown>> = {}
      for (const [name, fn] of Object.entries(spec.bindings[0]!.functions)) {
        wrappedFunctions[name] = async (args: unknown) => {
          const resolved = await fn(args)
          if (resolved instanceof PtcInspectableValue) {
            inspectText.set(resolved.value, resolved.text)
            return resolved.value
          }
          return resolved
        }
      }
      try {
        const fn = new AsyncFunction('tools', 'console', 'inspect', spec.program)
        const value = await fn(wrappedFunctions, consoleStub, inspectStub)
        return { output, ...(value === undefined ? {} : { value: value as PtcRunResult['value'] }) }
      } catch (error: unknown) {
        return { output, error: { kind: 'exception', message: error instanceof Error ? error.message : String(error) } }
      }
    },
  } as never)

  const presetKey = {}
  const preset = createScope(ctx, presetKey)
  await preset.ctx.plugin(CodexHybridExecutorPlugin, config)

  let callSeq = 0
  let agentSeq = 0

  async function spawnAgent() {
    const id = SessionId(`hybrid-test-${++agentSeq}`)
    const session = await createLiveSession(ctx, id)
    const agent = { id, session, status: 'idle', options: { provider: 'test', model: 'test' } } as Agent
    const scoped = createScope(ctx, agent)
    bindScopeParent(agent, presetKey)
    Object.assign(agent, { ctx: scoped.ctx })
    await publishAgent(agent)
    return agent
  }

  async function runBatch(
    agent: Agent,
    requests: ReadonlyArray<{ name: string; args: unknown }>,
    signal = new AbortController().signal,
  ) {
    const toolStep = ToolStep.capture(ctx.tools, agent)
    const calls = requests.map(request => ({
      type: 'tool-call' as const,
      id: ToolCallId(`call-hybrid-${++callSeq}`),
      name: request.name,
      arguments: JSON.stringify(request.args),
    }))
    const turn = ctx.agents.turnBoundaryOf(agent.session).lastTurn + 1
    agent.session.append('turn/start', { turn })
    agent.session.append('step/start', { turn, step: 1 })
    agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Hybrid batch.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    agent.session.append('assistant/message', {
      turn,
      step: 1,
      message: createAssistantMessage({ content: calls, source: { provider: 'test', model: 'test' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    try {
      return await ctx.tools.execute({ agent, calls, signal, toolStep, log: { turn, step: 1 } })
    } finally {
      agent.session.append('step/end', { turn, step: 1 })
      agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
  }

  function registerStandardTools(target: Context) {
    const tools = target.get('tools')!
    const registerEcho = (
      name: string,
      opts: { description?: string; extra?: Record<string, unknown>; concurrencySafe?: boolean; deferLoading?: true } = {},
    ) => {
      tools.register(defineTool({
        name,
        description: opts.description ?? `Run ${name}`,
        parameters: {
          input: { type: 'string', description: 'Optional payload.' },
        },
        ...(opts.deferLoading ? { deferLoading: true as const } : {}),
        ...(opts.concurrencySafe ? { isConcurrencySafe: () => true } : {}),
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              tool: { type: 'string', required: true },
              input: { type: 'string' },
            },
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async args => ({
          tool: name,
          ...(args.input === undefined ? {} : { input: args.input }),
          ...opts.extra,
        }),
      }))
    }
    for (const direct of ['bash', 'apply_patch', 'update_plan']) registerEcho(direct)
    registerEcho('web_search', { deferLoading: true })
    for (const sdk of ['read', 'glob', 'grep', 'web_fetch']) registerEcho(sdk, { concurrencySafe: true })
  }

  return { ctx, preset, registerStandardTools, spawnAgent, runBatch }
}

describe('CodexHybridExecutor', () => {
  it.each(['bash', 'pwsh'])('routes %s, patch and next-step activation exclusively through the minimal PTC SDK', async shell => {
    const cwd = await mkdtemp(join(tmpdir(), 'minimal-ptc-'))
    try {
      const preset = desktopMinimalPtcPreset(fileURLToPath(new URL('../../presets/minimal-ptc/', import.meta.url)))
      const config = preset.plugins.find(row => row.id === 'hybrid-executor')!.config
      if (!config || Array.isArray(config)) throw new Error('missing PTC config')
      const h = await setupHybrid(config, cwd)
      await h.ctx.plugin(LocalFileSystem, { cwd })
      const realPwsh = shell === 'pwsh' && process.platform === 'win32'
      if (realPwsh) {
        await h.ctx.plugin(LocalSubprocessRuntime)
        await h.ctx.plugin(PwshLocalExecutor, { cwd })
      } else {
        await h.ctx.plugin(ControlledShell, { cwd })
      }
      h.ctx.provide('shellEnv', { collect: () => ({}) } as never)
      await h.preset.ctx.plugin(shell === 'pwsh' ? PwshTools : BashTools, {})
      await h.preset.ctx.plugin(FsTools, { read: true, write: true, edit: false, applyPatch: false, readImage: false })
      await h.preset.ctx.plugin({
        name: 'ptc-test-patch', inject: ['fs', 'tools'],
        apply(ctx: Context) { registerPatchTool(ctx, () => CODEX_SETTINGS_ENTRY) },
      })
      h.preset.ctx.get('tools')!.register(defineTool({
        name: 'get_goal', description: 'Test deferred goal', parameters: {},
        output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'goal read',
      }))
      const agent = await h.spawnAgent()
      const step = async () => {
        const toolStep = ToolStep.capture(h.ctx.tools, agent)
        const assembled = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep })
        expect(assembled.tools.map(tool => tool.name)).toEqual(['run_code'])
        expect(assembled.sections.some(section => section.name === 'tools:hybrid')).toBe(false)
        return assembled.sections.find(section => section.name === 'tools:sdk')!.text
      }
      const sdk = await step()
      expect(sdk).toContain('## PTC SDK')
      expect(sdk).toContain(`${shell}(args:`)
      expect(sdk).toContain('apply_patch(args: {input:string})')
      expect(sdk).not.toContain('get_goal(args:')
      const rejected = await h.runBatch(agent, [shell, 'apply_patch', 'activate_tools'].map(name => ({ name, args: {} })))
      for (const { result } of rejected.results) expect(result.error?.info?.code).toBe('UNKNOWN_TOOL')
      const run = async (code: string) => (await h.runBatch(agent, [{ name: 'run_code', args: { code } }])).results[0]!.result
      const patch = '*** Begin Patch\n*** Add File: check.txt\n+ok\n*** End Patch'
      const executed = await run([
        `const proc = await tools.${shell}({description:'Check the shell via SDK', command:'echo ok'})`,
        `await tools.apply_patch({input:${JSON.stringify(patch)}})`,
        `const file = await tools.read({file_path:'check.txt'})`,
        `const active = await tools.activate_tools({names:['get_goal']})`,
        `return [proc.exitCode, proc.stdout.text.trim(), file.lines[0].text, active.activated, typeof tools.get_goal]`,
      ].join('\n'))
      expect(executed).toMatchObject({ isError: false, value: { result: [0, realPwsh ? 'ok' : 'finished', 'ok', ['get_goal'], 'undefined'] } })
      expect((await readFile(join(cwd, 'check.txt'), 'utf8')).trim()).toBe('ok')
      expect(await step()).toContain('get_goal(args:')
      expect(await run('return await tools.get_goal({})')).toMatchObject({ isError: false, value: { result: 'goal read' } })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }, 25_000)

  it('partitions direct wire tools and tools:sdk cleanly and preserves explicit deferLoading', async () => {
    const h = await setupHybrid()
    h.registerStandardTools(h.preset.ctx)
    const agent = await h.spawnAgent()
    const toolStep = ToolStep.capture(h.ctx.tools, agent)
    const assembled = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep })
    expect(assembled.tools.map(tool => tool.name)).toEqual([
      'apply_patch',
      'bash',
      'run_code',
      'update_plan',
      'web_search',
    ])
    expect(assembled.tools.find(tool => tool.name === 'web_search')?.deferLoading).toBe(true)

    expect(assembled.sections.some(section => section.name === 'tools:hybrid')).toBe(true)
    const sdkText = assembled.sections.find(section => section.name === 'tools:sdk')!.text
    expect(sdkText).toContain('interface ToolArgsMap')
    expect(sdkText).toContain('interface ToolOutputMap')
    for (const sdkTool of ['read', 'glob', 'grep', 'web_fetch']) expect(sdkText).toContain(sdkTool)
    for (const directTool of ['apply_patch', 'bash', 'update_plan', 'run_code']) {
      expect(sdkText).not.toContain(`  ${directTool}:`)
    }
  })

  it('creates files via SDK write and inspects merged real ranges through the admitted tool pipeline', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'codex-inspect-'))
    try {
      const h = await setupHybrid({ enableInspect: true, compactSdk: true }, cwd)
      await h.ctx.plugin(LocalFileSystem, { cwd })
      await h.preset.ctx.plugin(FsTools, { read: true, write: true, edit: false, applyPatch: false, readImage: false })
      h.preset.ctx.get('tools')!.register(defineTool({
        name: 'grep', description: 'Fixture search',
        parameters: { pattern: { type: 'string', required: true } },
        output: { schema: { type: 'json' }, render: () => [] },
        execute: async () => ({ matches: [
          { path: 'new.txt', lineNumber: 4, line: 'four' },
          { path: 'new.txt', lineNumber: 3, line: 'three' },
        ] }),
      }))
      const agent = await h.spawnAgent()
      const content = 'one\ntwo\nthree\nfour\nfive\nsix\nseven'
      const write = await h.runBatch(agent, [{ name: 'run_code', args: {
        description: 'Create a new text file',
        code: `return (await tools.write({file_path: 'new.txt', content: ${JSON.stringify(content)}})).operation`,
      } }])
      expect(write.results[0]!.result).toMatchObject({ isError: false, value: { result: 'create' } })
      expect(await readFile(join(cwd, 'new.txt'), 'utf8')).toBe(content)
      const rejected = await h.runBatch(agent, [
        { name: 'write', args: { file_path: 'new.txt', content: 'replaced' } },
        { name: 'run_code', args: { description: 'Use a native tool', code: 'return await tools.inspect({})' } },
      ])
      expect(rejected.results.every(item => item.result.isError)).toBe(true)
      const batch = await h.runBatch(agent, [{ name: 'inspect', args: {
        files: [{ path: 'new.txt', lines: '7,1-2,2' }, { path: 'missing.txt' }],
        search: { pattern: 'three|four', context: 1 },
      } }])
      const result = batch.results[0]!.result
      expect(result.isError).toBe(false)
      expect(result.value).toContain('missing.txt')
      expect(result.value).toContain('new.txt:1-5/7\n1|one\n2|two\n>3|three\n>4|four\n5|five\nnew.txt:7-7/7\n7|seven')
      const nested = agent.session.snapshotEvents().filter(event => event.type === 'tool/ptc-dispatch-start')
      expect(nested.map(event => event.data.name)).toEqual(['write', 'grep', 'read', 'read', 'read'])
      const hits = await h.runBatch(agent, [{ name: 'inspect', args: {
        search: { pattern: 'three|four', context: 0, limit: 1 },
      } }])
      expect(hits.results[0]!.result.value).toBe('2 matches; next offset=1\nnew.txt:3-3\n>3|three')
      const more = await h.runBatch(agent, [{ name: 'inspect', args: {
        files: [{ path: 'new.txt', lines: '4' }], search: { pattern: 'three|four', context: 0, offset: 1 },
      } }])
      expect(more.results[0]!.result.value).toBe('2 matches\nnew.txt:4-4/7\n>4|four')
      const pages = await h.runBatch(agent, [0, 1].map(offset => ({ name: 'inspect', args: {
        search: { pattern: 'three|four', offset, limit: 1, context: 3 },
      } })))
      expect(pages.results[0]!.result.value).toBe('2 matches; next offset=1\nnew.txt:1-3/7\n1|one\n2|two\n>3|three')
      expect(pages.results[1]!.result.value).toBe('2 matches\nnew.txt:4-7/7\n>4|four\n5|five\n6|six\n7|seven')
      await writeFile(join(cwd, 'long.txt'), 'line\n'.repeat(180))
      const limited = await h.runBatch(agent, [{ name: 'inspect', args: { files: [{ path: 'long.txt' }], maxChars: 512 } }])
      expect(String(limited.results[0]!.result.value).length).toBeLessThanOrEqual(512)
      expect(limited.results[0]!.result.value).toContain('continue long.txt:')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('shares space across files, bounds dispatch and resumes long UTF-16 lines exactly', async () => {
    const h = await setupHybrid({ enableInspect: true })
    const line = '中🌎'.repeat(400)
    const reads: string[] = []
    const limits: number[] = []
    h.preset.ctx.get('tools')!.register(defineTool({
      name: 'read', description: 'Preview one long line',
      parameters: { file_path: { type: 'string', required: true }, limit: { type: 'number', required: true } },
      output: { schema: { type: 'json' }, render: () => [] },
      execute: async ({ file_path, limit }) => {
        reads.push(file_path)
        limits.push(limit)
        return { lines: [{ number: 1, text: line }], totalLines: 1 }
      },
    }))
    const agent = await h.spawnAgent()
    async function read(files: Array<{ path: string; column?: number }>) {
      const batch = await h.runBatch(agent, [{ name: 'inspect', args: { files, maxChars: 512 } }])
      const result = batch.results[0]!.result
      expect(result.isError).toBe(false)
      const text = String(result.value)
      expect(text.length).toBeLessThanOrEqual(512)
      expect(text).not.toContain('�')
      return text
    }
    const files = Array.from({ length: 16 }, (_, i) => ({ path: `f${i}` }))
    const overview = await read(files)
    expect(overview).toContain('f0:1-1/1')
    expect(overview).toContain('f1:1-1/1')
    expect(overview).toContain('f2:1-1/1')
    expect(reads.length).toBeLessThan(16)
    expect(Math.max(...limits)).toBeLessThan(200)
    expect(overview).toContain(`continue f${reads.length}:1`)
    let column = 0
    let assembled = ''
    for (let i = 0; i < 5; i++) {
      const text = await read([{ path: 'f0', column }])
      assembled += /^1\|(.+)$/mu.exec(text)?.[1]
      const cursor = /continue f0:1 column=(\d+)/.exec(text)
      if (!cursor) break
      column = Number(cursor[1])
      expect(column).toBe(assembled.length)
    }
    expect(assembled).toBe(line)
  })

  it('pages only displayed matches and keeps their text ahead of context', async () => {
    const h = await setupHybrid({ enableInspect: true })
    const lines = ['🔥'.repeat(550), 'second'.repeat(50), 'third'.repeat(60), 'fourth']
    const tools = h.preset.ctx.get('tools')!
    tools.register(defineTool({
      name: 'grep', description: 'Search fixture', parameters: { pattern: { type: 'string' } },
      output: { schema: { type: 'json' }, render: () => [] },
      execute: async () => ({ matches: lines.map((line, i) => ({ path: 'a.ts', lineNumber: 3 + i * 5, line })) }),
    }))
    tools.register(defineTool({
      name: 'read', description: 'Large context', parameters: { offset: { type: 'number', required: true } },
      output: { schema: { type: 'json' }, render: () => [] },
      execute: async ({ offset }) => ({ lines: [{ number: offset, text: 'context'.repeat(150) }], totalLines: 40 }),
    }))
    const agent = await h.spawnAgent()
    let offset = 0
    let column = 0
    const received = ['', '', '', '']
    for (let i = 0; i < 10; i++) {
      const batch = await h.runBatch(agent, [{ name: 'inspect', args: {
        search: { pattern: '.', offset, column, context: 1 }, maxChars: 512,
      } }])
      const text = String(batch.results[0]!.result.value)
      expect(text.length).toBeLessThanOrEqual(512)
      for (const match of text.matchAll(/^>(\d+)\|(.+)$/gmu)) {
        const index = (Number(match[1]) - 3) / 5
        received[index] = received[index]! + match[2]!
      }
      const cursor = /next offset=(\d+)(?: column=(\d+))?/.exec(text)
      if (!cursor) break
      const next = Number(cursor[1])
      expect(next > offset || Number(cursor[2]) > column).toBe(true)
      offset = next
      column = Number(cursor[2] ?? 0)
    }
    expect(received).toEqual(lines)
  })

  it('limits displayed logs, results and errors without mutating canonical values', async () => {
    const h = await setupHybrid({ maxRunCodeOutputChars: 512 })
    const agent = await h.spawnAgent()
    const batch = await h.runBatch(agent, [
      { name: 'run_code', args: { description: 'Return after long logs', code: 'console.log("first" + "x".repeat(2000) + "last"); return { ok: true }' } },
      { name: 'run_code', args: { description: 'Return long value', code: 'return "begin" + "x".repeat(2000) + "end"' } },
      { name: 'run_code', args: { description: 'Throw after noisy logs', code: 'console.log("x".repeat(2000)); throw new Error("test failure")' } },
    ])
    const [logged, returned, failed] = batch.results.map(row => row.result)
    const outputs = batch.results.map(row => row.result.content.map(block => block.type === 'text' ? block.text : '').join(''))
    expect(logged!.value).toEqual({ logs: [`first${'x'.repeat(2000)}last`], result: { ok: true } })
    expect(returned!.value).toEqual({ logs: [], result: `begin${'x'.repeat(2000)}end` })
    expect(outputs[0]).toMatch(/^first.*truncated.*last\n\{"ok":true\}$/s)
    expect(outputs[1]).toMatch(/^begin.*truncated.*end$/s)
    expect(outputs[0]!.length).toBeLessThanOrEqual(512)
    expect(outputs[1]!.length).toBeLessThanOrEqual(512)
    expect(failed!.error?.message).toMatch(/test failure.*truncated/s)
    expect(failed!.error?.message.length).toBeLessThanOrEqual(512)
  })

  it('keeps short output intact and does not change unbounded executors', async () => {
    const h = await setupHybrid()
    const agent = await h.spawnAgent()
    const batch = await h.runBatch(agent, [{ name: 'run_code', args: {
      description: 'Check original renderer', code: 'return { text: "x".repeat(20000) }',
    } }])
    expect(batch.results[0]!.result.content).toEqual([{ type: 'text', text: JSON.stringify({ text: 'x'.repeat(20000) }, null, 2) }])
  })

  it('keeps custom instructions and drops references to unavailable SDK tools', async () => {
    const h = await setupHybrid({ enableInspect: true, compactSdk: true, hiddenTools: ['read'] })
    h.registerStandardTools(h.preset.ctx)
    const prompt = h.preset.ctx.get('systemPrompt')!
    prompt.section({ name: 'tool:grep', order: 50, text: 'Use the grep tool according to my custom policy.' })
    prompt.section({ name: 'tool:read', order: 51, text: 'Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files. Use offset and limit to read a line range or continue a large file.' })
    const agent = await h.spawnAgent()
    const assembled = await prompt.assemble({ scope: agent })
    expect(assembled.sections.find(section => section.name === 'tool:grep')?.text).toBe('Use the grep tool according to my custom policy.')
    expect(assembled.sections.find(section => section.name === 'tool:read')?.text ?? '').toBe('')
    expect(assembled.sections.find(section => section.name === 'tools:sdk')?.text).not.toContain('read(args:')
  })

  it('combines packaged ripgrep matches with overlapping file ranges and falls back to hits if read is hidden', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'codex-inspect-search-'))
    try {
      await writeFile(join(cwd, 'main.ts'), 'first\nconst name = "测试"\nlast\n')
      const h = await setupHybrid({ enableInspect: true }, cwd)
      await h.ctx.plugin(LocalFileSystem, { cwd })
      await h.ctx.plugin(LocalSubprocessRuntime)
      await h.preset.ctx.plugin(FsTools, { read: true, write: false, edit: false, applyPatch: false, readImage: false })
      await h.preset.ctx.plugin(SearchTools, { sampleOverCapGlobResults: false })
      const agent = await h.spawnAgent()
      const search = { pattern: 'const name', include: '*.ts', context: 1 }
      const batch = await h.runBatch(agent, [{ name: 'inspect', args: {
        files: [{ path: './main.ts', lines: '1' }], search,
      } }])
      expect(batch.results[0]!.result.value).toBe('1 match\n./main.ts:1-3/3\n1|first\n>2|const name = "测试"\n3|last')
      agent.ctx.get('tools')!.restrict({ deny: ['read'] })
      const hits = await h.runBatch(agent, [{ name: 'inspect', args: { search } }])
      expect(hits.results[0]!.result.value).toBe('1 match\nread is not active; showing matching lines only\nmain.ts:2-2\n>2|const name = "测试"')
      const nested = agent.session.snapshotEvents().filter(event => event.type === 'tool/ptc-dispatch-start')
      expect(nested.map(event => event.data.name)).toEqual(['grep', 'read', 'grep'])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('cancels queued inspect reads without waiting for an unstarted child', async () => {
    const h = await setupHybrid({ enableInspect: true, maxParallelSubCalls: 1 })
    const controller = new AbortController()
    const started: string[] = []
    h.preset.ctx.get('tools')!.register(defineTool({
      name: 'read', description: 'Cancel the batch while its first read is in flight',
      parameters: { file_path: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: () => [] },
      isConcurrencySafe: () => true,
      execute: async ({ file_path }, exec) => {
        started.push(file_path)
        controller.abort()
        exec.signal.throwIfAborted()
        return { lines: [], totalLines: 0 }
      },
    }))
    const agent = await h.spawnAgent()
    const batch = await h.runBatch(agent, [{ name: 'inspect', args: {
      files: [{ path: 'first' }, { path: 'second' }, { path: 'third' }],
    } }], controller.signal)
    expect(started).toEqual(['first'])
    expect(batch.results[0]!.result.isError).toBe(true)
  })

  it('keeps permission fields and custom tool docs in compact TypeScript signatures', () => {
    const sdk = renderHybridToolsSdk([{
      name: 'write', description: 'Controlled write',
      parameters: {
        type: 'object', required: ['file_path', 'content'], additionalProperties: false,
        properties: {
          content: { type: 'string' }, file_path: { type: 'string' },
          sandbox_permissions: { type: 'string', description: 'Requires approval' },
        },
      },
      output: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } } },
    }], 'typescript', 'function-body', true)
    expect(sdk).toContain('Requires approval')
    expect(sdk).toContain('sandbox_permissions?: string')
    expect(sdk).toContain('Promise<{path?:string}>')
  })

  it('compacts stock sandboxed write and subagent tools while preserving types and constraints', () => {
    const sdk = renderHybridToolsSdk([
      {
        name: 'write',
        description: 'Create or fully replace a UTF-8 text file.',
        parameters: {
          type: 'object',
          required: ['content', 'file_path'],
          properties: {
            content: { type: 'string', description: 'Full UTF-8 text content to write.' },
            file_path: { type: 'string', description: 'Path to write.' },
            justification: { type: 'string', description: 'Required with sandbox_permissions.' },
            sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
          },
        },
        output: {
          type: 'object',
          additionalProperties: false,
          required: ['after', 'before', 'operation', 'path'],
          properties: {
            after: { type: 'string' },
            before: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            operation: { type: 'string', enum: ['create', 'update'] },
            path: { type: 'string' },
          },
        },
      },
      {
        name: 'subagent',
        description: 'Delegate a self-contained task to a subagent (a separate agent that works in its own context).',
        parameters: {
          type: 'object',
          required: ['description', 'prompt'],
          properties: {
            description: { type: 'string' },
            model: { type: 'string' },
            name: { type: 'string' },
            prompt: { type: 'string' },
            provider: { type: 'string' },
            reasoning_effort: { type: 'string' },
          },
        },
        output: { type: 'object', additionalProperties: false, required: ['kind', 'name'], properties: { kind: { type: 'string', const: 'activation' }, name: { type: 'string' } } },
      },
      {
        name: 'subagent_fork',
        description: 'Delegate a task to a subagent that inherits this conversation.',
        parameters: {
          type: 'object',
          required: ['description', 'prompt'],
          properties: { description: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' } },
        },
        output: { type: 'object', additionalProperties: false, required: ['kind', 'name'], properties: { kind: { type: 'string', const: 'activation' }, name: { type: 'string' } } },
      },
      {
        name: 'codex_subagent',
        description: 'Delegate a self-contained task to an isolated subagent powered by the configured Codex subscription model (openai-codex).',
        parameters: {
          type: 'object',
          required: ['description', 'prompt'],
          properties: { cwd: { type: 'string' }, description: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' } },
        },
        output: { type: 'object', additionalProperties: false, required: ['kind', 'name'], properties: { kind: { type: 'string', const: 'activation' }, name: { type: 'string' } } },
      },
    ], 'typescript', 'repl' as never, true)
    expect(sdk).toContain('write(args: {file_path:string,content:string,justification?:string,sandbox_permissions?:"workspace-write" | "danger-full-access"})')
    expect(sdk).toContain('only to retry a denied call; asks approval')
    expect(sdk).toContain('subagent(args: {description:string,model?:string,name?:string,prompt:string,provider?:string,reasoning_effort?:string})')
    expect(sdk).toContain('model needs provider; reasoning_effort needs both')
    expect(sdk).toContain('subagent_fork(args: {description:string,name?:string,prompt:string})')
    expect(sdk).toContain('codex_subagent(args: {cwd?:string,description:string,name?:string,prompt:string})')
    expect(sdk).not.toContain('type JsonValue =')
    expect(sdk).not.toContain('[key: string]')
  })

  it('aligns run_code code param, tools:hybrid, and stock @-file-reference prompt under REPL runtime', async () => {
    const h = await setupHybrid({ enableInspect: true, compactSdk: true })
    ;(h.ctx.get('ptcRuntime') as { programFormat?: string }).programFormat = 'repl'
    h.registerStandardTools(h.preset.ctx)
    h.preset.ctx.get('tools')!.register(defineTool({
      name: 'write',
      description: 'Create or fully replace a UTF-8 text file.',
      parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } } }, render: () => [{ type: 'text', text: '' }] },
      execute: async () => ({ path: 'a.ts' }),
    }))
    const prompt = h.preset.ctx.get('systemPrompt')!
    prompt.section({
      name: 'file-reference',
      order: 20,
      text: 'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.',
    })
    const agent = await h.spawnAgent()
    const runCode = agent.ctx.get('tools')!.get('run_code', agent)!
    const codeParam = (runCode.parameters as { properties: { code: { description: string } } }).properties.code
    expect(codeParam.description).not.toContain('return')
    const assembled = await prompt.assemble({ scope: agent })
    expect(assembled.sections.find(section => section.name === 'tools:hybrid')?.text).toContain('Emit just path/operation.')
    const fileRef = assembled.sections.find(section => section.name === 'file-reference')?.text ?? ''
    expect(fileRef).toContain('via `inspect` (files) or SDK `tools.read`')
    expect(fileRef).not.toContain('use the read tool')
  })

  it('compacts stock deliverable file-reference guide with Windows-safe drive-path syntax on win32', async () => {
    expect(compactPresentGuide(true, 'win32')).toBe(
      'Show primary results inline. Link existing files as `[label](<C:/abs/path>)` (no leading `/` or `file://`; `#L24`/`#L24-L30`, `![alt](...)` for images, filename/alias label, optional `:24`). Use `present` only for deliverables, not edited source lists.',
    )
    expect(compactPresentGuide(false, 'win32')).toBe(
      'Show primary results inline. Link existing files as `[label](<C:/abs/path>)` (no leading `/` or `file://`; `#L24`/`#L24-L30`, `![alt](...)` for images, filename/alias label, optional `:24`).',
    )
    expect(compactPresentGuide(true, 'linux')).toBe(
      'Show primary results inline. Link existing files as `[label](</abs/path>)` (`#L24`/`#L24-L30`, `![alt](...)` for images, filename/alias label, optional `:24`). Use `present` only for deliverables, not edited source lists.',
    )
    expect(compactPresentGuide(false, 'darwin')).not.toContain('Use `present`')

    const h = await setupHybrid({ enableInspect: true, compactSdk: true })
    h.preset.ctx.get('tools')!.register(defineTool({
      name: 'present',
      description: 'Publish a deliverable file.',
      parameters: { path: { type: 'string', required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
      execute: async () => ({}),
    }))
    const prompt = h.preset.ctx.get('systemPrompt')!
    prompt.section({
      name: 'ui:deliverable-file-references',
      order: 90,
      text: 'Prefer showing the primary results within your final response alongside a brief explanation. Use ![Description](</absolute/path/to/image.png>) when an image supports an explanation or comparison. Use [Description](</absolute/path/to/image.png>) when referring to an image or listing files. Enclose Markdown file destinations in angle brackets, especially paths containing spaces. Do not call present just to list edited source files, or run commands to check whether a diff view will appear. Use present to publish complete deliverables, including images, Office documents, spreadsheets, and slide decks, when separate access helps the user. Hosts that support file cards can show the presented file with preview and open actions. Avoid repeating results already shown inline unless the separate card adds useful access. Outside commands, configuration expressions, and code blocks, link every mention of an existing file, including repeats and tables, to its absolute path; append #L24 or #L24-L30 to the target for known lines. Use the filename or a clear alias as the label, adding only enough parent directories to distinguish files; keep full paths out of labels. Default to the name alone; when precise locations matter, append :24 or :24–30, with no # or L in the line suffix.',
    })
    const agent = await h.spawnAgent()
    const assembled = await prompt.assemble({ scope: agent })
    const section = assembled.sections.find(item => item.name === 'ui:deliverable-file-references')?.text ?? ''
    expect(section).toBe(compactPresentGuide(true))
    if (process.platform === 'win32') {
      expect(section).toContain('[label](<C:/abs/path>)')
      expect(section).toContain('no leading `/` or `file://`')
      expect(section).not.toContain('</abs/path>')
    }
  })

  it('compacts stock pwsh wire schema with stable identity while leaving custom pwsh untouched', async () => {
    const h = await setupHybrid({ enableInspect: true, compactSdk: true })
    const tools = h.preset.ctx.get('tools')!
    const stockPwsh = defineTool({
      name: 'pwsh',
      description: 'Execute a PowerShell command (`pwsh -Command`) and return its stdout/stderr. ConstrainedLanguage extra details.',
      parameters: {
        description: { type: 'string', required: true, description: 'Long UI summary description with many examples.' },
        command: { type: 'string', required: true, description: 'The PowerShell command to execute.' },
        sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'Long sandbox desc.' },
        justification: { type: 'string', description: 'Long justification desc.' },
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
      execute: async () => ({}),
    })
    tools.register(stockPwsh)
    const agent = await h.spawnAgent()
    const g1 = agent.ctx.get('tools')!.get('pwsh', agent)!
    const g2 = agent.ctx.get('tools')!.getAll(agent).find(t => t.name === 'pwsh')!
    expect(g1).toBe(g2)
    expect(g1.origin).toBe(stockPwsh)
    expect(g1.description).toContain('ConstrainedLanguage')
    expect(g1.description).toContain('No named pipes')
    const p = g1.parameters as { properties: { description: { description: string }; sandbox_permissions: { enum: string[] } } }
    expect(p.properties.description.description).toBe('5-10 word UI summary.')
    expect(p.properties.sandbox_permissions.enum).toEqual(['workspace-write', 'danger-full-access'])
  })

  it('aliases only matching Job shapes in the active SDK and preserves unrelated variants', () => {
    const job = { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false } as const
    const parameters = { type: 'object', properties: {}, additionalProperties: false } as const
    const list = {
      name: 'job_list', description: 'List your background jobs.', parameters,
      output: { type: 'array' as const, items: { ...job, required: ['id'] } },
    }
    const output = {
      name: 'job_output', description: 'Different provider', parameters,
      output: { type: 'object' as const, additionalProperties: false, required: ['job'],
        properties: { job: { ...job, required: ['id'] } } },
    }
    const variant = {
      ...output, name: 'job_kill',
      output: { ...output.output, properties: { job: { ...job, required: [] } } },
    }
    const compact = (tools: Parameters<typeof renderHybridToolsSdk>[0]) => renderHybridToolsSdk(tools, 'typescript', 'function-body', true)
    expect(compact([list])).toContain('Promise<{id:string}[]>')
    expect(compact([list, variant])).not.toContain('type Job =')
    const sdk = compact([list, variant, output])
    expect(sdk).toBe(compact([output, variant, list]))
    expect(sdk).toContain('type Job = {id:string}')
    expect(sdk).toContain('Promise<Job[]>')
    expect(sdk).toContain('Promise<{job:Job}>')
    expect(sdk).toContain('Promise<{job:{id?:string}}>')
    expect(sdk).toContain('Different provider')
    expect(sdk).not.toContain('type JsonValue =')
    expect(renderHybridToolsSdk([list, output])).not.toContain('type Job =')
  })

  it('uses live wait bounds and falls back to full docs for changed tool signatures', () => {
    const wait = {
      name: 'wait_agent', description: 'Wait for input at your next step, including agent messages.',
      parameters: { type: 'object', properties: {
        timeout_ms: { type: 'integer', description: 'Wait duration in milliseconds, from 50 through 5000. Defaults to 100.' },
      } },
      output: { type: 'boolean' as const },
    }
    const compact = (tools: Parameters<typeof renderHybridToolsSdk>[0]) => renderHybridToolsSdk(tools, 'typescript', 'function-body', true)
    expect(compact([wait])).toContain('50–5000 ms, default 100')
    const extended = { ...wait, parameters: { ...wait.parameters, properties: {
      ...wait.parameters.properties, token: { type: 'string', description: 'Confirmation required.' },
    } } }
    expect(compact([extended])).toContain('Confirmation required.')
    expect(compact([extended])).toContain(wait.description)
    expect(compact([{ ...wait, description: 'Custom wait behavior.' }])).toContain('Custom wait behavior.')
  })

  it('does not bypass step admission or accept unbounded inspect requests', async () => {
    const h = await setupHybrid({ enableInspect: true, compactSdk: true, deferredTools: ['read'], hiddenTools: ['grep'] })
    h.registerStandardTools(h.preset.ctx)
    const agent = await h.spawnAgent()
    const batch = await h.runBatch(agent, [
      { name: 'inspect', args: { files: [{ path: 'hidden.ts' }] } },
      { name: 'inspect', args: { search: { pattern: 'test' } } },
      { name: 'inspect', args: { files: [{ path: 'a', lines: '0-1' }] } },
      { name: 'inspect', args: { files: [{ path: 'a', lines: '1-2001' }] } },
      { name: 'inspect', args: { search: { pattern: 'test', limit: 100000 } } },
    ])
    expect(batch.results.every(entry => entry.result.isError)).toBe(true)
    expect(batch.results[0]!.result.error?.message).toContain('read is not active')
    expect(batch.results[1]!.result.error?.message).toContain('grep is not active')
    expect(agent.session.snapshotEvents().some(event => event.type === 'tool/ptc-dispatch-start')).toBe(false)
  })

  it('enforces direct wire vs SDK-only execution boundaries', async () => {
    const h = await setupHybrid()
    h.registerStandardTools(h.preset.ctx)
    const agent = await h.spawnAgent()

    const directOk = await h.runBatch(agent, [{ name: 'update_plan', args: { input: 'step 1' } }])
    expect(directOk.results[0]!.result).toMatchObject({
      isError: false,
      value: { tool: 'update_plan', input: 'step 1' },
    })

    const directSdkRejected = await h.runBatch(agent, [{ name: 'read', args: { input: 'a.ts' } }])
    expect(directSdkRejected.results[0]!.result).toMatchObject({
      isError: true,
      error: { info: { code: 'UNKNOWN_TOOL' } },
    })
    expect(directSdkRejected.results[0]!.result.error?.message).toContain('run_code')

    const nestedDirectRejected = await h.runBatch(agent, [{
      name: 'run_code',
      args: { description: 'Attempt nested direct call', code: 'return await tools.apply_patch({ input: "x" })' },
    }])
    expect(nestedDirectRejected.results[0]!.result.isError).toBe(true)
  })

  it('batches SDK calls via Promise.all, logs ptc-dispatch events, and forwards images, context, and concludeTurn', async () => {
    const h = await setupHybrid()
    h.registerStandardTools(h.preset.ctx)
    h.preset.ctx.get('tools')!.register(defineTool({
      name: 'inspect_chart',
      description: 'Return image, extra context, and conclude turn.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
        render: () => [{ type: 'image', attachment: stubImageRef() }],
      },
      execute: async (_args, exec) => {
        exec.deferContext(createUserMessage({ content: [{ type: 'text', text: 'nested hint' }], source: { kind: 'user' } }))
        exec.concludeTurn()
        return { ok: true }
      },
    }))

    const agent = await h.spawnAgent()
    const batch = await h.runBatch(agent, [{
      name: 'run_code',
      args: {
        description: 'Batch read, grep, and inspect chart',
        code: [
          'const [a, b] = await Promise.all([tools.read({ input: "a.ts" }), tools.grep({ input: "foo" })]);',
          'const chart = await tools.inspect_chart({});',
          'console.log("batched");',
          'return { a, b, chart };',
        ].join('\n'),
      },
    }])

    expect(batch.results[0]!.result).toMatchObject({
      isError: false,
      value: {
        logs: ['batched'],
        result: {
          a: { tool: 'read', input: 'a.ts' },
          b: { tool: 'grep', input: 'foo' },
          chart: { ok: true },
        },
      },
    })
    expect(batch.concluded).toBe(true)
    expect(batch.additionalContexts).toHaveLength(2)
    expect(batch.additionalContexts[0]!.source).toEqual({ kind: 'ptc-mode' })
    expect(batch.additionalContexts[0]!.content[0]).toMatchObject({ type: 'image', attachment: stubImageRef() })
    expect(batch.additionalContexts[1]!.content[0]).toEqual({ type: 'text', text: 'nested hint' })

    const events = agent.session.snapshotEvents()
    const starts = events.filter(event => event.type === 'tool/ptc-dispatch-start')
    const ends = events.filter(event => event.type === 'tool/ptc-dispatch')
    expect(starts).toHaveLength(3)
    expect(ends).toHaveLength(3)
    expect(ends.map(event => event.data.subCallId)).toEqual(starts.map(event => event.data.subCallId))
    for (const event of ends) {
      expect(event.data.parentCallId).toBe(batch.results[0]!.callId)
      expect(event.data.isError).toBe(false)
    }
  })

  it('settles mixed direct + run_code batch in exact call order with durable records', async () => {
    const h = await setupHybrid()
    h.registerStandardTools(h.preset.ctx)
    const agent = await h.spawnAgent()

    const batch = await h.runBatch(agent, [
      { name: 'update_plan', args: { input: 'plan' } },
      { name: 'run_code', args: { description: 'Read file via SDK', code: 'return await tools.read({ input: "index.ts" })' } },
      { name: 'apply_patch', args: { input: 'patch' } },
    ])

    expect(batch.results.map(entry => entry.result.isError)).toEqual([false, false, false])
    expect(batch.results.map(entry => entry.result.value)).toEqual([
      { tool: 'update_plan', input: 'plan' },
      { logs: [], result: { tool: 'read', input: 'index.ts' } },
      { tool: 'apply_patch', input: 'patch' },
    ])

    const events = agent.session.snapshotEvents()
    const calls = events.filter(event => event.type === 'tool/call')
    const results = events.filter(event => event.type === 'tool/result')
    expect(calls.map(event => event.data.name)).toEqual(['update_plan', 'run_code', 'apply_patch'])
    expect(results.map(event => event.data.message.toolCallId)).toEqual(calls.map(event => event.data.callId))
  })

  it('applies standalone deferredTools fallback via activate_tools when codex-tool-policy is absent', async () => {
    const h = await setupHybrid({ hiddenTools: ['todo_write'], deferredTools: ['workflow', 'goal'] })
    h.registerStandardTools(h.preset.ctx)
    for (const extra of ['todo_write', 'workflow', 'goal']) {
      h.preset.ctx.get('tools')!.register(defineTool({
        name: extra,
        description: `Run ${extra}.`,
        parameters: {},
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
        execute: async () => ({}),
      }))
    }

    const agent = await h.spawnAgent()
    const step1 = ToolStep.capture(h.ctx.tools, agent)
    const prompt1 = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step1 })
    const wireNames1 = prompt1.tools.map(tool => tool.name)
    expect(wireNames1).toContain('activate_tools')
    expect(wireNames1).not.toContain('todo_write')
    expect(wireNames1).not.toContain('workflow')
    expect(wireNames1).not.toContain('goal')
    expect(h.ctx.tools.getAll(agent).some(tool => tool.name === 'todo_write')).toBe(false)
    expect(prompt1.sections.find(section => section.name === 'codex:deferred-tools')?.text)
      .toContain('- `goal`:')

    const activation = await h.runBatch(agent, [{ name: 'activate_tools', args: { names: ['workflow'] } }])
    expect(activation.results[0]!.result).toMatchObject({
      isError: false,
      value: { activated: ['workflow'], alreadyActive: [], unknown: [] },
    })

    const step2 = ToolStep.capture(h.ctx.tools, agent)
    const wireNames2 = step2.declarations.map(tool => projectToolSchema(tool, false).name)
    expect(wireNames2).toContain('workflow')
    expect(wireNames2).not.toContain('goal')
  })

  it('documents read.limit hard cap in tools:sdk without duplicating explicit bounds', () => {
    const sdk = renderHybridToolsSdk([
      {
        name: 'read',
        description: 'Read a UTF-8 text file and return line-numbered content.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['file_path'],
          properties: {
            file_path: { type: 'string', description: 'Path to read.' },
            offset: { type: 'number', description: '1-based first line to return. Defaults to 1.' },
            limit: { type: 'number', description: 'Maximum number of lines to return. Defaults to 2000.' },
          },
        },
        output: { type: 'object', additionalProperties: false, properties: {} },
      },
    ])
    expect(sdk).toContain('Maximum number of lines to return. Defaults to 2000. Hard max: <= 2000 (paginate with offset).')

    const customCapSdk = renderHybridToolsSdk([
      {
        name: 'read',
        description: 'Read file.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'number', description: 'Maximum number of lines to return. Defaults to 500.' },
          },
        },
        output: { type: 'object', additionalProperties: false, properties: {} },
      },
    ])
    expect(customCapSdk).toContain('Defaults to 500. Hard max: <= 500 (paginate with offset).')

    const alreadyBoundedSdk = renderHybridToolsSdk([
      {
        name: 'read',
        description: 'Read file.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'number', description: 'Lines to return (<= 2000). Defaults to 2000.' },
          },
        },
        output: { type: 'object', additionalProperties: false, properties: {} },
      },
    ])
    expect(alreadyBoundedSdk).not.toContain('Hard max:')
  })

  it('exposes Agent-own cua_run_code directly on the wire without nesting it in tools:sdk', async () => {
    const h = await setupHybrid()
    h.registerStandardTools(h.preset.ctx)
    const agent = await h.spawnAgent()
    agent.ctx.get('tools')!.register(defineTool({
      name: 'cua_run_code',
      description: 'Run desktop CUA program.',
      parameters: { code: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
        render: () => [{ type: 'text', text: '{"ok":true}' }],
      },
      execute: async () => ({ ok: true }),
    }))

    const step = ToolStep.capture(h.ctx.tools, agent)
    const assembled = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step })
    expect(assembled.tools.map(tool => tool.name)).toContain('cua_run_code')
    expect(assembled.sections.find(section => section.name === 'tools:sdk')?.text).not.toContain('cua_run_code')

    const direct = await h.runBatch(agent, [{ name: 'cua_run_code', args: { code: 'return 1' } }])
    expect(direct.results[0]!.result).toMatchObject({ isError: false, value: { ok: true } })
  })

  it('returns PtcImage for cua/read_image and PtcInspectableValue for text-only SDK tools inside run_code', async () => {
    const h = await setupHybrid()
    h.registerStandardTools(h.preset.ctx)
    const ref = stubImageRef()
    h.ctx.provide('attachments', {
      imageHostPath: (r: { attachmentId: string }) => (r.attachmentId === ref.attachmentId ? '/host/att-hybrid-1.png' : undefined),
    } as never)
    h.ctx.provide('fs', {
      processPathFromHostPath: (hostPath: string) => hostPath.replace('/host/', '/sandbox/'),
    } as never)
    h.preset.ctx.get('tools')!.register(defineTool({
      name: 'cua',
      description: 'Raw CUA screenshot tool.',
      parameters: { method: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
        render: () => [{ type: 'text', text: '{"windowId":"w1"}' }, { type: 'image', attachment: ref }],
      },
      execute: async () => ({ ok: true }),
    }))

    const agent = await h.spawnAgent()
    // Calling raw tools.cua without inspect() keeps screenshot out of model context.
    const silent = await h.runBatch(agent, [{
      name: 'run_code',
      args: {
        description: 'Capture screenshot without inspecting',
        code: 'const img = await tools.cua({ method: "screenshot" }); return { path: img.path, id: img.attachment.attachmentId }',
      },
    }])
    expect(silent.results[0]!.result).toMatchObject({
      isError: false,
      value: { result: { path: '/sandbox/att-hybrid-1.png', id: ref.attachmentId } },
    })
    expect(silent.additionalContexts).toHaveLength(0)

    // Calling inspect(img) and inspect(readRes) emits selected image and formatted text.
    const inspected = await h.runBatch(agent, [{
      name: 'run_code',
      args: {
        description: 'Inspect screenshot and read result',
        code: [
          'const img = await tools.cua({ method: "screenshot" });',
          'const doc = await tools.read({ input: "readme" });',
          'inspect(img, doc);',
          'return doc.tool;',
        ].join('\n'),
      },
    }])
    expect(inspected.results[0]!.result).toMatchObject({
      isError: false,
      value: {
        logs: [JSON.stringify({ tool: 'read', input: 'readme' })],
        result: 'read',
      },
    })
    expect(inspected.additionalContexts).toHaveLength(1)
    expect(inspected.additionalContexts[0]!.content).toEqual([{ type: 'image', attachment: ref }])
  })

  it.each(['before', 'after'] as const)('defers Agent-own cua_run_code and synchronizes computer-use:dsh-cua prompt when CUA attaches %s agent/created', async order => {
    const h = await setupHybrid({ deferredTools: ['cua_run_code'] })
    h.registerStandardTools(h.preset.ctx)
    h.ctx.provide('cuaEnabled', true as never)

    const attachCua = (agent: Agent) => {
      agent.ctx.get('tools')!.register(defineTool({
        name: 'cua_run_code',
        description: 'Run desktop CUA program.',
        parameters: {},
        output: { schema: { type: 'object', properties: { ran: { type: 'boolean', required: true } }, additionalProperties: false }, render: () => [] },
        execute: async () => ({ ran: true }),
      }))
      agent.ctx.get('systemPrompt')!.section({
        name: 'computer-use:dsh-cua',
        order: 3000,
        text: 'CUA full instructions (~3300 tokens).',
      })
    }

    if (order === 'before') {
      h.ctx.on('agent/created', ({ agent }) => { attachCua(agent) }, { prepend: true })
    }
    const agent = await h.spawnAgent()
    if (order === 'after') {
      attachCua(agent)
    }

    // Initially deferred: cua_run_code hidden from wire, computer-use:dsh-cua suppressed.
    const step1 = ToolStep.capture(h.ctx.tools, agent)
    const prompt1 = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step1 })
    expect(prompt1.tools.map(tool => tool.name)).toContain('activate_tools')
    expect(prompt1.tools.map(tool => tool.name)).not.toContain('cua_run_code')
    expect(prompt1.sections.some(section => section.name === 'computer-use:dsh-cua')).toBe(false)
    expect(prompt1.sections.find(section => section.name === 'codex:deferred-tools')?.text).toContain('`cua_run_code`')

    // Activate cua_run_code: both tool and computer-use:dsh-cua become active on the next step.
    const activate = await h.runBatch(agent, [{ name: 'activate_tools', args: { names: ['cua_run_code'] } }])
    expect(activate.results[0]!.result).toMatchObject({
      isError: false,
      value: { activated: ['cua_run_code'], alreadyActive: [], unknown: [] },
    })
    const step2 = ToolStep.capture(h.ctx.tools, agent)
    const prompt2 = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step2 })
    expect(prompt2.tools.map(tool => tool.name)).toContain('cua_run_code')
    expect(prompt2.sections.some(section => section.name === 'computer-use:dsh-cua')).toBe(true)

    const ran = await h.runBatch(agent, [{ name: 'cua_run_code', args: {} }])
    expect(ran.results[0]!.result).toMatchObject({ isError: false, value: { ran: true } })

    // Advance past DEFERRED_RECENT_TURN_WINDOW and complete compaction -> cold reclamation unloads both.
    agent.session.append('turn/start', { turn: 6 })
    agent.session.append('compaction/start', { compactionId: 'cmp-cua', turn: 6 })
    agent.session.append('compaction/summary', {
      compactionId: 'cmp-cua',
      summary: [{ type: 'text', text: 'Summary.' }],
      shadowedRange: { start: 1, end: 5 },
      shadowedSeqs: [1],
      shadowedTokenCount: 100,
      provider: 'test',
      model: 'test',
      maxTokens: 1000,
      rawOutput: [{ type: 'text', text: 'Summary.' }],
      llmStreamCall: true,
    } as never)
    agent.session.append('compaction/end', { compactionId: 'cmp-cua', turn: 6 })

    const step3 = ToolStep.capture(h.ctx.tools, agent)
    const prompt3 = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step3 })
    expect(prompt3.tools.map(tool => tool.name)).not.toContain('cua_run_code')
    expect(prompt3.sections.some(section => section.name === 'computer-use:dsh-cua')).toBe(false)
  })

  it('exposes dualTools on both wire and tools:sdk, keeps inspect working, and compacts tool:grep guidance', async () => {
    const h = await setupHybrid({ enableInspect: true, compactSdk: true, dualTools: ['grep', 'run_code'] })
    const tools = h.preset.ctx.get('tools')!
    for (const toolName of ['bash', 'read', 'glob']) {
      tools.register(defineTool({
        name: toolName,
        description: `Run ${toolName}`,
        parameters: { input: { type: 'string' } },
        isConcurrencySafe: () => toolName !== 'bash',
        output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
        execute: async args => ({ tool: toolName, input: args.input }),
      }))
    }
    tools.register(defineTool({
      name: 'grep',
      description: 'Search file contents with a ripgrep regex.',
      parameters: {
        pattern: { type: 'string', required: true },
        path: { type: 'string' },
        include: { type: 'string' },
      },
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            matches: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  path: { type: 'string', required: true },
                  lineNumber: { type: 'integer', required: true },
                  line: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async args => ({
        matches: [{ path: args.path ?? 'src/a.ts', lineNumber: 7, line: `hit:${args.pattern}` }],
      }),
    }))
    h.preset.ctx.get('systemPrompt')!.section({
      name: 'tool:grep',
      order: 100,
      text: 'Use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context.',
    })

    const agent = await h.spawnAgent()
    const step = ToolStep.capture(h.ctx.tools, agent)
    const assembled = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step })

    const wireNames = assembled.tools.map(tool => tool.name)
    expect(wireNames).toContain('grep')
    expect(wireNames).toContain('inspect')
    expect(wireNames).toContain('run_code')
    expect(wireNames).not.toContain('read')
    expect(wireNames).not.toContain('glob')

    const sdkText = assembled.sections.find(section => section.name === 'tools:sdk')!.text
    expect(sdkText).toContain('grep(args:')
    expect(sdkText).toContain('read(args:')
    expect(sdkText).not.toContain('bash(args:')
    expect(sdkText).not.toContain('inspect(args:')
    expect(sdkText).not.toContain('run_code(args:')

    expect(assembled.sections.find(section => section.name === 'tool:grep')?.text)
      .toBe('Search via `grep`, `inspect` (search), or SDK `tools.grep`, not shell.')

    const direct = await h.runBatch(agent, [{ name: 'grep', args: { pattern: 'alpha' } }])
    expect(direct.results[0]!.result).toMatchObject({
      isError: false,
      value: { matches: [{ path: 'src/a.ts', lineNumber: 7, line: 'hit:alpha' }] },
    })

    const nested = await h.runBatch(agent, [{
      name: 'run_code',
      args: {
        description: 'Call dual grep inside run_code',
        code: 'return (await tools.grep({ pattern: "beta" })).matches[0].line',
      },
    }])
    expect(nested.results[0]!.result).toMatchObject({
      isError: false,
      value: { result: 'hit:beta' },
    })

    const inspected = await h.runBatch(agent, [{
      name: 'inspect',
      args: { search: { pattern: 'gamma', context: 0 } },
    }])
    expect(inspected.results[0]!.result.isError).toBe(false)
    expect(inspected.results[0]!.result.value).toContain('hit:gamma')

    const blockedDirect = await h.runBatch(agent, [{
      name: 'run_code',
      args: {
        description: 'Reject non-dual direct tool inside run_code',
        code: 'return await tools.bash({ input: "nope" })',
      },
    }])
    expect(blockedDirect.results[0]!.result.isError).toBe(true)
  })

  it('synchronizes hide and defer overlays across both wire and SDK for dualTools', async () => {
    const hHidden = await setupHybrid({ dualTools: ['grep'], hiddenTools: ['grep'] })
    hHidden.registerStandardTools(hHidden.preset.ctx)
    const hiddenAgent = await hHidden.spawnAgent()
    const hiddenPrompt = await hHidden.ctx.systemPrompt.assemble({
      scope: hiddenAgent,
      agent: hiddenAgent,
      toolStep: ToolStep.capture(hHidden.ctx.tools, hiddenAgent),
    })
    expect(hiddenPrompt.tools.map(tool => tool.name)).not.toContain('grep')
    expect(hiddenPrompt.sections.find(section => section.name === 'tools:sdk')?.text).not.toContain('grep')

    const hDeferred = await setupHybrid({ dualTools: ['grep'], deferredTools: ['grep'] })
    hDeferred.registerStandardTools(hDeferred.preset.ctx)
    const deferredAgent = await hDeferred.spawnAgent()
    const before = await hDeferred.ctx.systemPrompt.assemble({
      scope: deferredAgent,
      agent: deferredAgent,
      toolStep: ToolStep.capture(hDeferred.ctx.tools, deferredAgent),
    })
    expect(before.tools.map(tool => tool.name)).not.toContain('grep')
    expect(before.sections.find(section => section.name === 'tools:sdk')?.text).not.toContain('grep')

    const activated = await hDeferred.runBatch(deferredAgent, [{ name: 'activate_tools', args: { names: ['grep'] } }])
    expect(activated.results[0]!.result).toMatchObject({
      isError: false,
      value: { activated: ['grep'], alreadyActive: [], unknown: [] },
    })

    const after = await hDeferred.ctx.systemPrompt.assemble({
      scope: deferredAgent,
      agent: deferredAgent,
      toolStep: ToolStep.capture(hDeferred.ctx.tools, deferredAgent),
    })
    expect(after.tools.map(tool => tool.name)).toContain('grep')
    expect(after.sections.find(section => section.name === 'tools:sdk')?.text).toContain('grep')

    const both = await hDeferred.runBatch(deferredAgent, [
      { name: 'grep', args: { input: 'wire' } },
      { name: 'run_code', args: { description: 'Nested deferred dual grep', code: 'return (await tools.grep({ input: "sdk" })).input' } },
    ])
    expect(both.results[0]!.result).toMatchObject({ isError: false, value: { tool: 'grep', input: 'wire' } })
    expect(both.results[1]!.result).toMatchObject({ isError: false, value: { result: 'sdk' } })
  })

  it('appends a JS escaping hint only when tools.grep fails with a regex parse error inside run_code', async () => {
    const setupGrepError = async (dual: boolean) => {
      const h = await setupHybrid({ dualTools: dual ? ['grep'] : [] })
      h.preset.ctx.get('tools')!.register(defineTool({
        name: 'grep',
        description: 'Failing grep fixture',
        parameters: { pattern: { type: 'string', required: true } },
        output: { schema: { type: 'json' }, render: () => [] },
        execute: async args => {
          if (args.pattern === 'missing') throw new Error('path not found')
          throw new Error('grep pattern rejected by ripgrep: rg: regex parse error: unclosed group')
        },
      }))
      const agent = await h.spawnAgent()
      return { h, agent }
    }

    const dualCase = await setupGrepError(true)
    const nestedDualErr = await dualCase.h.runBatch(dualCase.agent, [{
      name: 'run_code',
      args: { description: 'Bad grep regex in run_code', code: 'return await tools.grep({ pattern: "foo(" })' },
    }])
    const nestedDualText = nestedDualErr.results[0]!.result.error?.message ?? ''
    expect(nestedDualText).toContain('regex parse error')
    expect(nestedDualText).toContain('String.raw')
    expect(nestedDualText).toContain('direct `grep`')

    const directErr = await dualCase.h.runBatch(dualCase.agent, [{ name: 'grep', args: { pattern: 'foo(' } }])
    expect(directErr.results[0]!.result.error?.message ?? '').not.toContain('String.raw')

    const otherErr = await dualCase.h.runBatch(dualCase.agent, [{
      name: 'run_code',
      args: { description: 'Non-regex grep error', code: 'return await tools.grep({ pattern: "missing" })' },
    }])
    expect(otherErr.results[0]!.result.error?.message ?? '').not.toContain('String.raw')

    const sdkOnlyCase = await setupGrepError(false)
    const nestedSdkErr = await sdkOnlyCase.h.runBatch(sdkOnlyCase.agent, [{
      name: 'run_code',
      args: { description: 'Bad grep regex in SDK-only mode', code: 'return await tools.grep({ pattern: "foo(" })' },
    }])
    const nestedSdkText = nestedSdkErr.results[0]!.result.error?.message ?? ''
    expect(nestedSdkText).toContain('String.raw')
    expect(nestedSdkText).not.toContain('direct `grep`')
  })

  it('allows omitting run_code description and falls back to default UI title', async () => {
    const h = await setupHybrid({ compactSdk: true })
    h.registerStandardTools(h.preset.ctx)
    const agent = await h.spawnAgent()
    const runCode = agent.ctx.get('tools')!.get('run_code', agent)!
    const required = (runCode.parameters as { required?: string[] }).required ?? []
    expect(required).toEqual(['code'])
    expect(runCode.presentCall?.({ code: 'return 1' } as never)).toMatchObject({ title: 'Run code' })
    expect(runCode.presentCall?.({ code: 'return 1', description: '   ' } as never)).toMatchObject({ title: 'Run code' })
    expect(runCode.presentCall?.({ code: 'return 1', description: 'Check status' } as never)).toMatchObject({ title: 'Check status' })

    const batch = await h.runBatch(agent, [
      { name: 'run_code', args: { code: 'return (await tools.read({ input: "ok" })).input' } },
      { name: 'run_code', args: { description: '   ', code: 'return 42' } },
    ])
    expect(batch.results[0]!.result).toMatchObject({ isError: false, value: { result: 'ok' } })
    expect(batch.results[1]!.result).toMatchObject({ isError: false, value: { result: 42 } })
  })

  it('compacts stock bash wire schema and compact SDK signatures for dual bash/pwsh/apply_patch', async () => {
    const h = await setupHybrid({ enableInspect: true, compactSdk: true, dualTools: ['grep', 'bash', 'apply_patch'] })
    const tools = h.preset.ctx.get('tools')!
    const stockBash = defineTool({
      name: 'bash',
      description: 'Execute a bash command (`bash -c`) and return its stdout/stderr. Long boilerplate.',
      parameters: {
        description: { type: 'string', description: 'Long UI summary description with many examples.' },
        command: { type: 'string', required: true, description: 'The bash command to execute.' },
        run_in_background: { type: 'boolean', description: 'Long bg desc.' },
        sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'Long sandbox desc.' },
        justification: { type: 'string', description: 'Long justification desc.' },
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: { stdout: { type: 'string' } } }, render: () => [] },
      execute: async args => ({ stdout: `ran:${args.command}` }),
    })
    const stockPatch = defineTool({
      name: 'apply_patch',
      description: 'Edits files using Codex patch syntax with Begin/End Patch markers.',
      parameters: { input: { type: 'string', required: true, description: 'The complete patch text.' } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } }, render: () => [] },
      execute: async args => ({ ok: args.input.length > 0 }),
    })
    tools.register(stockBash)
    tools.register(stockPatch)

    const agent = await h.spawnAgent()
    const b1 = agent.ctx.get('tools')!.get('bash', agent)!
    const b2 = agent.ctx.get('tools')!.getAll(agent).find(t => t.name === 'bash')!
    expect(b1).toBe(b2)
    expect(b1.origin).toBe(stockBash)
    expect(b1.description).toContain('Run `bash -c` in a fresh shell')
    expect(b1.description).toContain('${VAR:?}')
    const bp = b1.parameters as { properties: { description: { description: string }; command: { description: string } } }
    expect(bp.properties.description.description).toBe('5-10 word UI summary.')
    expect(bp.properties.command.description).toBe('Bash command.')

    const step = ToolStep.capture(h.ctx.tools, agent)
    const assembled = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step })
    const hybridText = assembled.sections.find(section => section.name === 'tools:hybrid')?.text ?? ''
    expect(hybridText).toContain('Dual tools (`apply_patch`, `bash`) work both directly and in `run_code`.')
    const sdkText = assembled.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    expect(sdkText).toContain('bash(args: {command:string,description?:string,justification?:string,run_in_background?:boolean,sandbox_permissions?:"workspace-write" | "danger-full-access"})')
    expect(sdkText).toContain('apply_patch(args: {input:string})')
    expect(sdkText).toContain('Codex patch (`*** Begin Patch`')

    const batch = await h.runBatch(agent, [{
      name: 'run_code',
      args: {
        code: [
          'const patched = await tools.apply_patch({ input: "*** Begin Patch\\n*** End Patch" });',
          'const out = await tools.bash({ command: "pytest" });',
          'return { patched, out };',
        ].join('\n'),
      },
    }])
    expect(batch.results[0]!.result).toMatchObject({
      isError: false,
      value: { result: { patched: { ok: true }, out: { stdout: 'ran:pytest' } } },
    })
  })

  it('strips canonical escalation fields from confined SDK tools, propagates run_code escalation, and configures scoped-repl discardCompletion', async () => {
    const h = await setupHybrid({ enableInspect: true, compactSdk: true, dualTools: ['grep', 'bash'] })
    const runtime = h.ctx.get('ptcRuntime') as unknown as {
      programFormat?: string
      sandboxMode?: string
      resolve: (req: PtcRunRequest) => PtcRunSpec
      run: (spec: PtcRunSpec) => Promise<PtcRunResult>
    }
    runtime.programFormat = 'scoped-repl'
    runtime.sandboxMode = 'workspace-write'
    const resolvedRequests: PtcRunRequest[] = []
    const origResolve = runtime.resolve.bind(runtime)
    runtime.resolve = (req: PtcRunRequest) => {
      resolvedRequests.push(req)
      return origResolve(req)
    }
    const origRun = runtime.run.bind(runtime)
    runtime.run = async (spec: PtcRunSpec) => {
      const res = await origRun(spec)
      return { ...res, outputTruncated: true }
    }

    const registeredModes: Array<{ token: symbol; mode: string; released: boolean }> = []
    h.ctx.provide('sandboxPolicy', {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/workspace' }),
      registerExecutionMode: (token: symbol, mode: string) => {
        const entry = { token, mode, released: false }
        registeredModes.push(entry)
        return () => { entry.released = true }
      },
    } as never)
    h.ctx.provide('approval', {
      request: async () => 'allowed-once',
    } as never)

    const tools = h.preset.ctx.get('tools')!
    tools.register(defineTool({
      name: 'bash',
      description: 'Execute a bash command (`bash -c`) and return its stdout/stderr.',
      parameters: {
        command: { type: 'string', required: true },
        description: { type: 'string', required: true },
        ...ESCALATION_SCHEMA_FIELDS.command,
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } }, render: () => [] },
      execute: async () => ({ ok: true }),
    }))
    tools.register(defineTool({
      name: 'write',
      description: 'Create or fully replace a UTF-8 text file.',
      parameters: {
        file_path: { type: 'string', required: true },
        content: { type: 'string', required: true },
        ...ESCALATION_SCHEMA_FIELDS.write,
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } } }, render: () => [] },
      execute: async () => ({ path: 'a.txt' }),
    }))

    const agent = await h.spawnAgent()
    const step = ToolStep.capture(h.ctx.tools, agent)
    const assembled = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolStep: step })
    const sdkText = assembled.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    expect(sdkText).toContain('Emit via `inspect(...values)`')
    expect(sdkText).toContain('bash(args: {command:string,description:string})')
    expect(sdkText).toContain('write(args: {file_path:string,content:string})')
    expect(sdkText).not.toContain('sandbox_permissions')
    expect(sdkText).not.toContain('justification')

    const batch = await h.runBatch(agent, [{
      name: 'run_code',
      args: {
        code: 'await tools.bash({ command: "echo ok", description: "Echo ok" })',
        sandbox_permissions: 'danger-full-access',
        justification: 'Need host access for test.',
      },
    }])
    expect(batch.results[0]!.result.isError).toBe(false)
    expect(resolvedRequests.at(-1)?.discardCompletion).toBe(true)
    expect(registeredModes).toHaveLength(1)
    expect(registeredModes[0]!.mode).toBe('danger-full-access')
    expect(registeredModes[0]!.released).toBe(true)
    const renderedText = batch.results[0]!.result.content.map(c => c.type === 'text' ? c.text : '').join('\n')
    expect(renderedText).toContain('Output was truncated')
  })
})
