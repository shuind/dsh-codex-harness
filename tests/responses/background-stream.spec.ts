import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  applyBackgroundStreamBody,
  isOfficialOpenAiResponsesUrl,
  wrapResilientBackgroundSseResponse,
} from '../../src/responses/background-stream.ts'

function resolveFromAnchor(anchorPath: string, relativePath: string): string {
  let current = anchorPath
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(current, relativePath)
    if (existsSync(candidate)) return candidate
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw new Error(`Unable to locate ${relativePath} from ${anchorPath}`)
}

const requireFromHere = createRequire(import.meta.url)
const piAiResponsesSharedPath = resolveFromAnchor(
  dirname(requireFromHere.resolve('@deepseek-ai/dsh-llm-pi-ai')),
  'node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js',
)
const openAiStreamingPath = resolveFromAnchor(
  dirname(piAiResponsesSharedPath),
  'node_modules/openai/core/streaming.mjs',
)

const { processResponsesStream } = await import(
  /* @vite-ignore */ pathToFileURL(piAiResponsesSharedPath).href
) as {
  processResponsesStream: (
    openaiStream: AsyncIterable<Record<string, unknown>>,
    output: Record<string, any>,
    stream: { push(event: unknown): void },
    model: Record<string, any>,
  ) => Promise<void>
}

const { Stream: OpenAiStream } = await import(
  /* @vite-ignore */ pathToFileURL(openAiStreamingPath).href
) as {
  Stream: {
    fromSSEResponse: (response: Response, controller: AbortController) => AsyncIterable<Record<string, unknown>>
  }
}

const ENCODER = new TextEncoder()

function sseFrame(eventType: string, payload: Record<string, unknown>): Uint8Array {
  return ENCODER.encode(`event: ${eventType}\ndata: ${JSON.stringify({ type: eventType, ...payload })}\n\n`)
}

async function* parseSseStreamToEvents(response: Response): AsyncGenerator<Record<string, unknown>> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let match = /\r?\n\r?\n/.exec(buffer)
      while (match !== null) {
        const frame = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        const dataLines = frame
          .split(/\r?\n/)
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart())
        if (dataLines.length > 0) {
          const raw = dataLines.join('\n')
          if (raw !== '' && raw !== '[DONE]') yield JSON.parse(raw) as Record<string, unknown>
        }
        match = /\r?\n\r?\n/.exec(buffer)
      }
    }
  } finally {
    reader.releaseLock()
  }
}

function makePiOutput() {
  return {
    role: 'assistant' as const,
    content: [] as any[],
    api: 'openai-responses' as const,
    provider: 'openai' as const,
    model: 'gpt-6.2-sol',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'pending' as const,
    timestamp: Date.now(),
  }
}

