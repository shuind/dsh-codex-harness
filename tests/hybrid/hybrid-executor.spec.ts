import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as FsTools from '@deepseek-ai/dsh-tool-fs'
import * as SearchTools from '@deepseek-ai/dsh-tool-fs-search'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { createAssistantMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import CodexHybridExecutorPlugin from '../../src/entries/hybrid-executor.ts'
import { renderHybridToolsSdk } from '../../src/hybrid/hybrid-sdk.ts'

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
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjections)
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
      const logs: string[] = []
      const consoleStub = {
        log: (...parts: unknown[]) => {
          logs.push(parts.map(part => typeof part === 'string' ? part : JSON.stringify(part)).join(' '))
        },
      }
      try {
        const fn = new AsyncFunction('tools', 'console', spec.program)
        const value = await fn(spec.bindings[0]!.functions, consoleStub)
        return { logs, ...(value === undefined ? {} : { value: value as PtcRunResult['value'] }) }
      } catch (error: unknown) {
        return { logs, error: { kind: 'exception', message: error instanceof Error ? error.message : String(error) } }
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
    const session = ctx.sessions.create(id)
    const agent = { id, session, status: 'idle', options: { provider: 'test', model: 'test' } } as Agent
    const scoped = createScope(ctx, agent)
    bindScopeParent(agent, presetKey)
    Object.assign(agent, { ctx: scoped.ctx })
    await scoped.ctx.get('agents')!.register(agent)
    return agent
  }

  async function runBatch(
    agent: Agent,
    requests: ReadonlyArray<{ name: string; args: unknown }>,
    signal = new AbortController().signal,
  ) {
    const toolSet = await ctx.tools.resolve({ agent, signal, modelSelection: { provider: 'test', model: 'test' } })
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
      return await ctx.tools.execute({ agent, calls, signal, toolSet, log: { turn, step: 1 } })
    } finally {
      toolSet.dispose()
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
  it('partitions direct wire tools and tools:sdk cleanly and preserves explicit deferLoading', async () => {
    const h = await setupHybrid()
    h.registerStandardTools(h.preset.ctx)
    const agent = await h.spawnAgent()
    const toolSet = await h.ctx.tools.resolve({
      agent,
      signal: new AbortController().signal,
      modelSelection: { provider: 'test', model: 'test' },
    })
    try {
      const assembled = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolSet })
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
    } finally {
      toolSet.dispose()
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
    const step1 = await h.ctx.tools.resolve({
      agent,
      signal: new AbortController().signal,
      modelSelection: { provider: 'test', model: 'test' },
    })
    try {
      const prompt1 = await h.ctx.systemPrompt.assemble({ scope: agent, agent, toolSet: step1 })
      const wireNames1 = prompt1.tools.map(tool => tool.name)
      expect(wireNames1).toContain('activate_tools')
      expect(wireNames1).not.toContain('todo_write')
      expect(wireNames1).not.toContain('workflow')
      expect(wireNames1).not.toContain('goal')
      expect(h.ctx.tools.definitions(agent).some(tool => tool.name === 'todo_write')).toBe(false)
      expect(prompt1.sections.find(section => section.name === 'codex:deferred-tools')?.text)
        .toContain('- `goal`:')
    } finally {
      step1.dispose()
    }

    const activation = await h.runBatch(agent, [{ name: 'activate_tools', args: { names: ['workflow'] } }])
    expect(activation.results[0]!.result).toMatchObject({
      isError: false,
      value: { activated: ['workflow'], alreadyActive: [], unknown: [] },
    })

    const step2 = await h.ctx.tools.resolve({
      agent,
      signal: new AbortController().signal,
      modelSelection: { provider: 'test', model: 'test' },
    })
    try {
      const wireNames2 = h.ctx.tools.schemas(agent, step2).map(tool => tool.name)
      expect(wireNames2).toContain('workflow')
      expect(wireNames2).not.toContain('goal')
    } finally {
      step2.dispose()
    }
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
})
