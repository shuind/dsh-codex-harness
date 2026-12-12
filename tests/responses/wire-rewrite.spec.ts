import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply } from '../../src/entries/index.ts'
import { CODEX_SETTINGS_ENTRY, supportsApiProMode } from '../../src/contracts/settings.ts'
import { proModeStoreFor } from '../../src/presets/pro-mode-store.ts'
import {
  addCodexApplyPatch,
  addHostedWebSearch,
  applyRequestWireOptions,
  replaceRemoteCompactions,
  rewriteCodexApplyPatchHistory,
  rewriteCodexResponsesBody,
} from '../../src/responses/wire-rewrite.ts'
import { hostedWebSearchStream, installHostedWebSearch } from '../../src/responses/fetch-transport.ts'

async function collectChunks(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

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

describe('Codex Responses wire rewrites', () => {
  it('emits a native Responses hosted web_search tool and removes the local function tool', () => {
    const body = addHostedWebSearch({
      model: 'gpt-5.4',
      tools: [
        { type: 'function', name: 'web_search', parameters: {} },
        { type: 'function', name: 'apply_patch', parameters: {} },
      ],
    })
    expect(body.tools).toEqual([
      { type: 'function', name: 'apply_patch', parameters: {} },
      { type: 'web_search', external_web_access: true },
    ])
  })

  it('emits apply_patch as a Responses custom tool with the Codex Lark grammar', () => {
    const body = addCodexApplyPatch({
      model: 'gpt-5.4',
      tools: [{
        type: 'function',
        name: 'apply_patch',
        description: 'patch files',
        parameters: { type: 'object' },
      }, {
        type: 'function',
        name: 'exec_command',
      }],
    })
    expect(body.tools).toEqual([{
      type: 'custom',
      name: 'apply_patch',
      description: 'patch files',
      format: expect.objectContaining({
        type: 'grammar',
        syntax: 'lark',
        definition: expect.stringContaining('start: begin_patch hunk+ end_patch'),
      }),
    }, {
      type: 'function',
      name: 'exec_command',
    }])
  })

  it('replays generic apply_patch history as Responses custom tool items', () => {
    const patch = '*** Begin Patch\n*** Add File: note.txt\n+hello\n*** End Patch'
    expect(rewriteCodexApplyPatchHistory({
      input: [
        {
          type: 'function_call',
          id: 'fc-1',
          call_id: 'call-1',
          name: 'apply_patch',
          arguments: JSON.stringify({ input: patch }),
        },
        { type: 'function_call_output', call_id: 'call-1', output: 'ok' },
      ],
    })).toEqual({
      input: [
        {
          type: 'custom_tool_call',
          id: 'fc-1',
          call_id: 'call-1',
          name: 'apply_patch',
          input: patch,
        },
        { type: 'custom_tool_call_output', call_id: 'call-1', output: 'ok' },
      ],
    })
  })

  it('composes hosted search, compaction, and apply_patch rewrites at one wire boundary', () => {
    const body = rewriteCodexResponsesBody({
      model: 'gpt-5.4',
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<codex-remote-compaction>opaque</codex-remote-compaction>' }],
      }],
      tools: [
        { type: 'function', name: 'web_search' },
        { type: 'function', name: 'apply_patch', description: 'patch files', parameters: {} },
      ],
    })
    expect(body.tools).toEqual([
      { type: 'custom', name: 'apply_patch', description: 'patch files', format: expect.any(Object) },
      { type: 'web_search', external_web_access: true },
    ])
    expect(body.input).toEqual([{ type: 'compaction', encrypted_content: 'opaque' }])
  })

  it('keeps disabled hosted and custom-tool capabilities on the generic Responses path', () => {
    const body = rewriteCodexResponsesBody({
      model: 'gpt-5.4',
      tools: [
        { type: 'function', name: 'web_search' },
        { type: 'function', name: 'apply_patch', description: 'patch files', parameters: {} },
      ],
    }, {
      hostedWebSearch: false,
      customApplyPatch: false,
    })
    expect(body.tools).toEqual([
      { type: 'function', name: 'web_search' },
      { type: 'function', name: 'apply_patch', description: 'patch files', parameters: {} },
    ])
  })

  it('leaves deferred web_search definitions untouched until activated', () => {
    const deferred = rewriteCodexResponsesBody({
      model: 'gpt-5.4',
      tools: [{ type: 'function', name: 'web_search', defer_loading: true }],
    })
    expect(deferred.tools).toEqual([{ type: 'function', name: 'web_search', defer_loading: true }])

    const active = rewriteCodexResponsesBody({
      model: 'gpt-5.4',
      tools: [{ type: 'function', name: 'web_search' }],
    })
    expect(active.tools).toEqual([{ type: 'web_search', external_web_access: true }])
  })

  it('restores a remote compaction item at the final Responses wire boundary', () => {
    expect(replaceRemoteCompactions({
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<compacted-summary><codex-remote-compaction>opaque</codex-remote-compaction></compacted-summary>' }],
      }],
    })).toEqual({
      input: [{ type: 'compaction', encrypted_content: 'opaque' }],
    })
  })

  it('limits hosted request rewriting to the Codex stream scope and preserves fallback errors', async () => {
    const originalFetch = globalThis.fetch
    const requests: object[] = []
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      requests.push(JSON.parse(await request.text()))
      return Response.json({ ok: true })
    }
    const dispose = installHostedWebSearch()
    try {
      await globalThis.fetch('https://relay.example/v1/responses', {
        method: 'POST',
        body: JSON.stringify({ model: 'gpt-5.4', tools: [{ type: 'function', name: 'web_search' }] }),
      })
      await (async function* () {
        yield* hostedWebSearchStream(async function* () {
          await globalThis.fetch('https://relay.example/v1/responses', {
            method: 'POST',
            body: JSON.stringify({ model: 'gpt-5.4', tools: [{ type: 'function', name: 'web_search' }] }),
          })
        })
      })().next()
    } finally {
      dispose()
      globalThis.fetch = originalFetch
    }
    expect(requests[0]).toEqual({ model: 'gpt-5.4', tools: [{ type: 'function', name: 'web_search' }] })
    expect(requests[1]).toEqual({
      model: 'gpt-5.4',
      tools: [{ type: 'web_search', external_web_access: true }],
    })
  })

  it('falls back to the untouched local request when hosted fetch throws', async () => {
    const originalFetch = globalThis.fetch
    const requests: object[] = []
    let calls = 0
    globalThis.fetch = async (input, init) => {
      calls += 1
      if (calls === 1) throw new TypeError('network unavailable')
      const request = new Request(input, init)
      requests.push(JSON.parse(await request.text()))
      return Response.json({ ok: true })
    }
    const dispose = installHostedWebSearch()
    try {
      await (async function* () {
        yield* hostedWebSearchStream(async function* () {
          await globalThis.fetch('https://relay.example/v1/responses', {
            method: 'POST',
            body: JSON.stringify({ model: 'gpt-5.4', tools: [{ type: 'function', name: 'web_search' }] }),
          })
        })
      })().next()
    } finally {
      dispose()
      globalThis.fetch = originalFetch
    }
    expect(calls).toBe(2)
    expect(requests).toEqual([{ model: 'gpt-5.4', tools: [{ type: 'function', name: 'web_search' }] }])
  })

  it('leaves GPT requests without Codex-managed tools untouched', async () => {
    const originalFetch = globalThis.fetch
    const requests: object[] = []
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      requests.push(JSON.parse(await request.text()))
      return Response.json({ ok: true })
    }
    const dispose = installHostedWebSearch()
    try {
      await (async function* () {
        yield* hostedWebSearchStream(async function* () {
          await globalThis.fetch('https://relay.example/v1/responses', {
            method: 'POST',
            body: JSON.stringify({ model: 'gpt-5.4', tools: [{ type: 'function', name: 'exec_command' }] }),
          })
        })
      })().next()
    } finally {
      dispose()
      globalThis.fetch = originalFetch
    }
    expect(requests).toEqual([{ model: 'gpt-5.4', tools: [{ type: 'function', name: 'exec_command' }] }])
  })

  it('forwards Fast service tier through the official Responses adapter boundary', async () => {
    const originalFetch = globalThis.fetch
    const requests: object[] = []
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      requests.push(JSON.parse(await request.text()))
      return Response.json({ ok: true })
    }
    const dispose = installHostedWebSearch()
    try {
      await (async function* () {
        yield* hostedWebSearchStream(async function* () {
          await globalThis.fetch('https://relay.example/v1/responses', {
            method: 'POST',
            body: JSON.stringify({
              model: 'gpt-5.4',
              tools: [{ type: 'function', name: 'exec_command' }],
            }),
          })
        }, { serviceTier: 'priority' })
      })().next()
    } finally {
      dispose()
      globalThis.fetch = originalFetch
    }
    expect(requests).toEqual([{
      model: 'gpt-5.4',
      tools: [{ type: 'function', name: 'exec_command' }],
      service_tier: 'priority',
    }])
  })

  it('rewrites apply_patch at the Responses wire boundary and preserves its raw input', async () => {
    const originalFetch = globalThis.fetch
    const requests: object[] = []
    const patch = '*** Begin Patch\n*** Add File: note.txt\n+hello\n*** End Patch'
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      requests.push(JSON.parse(await request.text()))
      return Response.json({ ok: true })
    }
    const dispose = installHostedWebSearch()
    try {
      await (async function* () {
        yield* hostedWebSearchStream(async function* () {
          await globalThis.fetch('https://relay.example/v1/responses', {
            method: 'POST',
            body: JSON.stringify({
              model: 'gpt-5.4',
              tools: [{ type: 'function', name: 'apply_patch', description: 'patch files', parameters: {} }],
              input: [
                {
                  type: 'function_call',
                  call_id: 'call-1',
                  name: 'apply_patch',
                  arguments: JSON.stringify({ input: patch }),
                },
                { type: 'function_call_output', call_id: 'call-1', output: 'ok' },
              ],
            }),
          })
        })
      })().next()
    } finally {
      dispose()
      globalThis.fetch = originalFetch
    }
    expect(requests).toEqual([{
      model: 'gpt-5.4',
      tools: [{
        type: 'custom',
        name: 'apply_patch',
        description: 'patch files',
        format: expect.objectContaining({ type: 'grammar', syntax: 'lark' }),
      }],
      input: [
        { type: 'custom_tool_call', call_id: 'call-1', name: 'apply_patch', input: patch },
        { type: 'custom_tool_call_output', call_id: 'call-1', output: 'ok' },
      ],
    }])
  })

  it('falls back to the untouched apply_patch request when custom tools are rejected', async () => {
    const originalFetch = globalThis.fetch
    const requests: object[] = []
    let calls = 0
    globalThis.fetch = async (input, init) => {
      calls += 1
      const request = new Request(input, init)
      const body = JSON.parse(await request.text())
      if (calls === 1) return new Response('custom tools unsupported', { status: 400 })
      requests.push(body)
      return Response.json({ ok: true })
    }
    const dispose = installHostedWebSearch()
    try {
      await (async function* () {
        yield* hostedWebSearchStream(async function* () {
          await globalThis.fetch('https://relay.example/v1/responses', {
            method: 'POST',
            body: JSON.stringify({
              model: 'gpt-5.4',
              tools: [{ type: 'function', name: 'apply_patch', description: 'patch files', parameters: {} }],
            }),
          })
        })
      })().next()
    } finally {
      dispose()
      globalThis.fetch = originalFetch
    }
    expect(calls).toBe(2)
    expect(requests).toEqual([{
      model: 'gpt-5.4',
      tools: [{ type: 'function', name: 'apply_patch', description: 'patch files', parameters: {} }],
    }])
  })

  it('matches only verified Pro-capable GPT-5.6–6.2 models (and dated snapshots) for API Pro mode and injects reasoning.mode cleanly', () => {
    for (const model of [
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6.2-sol-2026-11-17',
      'openai/gpt-6.2-sol',
      'GPT-6.2-Astra',
    ]) {
      expect(supportsApiProMode(model)).toBe(true)
    }
    for (const model of [
      'gpt-6.3-astra',
      'gpt-6.3-astra-2026-12-12',
      'gpt-5.6-cyber',
      'gpt-6.2-sol-pro',
      'gpt-5.6-sol-pro',
      'gpt-5.4',
      'gpt-5.5',
      'gpt-5.4-pro',
      'gpt-5.5-pro',
      'gpt-5.4-pro-2026-03-05',
      'gpt-4o',
      'deepseek-chat',
      '',
    ]) {
      expect(supportsApiProMode(model)).toBe(false)
    }

    expect(applyRequestWireOptions({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'high' },
      include: ['web_search_call.action.sources'],
    }, { reasoningMode: 'pro' })).toEqual({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'high', mode: 'pro', summary: 'auto' },
      include: ['web_search_call.action.sources', 'reasoning.encrypted_content'],
    })

    // Preserves explicit summary and existing reasoning.mode without duplicating include.
    expect(applyRequestWireOptions({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'xhigh', summary: 'detailed' },
      include: ['reasoning.encrypted_content'],
    }, { reasoningMode: 'pro' })).toEqual({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'xhigh', summary: 'detailed', mode: 'pro' },
      include: ['reasoning.encrypted_content'],
    })

    expect(applyRequestWireOptions({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'high', mode: 'standard' },
    }, { reasoningMode: 'pro' })).toEqual({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'high', mode: 'standard' },
    })

    // Never injects reasoning.mode on non-Pro models (gpt-6.3-astra, cyber, legacy -pro, older GPT).
    expect(applyRequestWireOptions({ model: 'gpt-6.3-astra' }, { reasoningMode: 'pro' })).toEqual({ model: 'gpt-6.3-astra' })
    expect(applyRequestWireOptions({ model: 'gpt-5.6-cyber' }, { reasoningMode: 'pro' })).toEqual({ model: 'gpt-5.6-cyber' })
    expect(applyRequestWireOptions({ model: 'gpt-5.4-pro' }, { reasoningMode: 'pro' })).toEqual({ model: 'gpt-5.4-pro' })
    expect(applyRequestWireOptions({ model: 'gpt-5.4' }, { reasoningMode: 'pro' })).toEqual({ model: 'gpt-5.4' })
  })

  it('gates ephemeral per-session Pro mode by sessionId, provider, purpose, and never downgrades on reasoning.mode errors', async () => {
    const originalFetch = globalThis.fetch
    const seen: Array<{ url: string; body: Record<string, unknown> }> = []
    let rejectProMode = false
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      const body = JSON.parse(await request.text()) as Record<string, unknown>
      seen.push({ url: request.url, body })
      if (rejectProMode) {
        return new Response(JSON.stringify({
          error: { message: 'Unsupported parameter: reasoning.mode is not available for this model' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return Response.json({ ok: true })
    }

    const listeners = new Map<string, Array<(...args: any[]) => unknown>>()
    const disposers: Array<() => void> = []
    const root = {}
    const ctx = {
      root,
      tools: { register: () => {} },
      systemPrompt: { section: () => {} },
      fs: { sandboxMode: undefined },
      get: (name: string) => name === 'settings'
        ? { describe: () => [{ ns: 'codex', value: CODEX_SETTINGS_ENTRY }] }
        : undefined,
      on: (event: string, listener: (...args: any[]) => unknown) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {}
      },
      effect: (factory: () => (() => void) | void) => {
        const off = factory()
        if (typeof off === 'function') disposers.push(off)
      },
      inject: () => {},
      logger: { warn: () => {} },
    } as unknown as Context

    apply(ctx, { codexCore: false })
    const llmStream = listeners.get('llm/stream')![0]!
    const store = proModeStoreFor(ctx)
    store.set('sess-pro', true)

    try {
      const invoke = async (options: Record<string, unknown>, url: string, body: Record<string, unknown>) => {
        let status: number | undefined
        const stream = llmStream(options, async function* () {
          const res = await globalThis.fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          status = res.status
        }) as AsyncIterable<unknown>
        await collectChunks(stream)
        return status
      }

      // 1) Official api.openai.com + enabled session -> reasoning.mode=pro + background=true + store=true
      await invoke(
        { provider: 'openai', model: 'gpt-6.2-sol', sessionId: 'sess-pro' },
        'https://api.openai.com/v1/responses',
        { model: 'gpt-6.2-sol', stream: true, store: false, reasoning: { effort: 'high' } },
      )
      expect(seen[0]!.body).toEqual({
        model: 'gpt-6.2-sol',
        stream: true,
        background: true,
        store: true,
        reasoning: { effort: 'high', mode: 'pro', summary: 'auto' },
        include: ['reasoning.encrypted_content'],
      })

      // 2) Different session (default OFF) -> untouched
      await invoke(
        { provider: 'openai', model: 'gpt-6.2-sol', sessionId: 'sess-other' },
        'https://api.openai.com/v1/responses',
        { model: 'gpt-6.2-sol', stream: true, store: false },
      )
      expect(seen[1]!.body).toEqual({ model: 'gpt-6.2-sol', stream: true, store: false })

      // 3) openai-codex subscription -> never sends reasoning.mode=pro
      await invoke(
        { provider: 'openai-codex', model: 'gpt-6.2-sol', sessionId: 'sess-pro' },
        'https://chatgpt.com/backend-api/codex/responses',
        { model: 'gpt-6.2-sol', stream: true, store: false },
      )
      expect(seen[2]!.body).toEqual({ model: 'gpt-6.2-sol', stream: true, store: false })

      // 4) Compaction auxiliary request -> never sends reasoning.mode=pro
      await invoke(
        { provider: 'openai', model: 'gpt-6.2-sol', sessionId: 'sess-pro', purpose: 'compaction' },
        'https://api.openai.com/v1/responses',
        { model: 'gpt-6.2-sol', stream: true, store: false },
      )
      expect(seen[3]!.body).toEqual({ model: 'gpt-6.2-sol', stream: true, store: false })

      // 5) Custom non-official endpoint -> never sends reasoning.mode=pro or background:true
      await invoke(
        { provider: 'custom-openai', model: 'gpt-6.2-sol', sessionId: 'sess-pro' },
        'https://relay.example/v1/responses',
        { model: 'gpt-6.2-sol', stream: true, store: false },
      )
      expect(seen[4]!.body).toEqual({
        model: 'gpt-6.2-sol',
        stream: true,
        store: false,
      })

      // 6) Server rejects reasoning.mode=pro -> surface 400 verbatim, do NOT silently downgrade or double-send
      rejectProMode = true
      const beforeReject = seen.length
      const status = await invoke(
        { provider: 'openai', model: 'gpt-6.2-sol', sessionId: 'sess-pro' },
        'https://api.openai.com/v1/responses',
        { model: 'gpt-6.2-sol', stream: true, store: false, tools: [{ type: 'function', name: 'web_search' }] },
      )
      expect(status).toBe(400)
      expect(seen.length - beforeReject).toBe(1)
    } finally {
      for (const dispose of disposers) dispose()
      globalThis.fetch = originalFetch
    }
    expect(store.get('sess-pro')).toBe(false)
  })
})
