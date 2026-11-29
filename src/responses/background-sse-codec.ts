/** Pure OpenAI Responses background SSE helpers: URL/body predicates, frame parsing, and poll synthesis. */

import type { JsonObject } from './wire-rewrite.ts'

export const ENCODER = new TextEncoder()
export const KEEPALIVE_WIRE_CHUNK = ENCODER.encode(': keepalive\n\n')
export const SYNTHETIC_KEEPALIVE_OUTPUT_INDEX = 999_999

const STREAM_EXPIRED_PATTERN = /no longer be streamed|more than 5 minutes|cannot be streamed|not streamable|stream.*expired/i

const HOP_BY_HOP_OR_BODY_HEADERS = new Set([
  'accept',
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'host',
  'transfer-encoding',
])

export const PIAI_VISIBLE_EVENT_TYPES = new Set([
  'response.output_item.added',
  'response.reasoning_summary_text.delta',
  'response.reasoning_summary_part.done',
  'response.reasoning_text.delta',
  'response.output_text.delta',
  'response.refusal.delta',
  'response.function_call_arguments.delta',
  'response.function_call_arguments.done',
  'response.custom_tool_call_input.delta',
  'response.custom_tool_call_input.done',
  'response.output_item.done',
  'response.completed',
  'response.incomplete',
  'response.failed',
  'error',
])

export const TERMINAL_EVENT_TYPES = new Set([
  'response.completed',
  'response.incomplete',
  'response.failed',
  'response.cancelled',
  'error',
])

/** True only for the official OpenAI Platform Responses API over HTTPS. */
export function isOfficialOpenAiResponsesUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:'
      && parsed.hostname.toLowerCase() === 'api.openai.com'
      && parsed.pathname.replace(/\/+$/, '').endsWith('/responses')
  } catch {
    return false
  }
}

/** Enable background+store alongside streaming on eligible OpenAI Pro bodies. */
export function applyBackgroundStreamBody(body: JsonObject): JsonObject {
  if (body.stream !== true || body.background === false) return body
  return { ...body, background: true, store: true, stream: true }
}

export function normalizeResponsesBaseUrl(url: string): string {
  const parsed = new URL(url)
  parsed.search = ''
  parsed.hash = ''
  parsed.pathname = parsed.pathname.replace(/\/+$/, '')
  return parsed.toString()
}

export function buildBackgroundControlHeaders(source: Headers, accept: string): Headers {
  const headers = new Headers()
  source.forEach((value, key) => {
    if (!HOP_BY_HOP_OR_BODY_HEADERS.has(key.toLowerCase())) headers.set(key, value)
  })
  headers.set('accept', accept)
  return headers
}