const TEST_MODEL = {
  id: 'gpt-6.2-sol',
  provider: 'openai',
  api: 'openai-responses',
  reasoning: true,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

describe('OpenAI Responses resilient background streaming transport', () => {
  it('matches only HTTPS official api.openai.com /responses URLs and mutates stream bodies cleanly', () => {
    expect(isOfficialOpenAiResponsesUrl('https://api.openai.com/v1/responses')).toBe(true)
    expect(isOfficialOpenAiResponsesUrl('https://API.OPENAI.COM/v1/responses/')).toBe(true)
    expect(isOfficialOpenAiResponsesUrl('http://api.openai.com/v1/responses')).toBe(false)
    expect(isOfficialOpenAiResponsesUrl('https://api.openai.com/v1/chat/completions')).toBe(false)
    expect(isOfficialOpenAiResponsesUrl('https://relay.example/v1/responses')).toBe(false)
    expect(isOfficialOpenAiResponsesUrl('https://chatgpt.com/backend-api/codex/responses')).toBe(false)

    expect(applyBackgroundStreamBody({ model: 'gpt-6.2-sol', stream: true, store: false })).toEqual({
      model: 'gpt-6.2-sol',
      stream: true,
      background: true,
      store: true,
    })
    expect(applyBackgroundStreamBody({ model: 'gpt-6.2-sol', stream: false, store: false })).toEqual({
      model: 'gpt-6.2-sol',
      stream: false,
      store: false,
    })
    expect(applyBackgroundStreamBody({ model: 'gpt-6.2-sol', stream: true, background: false, store: false })).toEqual({
      model: 'gpt-6.2-sol',
      stream: true,
      background: false,
      store: false,
    })
  })

  it('resumes mid-stream disconnects via starting_after without duplicating tokens and satisfies pi-ai', async () => {
    const resumeCalls: Array<{ url: string; auth: string | null; accept: string | null; contentType: string | null }> = []
    let pullCount = 0
    const initialBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1
        if (pullCount === 1) {
          controller.enqueue(sseFrame('response.created', {
            sequence_number: 1,
            response: { id: 'resp_resume_1', status: 'in_progress' },
          }))
          controller.enqueue(sseFrame('response.output_item.added', {
            sequence_number: 2,
            output_index: 0,
            item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] },
          }))
          controller.enqueue(sseFrame('response.output_text.delta', {
            sequence_number: 3,
            output_index: 0,
            delta: 'Hello ',
          }))
          // Simulate a mid-frame truncated chunk before the subsequent network drop.
          controller.enqueue(ENCODER.encode('event: response.output_text.delta\ndata: {"type":"response.out'))
          return
        }
        controller.error(new TypeError('network reset'))
      },
    })

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init)
      resumeCalls.push({
        url: req.url,
        auth: req.headers.get('authorization'),
        accept: req.headers.get('accept'),
        contentType: req.headers.get('content-type'),
      })
      const resumedBody = new ReadableStream<Uint8Array>({
        start(controller) {
          // Include overlapping sequence_number=3 to prove deduplication works.
          controller.enqueue(sseFrame('response.output_text.delta', {
            sequence_number: 3,
            output_index: 0,
            delta: 'Hello ',
          }))
          controller.enqueue(sseFrame('response.output_text.delta', {
            sequence_number: 4,
            output_index: 0,
            delta: 'world!',
          }))
          controller.enqueue(sseFrame('response.output_item.done', {
            sequence_number: 5,
            output_index: 0,
            item: {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Hello world!', annotations: [] }],
            },
          }))
          controller.enqueue(sseFrame('response.completed', {
            sequence_number: 6,
            response: {
              id: 'resp_resume_1',
              status: 'completed',
              output: [{
                type: 'message',
                id: 'msg_1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'Hello world!', annotations: [] }],
              }],
              usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
            },
          }))
          controller.close()
        },
      })
      return new Response(resumedBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const request = new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-test',
        'content-type': 'application/json',
        'openai-project': 'proj_123',
      },
      body: JSON.stringify({ model: 'gpt-6.2-sol', stream: true }),
    })
    const wrapped = wrapResilientBackgroundSseResponse(
      new Response(initialBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      request,
      fakeFetch,
      { reconnectBaseDelayMs: 5, pollIntervalMs: 5, wireKeepaliveIntervalMs: 5000, watchdogKeepaliveIntervalMs: 5000 },
    )

    const output = makePiOutput()
    const pushed: any[] = []
    await processResponsesStream(parseSseStreamToEvents(wrapped), output, { push: (e: any) => pushed.push(e) }, TEST_MODEL)

    expect(resumeCalls).toEqual([{
      url: 'https://api.openai.com/v1/responses/resp_resume_1?stream=true&starting_after=3',
      auth: 'Bearer sk-test',
      accept: 'text/event-stream',
      contentType: null,
    }])
    const textDeltas = pushed.filter(event => event.type === 'text_delta').map(event => event.delta)
    expect(textDeltas).toEqual(['Hello ', 'world!'])
    expect(output.responseId).toBe('resp_resume_1')
    expect(output.stopReason).toBe('stop')
    expect(output.content).toEqual([expect.objectContaining({ type: 'text', text: 'Hello world!' })])
    expect(output.usage.totalTokens).toBe(14)
  })

  it('ignores high-sequence keepalive events when tracking starting_after and deduplicating resumed frames', async () => {
    const resumeUrls: string[] = []
    let initialPull = 0
    const initialBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        initialPull += 1
        if (initialPull === 1) {
          controller.enqueue(sseFrame('response.created', {
            sequence_number: 1,
            response: { id: 'resp_keepalive_1', status: 'in_progress' },
          }))
          controller.enqueue(sseFrame('response.output_item.added', {
            sequence_number: 2,
            output_index: 0,
            item: { type: 'message', id: 'msg_ka', role: 'assistant', status: 'in_progress', content: [] },
          }))
          controller.enqueue(sseFrame('response.output_text.delta', {
            sequence_number: 3,
            output_index: 0,
            delta: 'Hello ',
          }))
          // Server connection-level keepalive with sequence_number higher than the last real event (3),
          // plus empty-data keepalive frames that would make OpenAI SDK throw SyntaxError if forwarded raw.
          controller.enqueue(ENCODER.encode('event: keepalive\n\n'))
          controller.enqueue(ENCODER.encode('event: keepalive\ndata: \n\n'))
          controller.enqueue(sseFrame('keepalive', { sequence_number: 10 }))
          return
        }
        controller.error(new TypeError('network reset after keepalive'))
      },
    })

    let resumeAttempt = 0
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init)
      resumeUrls.push(req.url)
      resumeAttempt += 1
      if (resumeAttempt === 1) {
        let resumedPull = 0
        const firstResumedBody = new ReadableStream<Uint8Array>({
          pull(controller) {
            resumedPull += 1
            if (resumedPull === 1) {
              // Overlapping real event (seq 3) must be deduplicated.
              controller.enqueue(sseFrame('response.output_text.delta', {
                sequence_number: 3,
                output_index: 0,
                delta: 'Hello ',
              }))
              // High-sequence keepalive on the resumed connection must NOT advance lastSequenceNumber
              // (otherwise seq 4 below would be dropped as duplicate and the next resume would skip).
              controller.enqueue(sseFrame('keepalive', { sequence_number: 20 }))
              controller.enqueue(sseFrame('response.output_text.delta', {
                sequence_number: 4,
                output_index: 0,
                delta: 'world',
              }))
              // Header-only keepalive event frame (without JSON type) must also be ignored for cursor tracking.
              controller.enqueue(ENCODER.encode('event: keepalive\ndata: {"sequence_number":25}\n\n'))
              return
            }
            controller.error(new TypeError('second disconnect after resumed keepalive'))
          },
        })
        return new Response(firstResumedBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }

      const secondResumedBody = new ReadableStream<Uint8Array>({
        start(controller) {
          // Overlapping real event (seq 4) must be deduplicated.
          controller.enqueue(sseFrame('response.output_text.delta', {
            sequence_number: 4,
            output_index: 0,
            delta: 'world',
          }))
          controller.enqueue(sseFrame('response.output_text.delta', {
            sequence_number: 5,
            output_index: 0,
            delta: '!',
          }))
          controller.enqueue(sseFrame('response.output_item.done', {
            sequence_number: 6,
            output_index: 0,
            item: {
              type: 'message',
              id: 'msg_ka',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Hello world!', annotations: [] }],
            },
          }))
          controller.enqueue(sseFrame('response.completed', {
            sequence_number: 7,
            response: {
              id: 'resp_keepalive_1',
              status: 'completed',
              output: [{
                type: 'message',
                id: 'msg_ka',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'Hello world!', annotations: [] }],
              }],
            },
          }))
          controller.close()
        },
      })
      return new Response(secondResumedBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const request = new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer sk-test', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.2-sol', stream: true }),
    })
    const wrapped = wrapResilientBackgroundSseResponse(
      new Response(initialBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      request,
      fakeFetch,
      { reconnectBaseDelayMs: 5, pollIntervalMs: 5, wireKeepaliveIntervalMs: 5000, watchdogKeepaliveIntervalMs: 5000 },
    )

    const output = makePiOutput()
    const pushed: any[] = []
    await processResponsesStream(
      OpenAiStream.fromSSEResponse(wrapped, new AbortController()),
      output,
      { push: (e: any) => pushed.push(e) },
      TEST_MODEL,
    )

    expect(resumeUrls).toEqual([
      'https://api.openai.com/v1/responses/resp_keepalive_1?stream=true&starting_after=3',
      'https://api.openai.com/v1/responses/resp_keepalive_1?stream=true&starting_after=4',
    ])
    const textDeltas = pushed.filter(event => event.type === 'text_delta').map(event => event.delta)
    expect(textDeltas).toEqual(['Hello ', 'world', '!'])
    expect(output.stopReason).toBe('stop')
    expect(output.content).toEqual([expect.objectContaining({ type: 'text', text: 'Hello world!' })])
  })

  it('bounds stalled HTTP 200 resumes with backoff and falls back to polling instead of looping forever', async () => {
    const calls: string[] = []
    const callTimestamps: number[] = []
    const initialBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(sseFrame('response.created', {
          sequence_number: 1,
          response: { id: 'resp_stalled_1', status: 'in_progress' },
        }))
        controller.enqueue(sseFrame('response.output_item.added', {
          sequence_number: 2,
          output_index: 0,
          item: { type: 'message', id: 'msg_stall', role: 'assistant', status: 'in_progress', content: [] },
        }))
        controller.enqueue(sseFrame('response.output_text.delta', {
          sequence_number: 3,
          output_index: 0,
          delta: 'Part 1 ',
        }))
        controller.close() // Premature EOF before completion
      },
    })

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      callTimestamps.push(Date.now())
      if (url.includes('stream=true')) {
        // HTTP 200 SSE stream that makes zero cursor progress (only keepalive + duplicate seq=3) then ends immediately.
        const emptyResume = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ENCODER.encode('event: keepalive\n\n'))
            controller.enqueue(sseFrame('response.output_text.delta', {
              sequence_number: 3,
              output_index: 0,
              delta: 'Part 1 ',
            }))
            controller.close()
          },
        })
        return new Response(emptyResume, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return Response.json({
        id: 'resp_stalled_1',
        status: 'completed',
        output: [{
          type: 'message',
          id: 'msg_stall',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Part 1 Part 2', annotations: [] }],
        }],
        usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 },
      })
    }

    const request = new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer sk-test' },
      body: JSON.stringify({ model: 'gpt-6.2-sol', stream: true }),
    })
    const wrapped = wrapResilientBackgroundSseResponse(
      new Response(initialBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      request,
      fakeFetch,
      {
        maxTransientErrors: 2,
        reconnectBaseDelayMs: 15,
        maxReconnectDelayMs: 60,
        pollIntervalMs: 5,
        wireKeepaliveIntervalMs: 5000,
        watchdogKeepaliveIntervalMs: 5000,
      },
    )

    const output = makePiOutput()
    const pushed: any[] = []
    await processResponsesStream(
      OpenAiStream.fromSSEResponse(wrapped, new AbortController()),
      output,
      { push: (e: any) => pushed.push(e) },
      TEST_MODEL,
    )

    // With maxTransientErrors=2: 3 stalled SSE resumes (1 initial + 2 backoff retries), then fallback to GET polling.
    expect(calls).toEqual([
      'https://api.openai.com/v1/responses/resp_stalled_1?stream=true&starting_after=3',
      'https://api.openai.com/v1/responses/resp_stalled_1?stream=true&starting_after=3',
      'https://api.openai.com/v1/responses/resp_stalled_1?stream=true&starting_after=3',
      'https://api.openai.com/v1/responses/resp_stalled_1',
    ])
    // Backoff elapsed between stalled attempts instead of spinning immediately.
    expect(callTimestamps[2]! - callTimestamps[0]!).toBeGreaterThanOrEqual(25)
    expect(output.stopReason).toBe('stop')
    expect(output.content).toEqual([expect.objectContaining({ type: 'text', text: 'Part 1 Part 2' })])
  })

  it('falls back to GET polling when the 5-minute stream window expires and synthesizes missing items for pi-ai', async () => {
    const calls: string[] = []
    let pollAttempts = 0
    const initialBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(sseFrame('response.created', {
          sequence_number: 1,
          response: { id: 'resp_poll_1', status: 'in_progress' },
        }))
        // Deliver reasoning item 0 completely before stream drops.
        controller.enqueue(sseFrame('response.output_item.added', {
          sequence_number: 2,
          output_index: 0,
          item: { type: 'reasoning', id: 'rs_1', summary: [] },
        }))
        controller.enqueue(sseFrame('response.reasoning_summary_text.delta', {
          sequence_number: 3,
          output_index: 0,
          delta: 'Analyzed constraints.',
        }))
        controller.enqueue(sseFrame('response.output_item.done', {
          sequence_number: 4,
          output_index: 0,
          item: {
            type: 'reasoning',
            id: 'rs_1',
            summary: [{ type: 'summary_text', text: 'Analyzed constraints.' }],
            encrypted_content: 'enc_reasoning_blob',
          },
        }))
        controller.close() // Premature EOF before terminal event
      },
    })

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      if (url.includes('stream=true')) {
        return new Response(
          JSON.stringify({ error: { message: 'This response can no longer be streamed because it is more than 5 minutes old' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      pollAttempts += 1
      if (pollAttempts === 1) {
        return Response.json({ id: 'resp_poll_1', status: 'in_progress', output: [] })
      }
      return Response.json({
        id: 'resp_poll_1',
        status: 'completed',
        output: [
          {
            type: 'reasoning',
            id: 'rs_1',
            summary: [{ type: 'summary_text', text: 'Analyzed constraints.' }],
            encrypted_content: 'enc_reasoning_blob',
          },
          {
            type: 'message',
            id: 'msg_2',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Final Pro answer.', annotations: [] }],
          },
          {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'exec_command',
            arguments: '{"cmd":"pnpm test"}',
          },
          {
            type: 'custom_tool_call',
            id: 'ctc_1',
            call_id: 'call_2',
            name: 'apply_patch',
            input: '*** Begin Patch\n*** End Patch',
          },
        ],
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 20 },
          output_tokens: 50,
          output_tokens_details: { reasoning_tokens: 30 },
          total_tokens: 150,
        },
      })
    }

    const request = new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer sk-test' },
      body: JSON.stringify({ model: 'gpt-6.2-sol', stream: true }),
    })
    const wrapped = wrapResilientBackgroundSseResponse(
      new Response(initialBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      request,
      fakeFetch,
      { pollIntervalMs: 5, reconnectBaseDelayMs: 5, wireKeepaliveIntervalMs: 5000, watchdogKeepaliveIntervalMs: 5000 },
    )

    const output = makePiOutput()
    const pushed: any[] = []
    await processResponsesStream(parseSseStreamToEvents(wrapped), output, { push: (e: any) => pushed.push(e) }, TEST_MODEL)

    expect(calls).toEqual([
      'https://api.openai.com/v1/responses/resp_poll_1?stream=true&starting_after=4',
      'https://api.openai.com/v1/responses/resp_poll_1',
      'https://api.openai.com/v1/responses/resp_poll_1',
    ])
    // Reasoning item 0 must NOT be duplicated!
    expect(output.content.filter(b => b.type === 'thinking')).toHaveLength(1)
    expect(JSON.parse(output.content[0].thinkingSignature)).toMatchObject({
      id: 'rs_1',
      encrypted_content: 'enc_reasoning_blob',
    })
    expect(output.content[1]).toMatchObject({ type: 'text', text: 'Final Pro answer.' })
    expect(output.content[2]).toMatchObject({
      type: 'toolCall',
      id: 'call_1|fc_1',
      name: 'exec_command',
      arguments: { cmd: 'pnpm test' },
    })
    expect(output.content[3]).toMatchObject({
      type: 'toolCall',
      id: 'call_2|ctc_1',
      name: 'apply_patch',
      arguments: { input: '*** Begin Patch\n*** End Patch' },
    })
    expect(output.stopReason).toBe('toolUse')
    expect(output.usage).toMatchObject({ input: 80, cacheRead: 20, output: 50, reasoning: 30, totalTokens: 150 })
  })

  it('emits wire and watchdog keepalives during long silent thinking without polluting replay signatures', async () => {
    let releaseSecondChunk!: () => void
    const gate = new Promise<void>(resolve => { releaseSecondChunk = resolve })
    const initialBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(sseFrame('response.created', {
          sequence_number: 1,
          response: { id: 'resp_slow_1', status: 'in_progress' },
        }))
        await gate
        controller.enqueue(sseFrame('response.output_item.added', {
          sequence_number: 2,
          output_index: 0,
          item: { type: 'message', id: 'msg_slow', role: 'assistant', status: 'in_progress', content: [] },
        }))
        controller.enqueue(sseFrame('response.output_text.delta', {
          sequence_number: 3,
          output_index: 0,
          delta: 'Done',
        }))
        controller.enqueue(sseFrame('response.output_item.done', {
          sequence_number: 4,
          output_index: 0,
          item: {
            type: 'message',
            id: 'msg_slow',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Done', annotations: [] }],
          },
        }))
        controller.enqueue(sseFrame('response.completed', {
          sequence_number: 5,
          response: { id: 'resp_slow_1', status: 'completed', output: [] },
        }))
        controller.close()
      },
    })

    const request = new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6.2-sol', stream: true }),
    })
    const wrapped = wrapResilientBackgroundSseResponse(
      new Response(initialBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      request,
      async () => new Response('unexpected', { status: 500 }),
      { wireKeepaliveIntervalMs: 12, watchdogKeepaliveIntervalMs: 30 },
    )

    setTimeout(() => releaseSecondChunk(), 80)

    const output = makePiOutput()
    const pushed: any[] = []
    await processResponsesStream(parseSseStreamToEvents(wrapped), output, { push: (e: any) => pushed.push(e) }, TEST_MODEL)

    // Watchdog keepalive emitted an empty thinking_delta to reset DSH's idleWatchdog.
    expect(pushed.some(e => e.type === 'thinking_delta' && e.delta === '')).toBe(true)
    const keepaliveBlock = output.content.find(b => b.type === 'thinking')
    expect(keepaliveBlock).toEqual({ type: 'thinking', thinking: '' })
    expect(keepaliveBlock?.thinkingSignature).toBeUndefined()
    expect(output.content.find(b => b.type === 'text')).toMatchObject({ type: 'text', text: 'Done' })
    expect(output.stopReason).toBe('stop')
  })

  it('sends best-effort POST /responses/{id}/cancel on user abort before completion, and never after completion', async () => {
    const cancelCalls: Array<{ method: string; url: string; auth: string | null }> = []
    const controller = new AbortController()

    const pendingBody = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(sseFrame('response.created', {
          sequence_number: 1,
          response: { id: 'resp_abort_1', status: 'in_progress' },
        }))
      },
    })

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init)
      cancelCalls.push({ method: req.method, url: req.url, auth: req.headers.get('authorization') })
      return Response.json({ id: 'resp_abort_1', status: 'cancelled' })
    }

    const request = new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer sk-cancel-test' },
      body: JSON.stringify({ model: 'gpt-6.2-sol', stream: true }),
      signal: controller.signal,
    })
    const wrapped = wrapResilientBackgroundSseResponse(
      new Response(pendingBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      request,
      fakeFetch,
      { wireKeepaliveIntervalMs: 5000, watchdogKeepaliveIntervalMs: 5000 },
    )

    const reader = wrapped.body!.getReader()
    await reader.read() // consume response.created so responseId is tracked
    controller.abort(new DOMException('User stopped', 'AbortError'))
    await reader.read().catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(cancelCalls).toEqual([{
      method: 'POST',
      url: 'https://api.openai.com/v1/responses/resp_abort_1/cancel',
      auth: 'Bearer sk-cancel-test',
    }])

    // Completed stream must NOT send /cancel even if signal aborts afterwards.
    const completedController = new AbortController()
    const completedBody = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(sseFrame('response.created', {
          sequence_number: 1,
          response: { id: 'resp_done_1', status: 'in_progress' },
        }))
        streamController.enqueue(sseFrame('response.completed', {
          sequence_number: 2,
          response: { id: 'resp_done_1', status: 'completed', output: [] },
        }))
        streamController.close()
      },
    })
    const wrappedDone = wrapResilientBackgroundSseResponse(
      new Response(completedBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer sk-done' },
        body: JSON.stringify({ model: 'gpt-6.2-sol', stream: true }),
        signal: completedController.signal,
      }),
      fakeFetch,
      { wireKeepaliveIntervalMs: 5000, watchdogKeepaliveIntervalMs: 5000 },
    )
    const doneOutput = makePiOutput()
    await processResponsesStream(parseSseStreamToEvents(wrappedDone), doneOutput, { push: () => {} }, TEST_MODEL)
    completedController.abort()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(cancelCalls).toHaveLength(1)
  })

  it('reuses an already-open reasoning slot for watchdog keepalives and maps response.cancelled cleanly for pi-ai', async () => {
    let releaseReasoningDone!: () => void
    const gate = new Promise<void>(resolve => { releaseReasoningDone = resolve })
    const bodyWithOpenReasoning = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(sseFrame('response.created', {
          sequence_number: 1,
          response: { id: 'resp_open_rs', status: 'in_progress' },
        }))
        controller.enqueue(sseFrame('response.output_item.added', {
          sequence_number: 2,
          output_index: 0,
          item: { type: 'reasoning', id: 'rs_real', summary: [] },
        }))
        await gate
        controller.enqueue(sseFrame('response.output_item.done', {
          sequence_number: 3,
          output_index: 0,
          item: {
            type: 'reasoning',
            id: 'rs_real',
            summary: [{ type: 'summary_text', text: 'Real thought' }],
            encrypted_content: 'enc_real',
          },
        }))
        controller.enqueue(sseFrame('response.completed', {
          sequence_number: 4,
          response: { id: 'resp_open_rs', status: 'completed', output: [] },
        }))
        controller.close()
      },
    })

    const wrapped = wrapResilientBackgroundSseResponse(
      new Response(bodyWithOpenReasoning, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      new Request('https://api.openai.com/v1/responses', { method: 'POST', body: '{}' }),
      async () => new Response('unexpected', { status: 500 }),
      { wireKeepaliveIntervalMs: 12, watchdogKeepaliveIntervalMs: 30 },
    )
    setTimeout(() => releaseReasoningDone(), 80)

    const output = makePiOutput()
    const pushed: any[] = []
    await processResponsesStream(parseSseStreamToEvents(wrapped), output, { push: (e: any) => pushed.push(e) }, TEST_MODEL)
    expect(pushed.some(e => e.type === 'thinking_delta' && e.delta === '')).toBe(true)
    // Only the single real reasoning block exists — no extra synthetic block was created.
    expect(output.content).toHaveLength(1)
    expect(output.content[0]).toMatchObject({ type: 'thinking', thinking: 'Real thought' })
    expect(JSON.parse(output.content[0].thinkingSignature)).toMatchObject({ id: 'rs_real', encrypted_content: 'enc_real' })

    // Streamed response.cancelled translates to a structured failure error for pi-ai.
    const cancelledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(sseFrame('response.created', {
          sequence_number: 1,
          response: { id: 'resp_cancelled', status: 'in_progress' },
        }))
        controller.enqueue(sseFrame('response.cancelled', {
          sequence_number: 2,
          response: { id: 'resp_cancelled', status: 'cancelled' },
        }))
        controller.close()
      },
    })
    const wrappedCancelled = wrapResilientBackgroundSseResponse(
      new Response(cancelledStream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      new Request('https://api.openai.com/v1/responses', { method: 'POST', body: '{}' }),
      async () => new Response('unexpected', { status: 500 }),
      { wireKeepaliveIntervalMs: 5000, watchdogKeepaliveIntervalMs: 5000 },
    )
    await expect(
      processResponsesStream(parseSseStreamToEvents(wrappedCancelled), makePiOutput(), { push: () => {} }, TEST_MODEL),
    ).rejects.toThrow(/cancelled/i)
  })
})