export function encodeSseEvent(eventType: string, payload: unknown): Uint8Array {
  return ENCODER.encode(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`)
}

export function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

export function parseSseEventJson(frame: string): JsonObject | undefined {
  const dataLines: string[] = []
  for (const rawLine of frame.split(/\r?\n/)) {
    if (rawLine.startsWith('data:')) {
      const rest = rawLine.slice(5)
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest)
    }
  }
  if (dataLines.length === 0) return undefined
  const data = dataLines.join('\n')
  if (data === '' || data === '[DONE]') return undefined
  try {
    return asObject(JSON.parse(data))
  } catch {
    return undefined
  }
}

export function parseSseEventName(frame: string): string | undefined {
  for (const rawLine of frame.split(/\r?\n/)) {
    if (rawLine.startsWith('event:')) {
      const name = rawLine.slice(6).trim()
      if (name.length > 0) return name
    }
  }
  return undefined
}

export function isKeepaliveSseFrame(rawFrame: string, event?: JsonObject): boolean {
  const type = typeof event?.type === 'string' ? event.type : ''
  if (type === 'keepalive') return true
  if (type !== '') return false
  return parseSseEventName(rawFrame) === 'keepalive'
}

export function isSseContentType(headers: Headers): boolean {
  const contentType = headers.get('content-type')
  return contentType === null || contentType.toLowerCase().includes('text/event-stream')
}

export function shouldFallbackToPolling(status: number, errorText: string): boolean {
  if (status === 410) return true
  if ((status === 400 || status === 422) && STREAM_EXPIRED_PATTERN.test(errorText)) return true
  return status === 400 && errorText.trim().length > 0
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

export function cancelledFailureEvent(response: unknown): JsonObject {
  const record = asObject(response) ?? {}
  const existingError = asObject(record.error)
  return {
    type: 'response.failed',
    response: {
      ...record,
      status: 'cancelled',
      error: existingError ?? { code: 'cancelled', message: 'Response was cancelled' },
    },
  }
}

function skeletonForAddedItem(item: JsonObject): JsonObject {
  switch (item.type) {
    case 'reasoning': return { ...item, summary: [], content: [] }
    case 'message': return { ...item, content: [] }
    case 'function_call': return { ...item, arguments: '' }
    case 'custom_tool_call': return { ...item, input: '' }
    default: return item
  }
}

function deltaFramesForNewItem(index: number, item: JsonObject): Uint8Array[] {
  const frames: Uint8Array[] = []
  if (item.type === 'reasoning') {
    const summaries = Array.isArray(item.summary)
      ? item.summary.map(part => asObject(part)?.text).filter((text): text is string => typeof text === 'string' && text.length > 0)
      : []
    const contents = Array.isArray(item.content)
      ? item.content.map(part => asObject(part)?.text).filter((text): text is string => typeof text === 'string' && text.length > 0)
      : []
    const text = summaries.length > 0 ? summaries.join('\n\n') : contents.join('\n\n')
    if (text.length > 0) {
      frames.push(encodeSseEvent('response.reasoning_summary_text.delta', {
        type: 'response.reasoning_summary_text.delta',
        output_index: index,
        delta: text,
      }))
    }
  } else if (item.type === 'message' && Array.isArray(item.content)) {
    for (const rawPart of item.content) {
      const part = asObject(rawPart)
      if (part === undefined) continue
      if (part.type === 'output_text' && typeof part.text === 'string' && part.text.length > 0) {
        frames.push(encodeSseEvent('response.output_text.delta', {
          type: 'response.output_text.delta',
          output_index: index,
          delta: part.text,
        }))
      } else if (part.type === 'refusal' && typeof part.refusal === 'string' && part.refusal.length > 0) {
        frames.push(encodeSseEvent('response.refusal.delta', {
          type: 'response.refusal.delta',
          output_index: index,
          delta: part.refusal,
        }))
      }
    }
  } else if (item.type === 'function_call' && typeof item.arguments === 'string' && item.arguments.length > 0) {
    frames.push(encodeSseEvent('response.function_call_arguments.delta', {
      type: 'response.function_call_arguments.delta',
      output_index: index,
      delta: item.arguments,
    }))
  } else if (item.type === 'custom_tool_call' && typeof item.input === 'string' && item.input.length > 0) {
    frames.push(encodeSseEvent('response.custom_tool_call_input.delta', {
      type: 'response.custom_tool_call_input.delta',
      output_index: index,
      delta: item.input,
    }))
  }
  return frames
}

/** Synthesize SSE events for a polled terminal Responses object without duplicating completed items. */
export function synthesizePolledResponseSseFrames(
  polled: JsonObject,
  openedOutputIndices: ReadonlySet<number>,
  completedOutputIndices: ReadonlySet<number>,
): Uint8Array[] {
  const frames: Uint8Array[] = []
  const output = Array.isArray(polled.output) ? polled.output : []
  for (let index = 0; index < output.length; index++) {
    if (completedOutputIndices.has(index)) continue
    const item = asObject(output[index])
    if (item === undefined) continue
    if (!openedOutputIndices.has(index)) {
      frames.push(encodeSseEvent('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: index,
        item: skeletonForAddedItem(item),
      }))
      frames.push(...deltaFramesForNewItem(index, item))
    }
    frames.push(encodeSseEvent('response.output_item.done', {
      type: 'response.output_item.done',
      output_index: index,
      item,
    }))
  }

  const status = typeof polled.status === 'string' ? polled.status : 'completed'
  if (status === 'completed') {
    frames.push(encodeSseEvent('response.completed', { type: 'response.completed', response: polled }))
  } else if (status === 'incomplete') {
    frames.push(encodeSseEvent('response.incomplete', { type: 'response.incomplete', response: polled }))
  } else if (status === 'cancelled') {
    frames.push(encodeSseEvent('response.failed', cancelledFailureEvent(polled)))
  } else {
    frames.push(encodeSseEvent('response.failed', { type: 'response.failed', response: polled }))
  }
  return frames
}
