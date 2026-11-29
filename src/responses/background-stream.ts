/**
 * Resilient OpenAI Responses background+streaming transport for API Pro mode.
 *
 * Wraps official `api.openai.com/v1/responses` SSE streams with:
 *   1. Mid-stream SSE resume via `GET /responses/{id}?stream=true&starting_after={seq}`;
 *   2. Seamless fallback to `GET /responses/{id}` polling after OpenAI's 5-minute
 *      streaming replay window expires, synthesizing only missing SSE events;
 *   3. Wire (`: keepalive`) + DSH watchdog keepalives so 5-minute idle timeouts
 *      do not abort active Pro reasoning;
 *   4. Best-effort `POST /responses/{id}/cancel` on user abort before completion.
 */

import {
  applyBackgroundStreamBody,
  asObject,
  buildBackgroundControlHeaders,
  cancelledFailureEvent,
  ENCODER,
  encodeSseEvent,
  isKeepaliveSseFrame,
  isOfficialOpenAiResponsesUrl,
  isRetryableStatus,
  isSseContentType,
  KEEPALIVE_WIRE_CHUNK,
  normalizeResponsesBaseUrl,
  parseSseEventJson,
  PIAI_VISIBLE_EVENT_TYPES,
  shouldFallbackToPolling,
  SYNTHETIC_KEEPALIVE_OUTPUT_INDEX,
  synthesizePolledResponseSseFrames,
  TERMINAL_EVENT_TYPES,
} from './background-sse-codec.ts'

export { applyBackgroundStreamBody, isOfficialOpenAiResponsesUrl, synthesizePolledResponseSseFrames }

const DEFAULT_WIRE_KEEPALIVE_MS = 25_000
const DEFAULT_WATCHDOG_KEEPALIVE_MS = 120_000
const DEFAULT_POLL_INTERVAL_MS = 3_000
const DEFAULT_RECONNECT_BASE_DELAY_MS = 500
const DEFAULT_MAX_RECONNECT_DELAY_MS = 5_000
const DEFAULT_MAX_TRANSIENT_ERRORS = 5
const DEFAULT_CANCEL_TIMEOUT_MS = 5_000

export interface BackgroundStreamTimingOptions {
  wireKeepaliveIntervalMs?: number
  watchdogKeepaliveIntervalMs?: number
  pollIntervalMs?: number
  reconnectBaseDelayMs?: number
  maxReconnectDelayMs?: number
  maxTransientErrors?: number
  cancelTimeoutMs?: number
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Wrap an initial 200 SSE `POST /v1/responses` response with transparent
 * sequence-tracked SSE resume, >5-minute poll fallback, keepalives, and cancel.
 */
export function wrapResilientBackgroundSseResponse(
  initialResponse: Response,
  request: Request,
  fetchImpl: typeof fetch,
  timing: BackgroundStreamTimingOptions = {},
): Response {
  if (!initialResponse.ok || initialResponse.body === null || !isSseContentType(initialResponse.headers)) {
    return initialResponse
  }

  const baseUrl = normalizeResponsesBaseUrl(request.url)
  const wireKeepaliveIntervalMs = timing.wireKeepaliveIntervalMs ?? DEFAULT_WIRE_KEEPALIVE_MS
  const watchdogKeepaliveIntervalMs = timing.watchdogKeepaliveIntervalMs ?? DEFAULT_WATCHDOG_KEEPALIVE_MS
  const pollIntervalMs = timing.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const reconnectBaseDelayMs = timing.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS
  const maxReconnectDelayMs = timing.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS
  const maxTransientErrors = timing.maxTransientErrors ?? DEFAULT_MAX_TRANSIENT_ERRORS
  const cancelTimeoutMs = timing.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS

  let responseId: string | undefined
  let lastSequenceNumber: number | undefined
  let realEventCount = 0
  const openedOutputIndices = new Set<number>()
  const completedOutputIndices = new Set<number>()
  let openReasoningOutputIndex: number | undefined
  let syntheticKeepaliveSlotOpened = false
  let sawTerminal = false
  let closed = false
  let cancelRequested = false
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined

  const internalAbort = new AbortController()
  const signal = request.signal
    ? AbortSignal.any([request.signal, internalAbort.signal])
    : internalAbort.signal

  const fireServerCancel = (): void => {
    if (sawTerminal || cancelRequested || responseId === undefined) return
    cancelRequested = true
    const cancelUrl = `${baseUrl}/${encodeURIComponent(responseId)}/cancel`
    const init: RequestInit = {
      method: 'POST',
      headers: buildBackgroundControlHeaders(request.headers, 'application/json'),
      ...(typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(cancelTimeoutMs) } : {}),
    }
    void fetchImpl(cancelUrl, init).then(res => res.body?.cancel?.().catch(() => {})).catch(() => {})
  }

  const onRequestAbort = (): void => {
    fireServerCancel()
    void activeReader?.cancel?.().catch(() => {})
  }
  request.signal?.addEventListener('abort', onRequestAbort, { once: true })

  const backoffDelay = (attempt: number): number =>
    Math.min(reconnectBaseDelayMs * (2 ** (attempt - 1)), maxReconnectDelayMs)

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let lastFrameSentAt = Date.now()
      let lastPiAiEventAt = Date.now()

      const safeEnqueue = (chunk: Uint8Array): void => {
        if (closed) return
        controller.enqueue(chunk)
        lastFrameSentAt = Date.now()
      }
      const safeClose = (): void => { if (!closed) { closed = true; controller.close() } }
      const safeError = (error: unknown): void => { if (!closed) { closed = true; controller.error(error) } }

      const emitWatchdogKeepalive = (): void => {
        if (closed || sawTerminal) return
        const targetIndex = openReasoningOutputIndex ?? SYNTHETIC_KEEPALIVE_OUTPUT_INDEX
        if (openReasoningOutputIndex === undefined && !syntheticKeepaliveSlotOpened) {
          syntheticKeepaliveSlotOpened = true
          safeEnqueue(encodeSseEvent('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: SYNTHETIC_KEEPALIVE_OUTPUT_INDEX,
            item: { type: 'reasoning', id: 'rs_codex_keepalive', summary: [] },
          }))
        }
        safeEnqueue(encodeSseEvent('response.reasoning_summary_text.delta', {
          type: 'response.reasoning_summary_text.delta',
          output_index: targetIndex,
          delta: '',
        }))
        lastPiAiEventAt = Date.now()
      }

      const tickIntervalMs = Math.max(5, Math.min(wireKeepaliveIntervalMs, watchdogKeepaliveIntervalMs))
      const keepaliveTimer = setInterval(() => {
        if (closed || sawTerminal || signal.aborted) return
        const now = Date.now()
        if (now - lastPiAiEventAt >= watchdogKeepaliveIntervalMs) {
          emitWatchdogKeepalive()
          return
        }
        if (now - lastFrameSentAt >= wireKeepaliveIntervalMs) safeEnqueue(KEEPALIVE_WIRE_CHUNK)
      }, tickIntervalMs)
      keepaliveTimer.unref?.()

      const processFrame = (rawFrame: string, deduplicate: boolean): void => {
        if (closed || rawFrame.trim().length === 0) return
        const event = parseSseEventJson(rawFrame)
        if (isKeepaliveSseFrame(rawFrame, event)) {
          safeEnqueue(KEEPALIVE_WIRE_CHUNK)
          return
        }
        if (event === undefined) {
          safeEnqueue(ENCODER.encode(`${rawFrame}\n\n`))
          return
        }

        const seq = typeof event.sequence_number === 'number' ? event.sequence_number : undefined
        if (deduplicate && seq !== undefined && lastSequenceNumber !== undefined && seq <= lastSequenceNumber) return
        if (seq !== undefined) {
          lastSequenceNumber = lastSequenceNumber === undefined ? seq : Math.max(lastSequenceNumber, seq)
        }
        realEventCount += 1

        const responseObj = asObject(event.response)
        if (typeof responseObj?.id === 'string' && responseObj.id.length > 0) responseId = responseObj.id

        const type = typeof event.type === 'string' ? event.type : ''
        const outputIndex = typeof event.output_index === 'number' ? event.output_index : undefined
        const item = asObject(event.item)
        if (type === 'response.output_item.added' && outputIndex !== undefined) {
          openedOutputIndices.add(outputIndex)
          if (item?.type === 'reasoning') openReasoningOutputIndex = outputIndex
        } else if (type === 'response.output_item.done' && outputIndex !== undefined) {
          completedOutputIndices.add(outputIndex)
          if (openReasoningOutputIndex === outputIndex) openReasoningOutputIndex = undefined
        }

        if (PIAI_VISIBLE_EVENT_TYPES.has(type)) lastPiAiEventAt = Date.now()
        if (TERMINAL_EVENT_TYPES.has(type)) {
          sawTerminal = true
          if (type === 'response.cancelled') {
            safeEnqueue(encodeSseEvent('response.failed', cancelledFailureEvent(event.response)))
            return
          }
        }
        safeEnqueue(ENCODER.encode(`${rawFrame}\n\n`))
      }

      const pumpSseBody = async (body: ReadableStream<Uint8Array>, deduplicate: boolean): Promise<void> => {
        const reader = body.getReader()
        activeReader = reader
        const decoder = new TextDecoder()
        let buffer = ''
        try {
          while (!closed && !signal.aborted) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let match = /\r?\n\r?\n/.exec(buffer)
            while (match !== null) {
              const frame = buffer.slice(0, match.index)
              buffer = buffer.slice(match.index + match[0].length)
              processFrame(frame, deduplicate)
              if (sawTerminal || closed) return
              match = /\r?\n\r?\n/.exec(buffer)
            }
          }
          buffer += decoder.decode()
          if (!sawTerminal && !closed && buffer.trim().length > 0 && parseSseEventJson(buffer) !== undefined) {
            processFrame(buffer, deduplicate)
          }
        } finally {
          activeReader = undefined
          await reader.cancel().catch(() => {})
          reader.releaseLock()
        }
      }

      const pollUntilTerminal = async (): Promise<void> => {
        if (responseId === undefined) throw new Error('Cannot poll OpenAI background response without response_id')
        const pollUrl = `${baseUrl}/${encodeURIComponent(responseId)}`
        let transientErrors = 0
        while (!sawTerminal && !closed && !signal.aborted) {
          let pollResponse: Response
          try {
            pollResponse = await fetchImpl(pollUrl, {
              method: 'GET',
              headers: buildBackgroundControlHeaders(request.headers, 'application/json'),
              signal,
            })
          } catch (error) {
            if (signal.aborted || ++transientErrors > maxTransientErrors) throw error
            await sleepWithSignal(backoffDelay(transientErrors), signal)
            continue
          }
          if (!pollResponse.ok) {
            const errorText = await pollResponse.text().catch(() => '')
            if (isRetryableStatus(pollResponse.status) && ++transientErrors <= maxTransientErrors) {
              await sleepWithSignal(backoffDelay(transientErrors), signal)
              continue
            }
            throw new Error(`OpenAI background poll failed (${pollResponse.status}): ${errorText || pollResponse.statusText}`)
          }
          transientErrors = 0
          const polled = asObject(await pollResponse.json())
          if (polled === undefined) throw new Error('OpenAI background poll returned a non-object JSON payload')
          const status = typeof polled.status === 'string' ? polled.status : undefined
          if (status === 'queued' || status === 'in_progress') {
            await sleepWithSignal(pollIntervalMs, signal)
            continue
          }
          if (status === 'completed' || status === 'incomplete' || status === 'failed' || status === 'cancelled') {
            const syntheticFrames = synthesizePolledResponseSseFrames(polled, openedOutputIndices, completedOutputIndices)
            sawTerminal = true
            for (const frame of syntheticFrames) safeEnqueue(frame)
            return
          }
          throw new Error(`Unexpected OpenAI background response status: ${String(status)}`)
        }
      }

      const resumeOrPoll = async (): Promise<void> => {
        let transientErrors = 0
        let usePolling = false
        while (!sawTerminal && !closed && !signal.aborted) {
          if (usePolling) {
            await pollUntilTerminal()
            return
          }
          if (responseId === undefined) return
          const query = lastSequenceNumber === undefined ? 'stream=true' : `stream=true&starting_after=${lastSequenceNumber}`
          const resumeUrl = `${baseUrl}/${encodeURIComponent(responseId)}?${query}`
          let resumeResponse: Response
          try {
            resumeResponse = await fetchImpl(resumeUrl, {
              method: 'GET',
              headers: buildBackgroundControlHeaders(request.headers, 'text/event-stream'),
              signal,
            })
          } catch (error) {
            if (signal.aborted || ++transientErrors > maxTransientErrors) throw error
            await sleepWithSignal(backoffDelay(transientErrors), signal)
            continue
          }
          if (!resumeResponse.ok) {
            const errorText = await resumeResponse.text().catch(() => '')
            if (shouldFallbackToPolling(resumeResponse.status, errorText)) {
              usePolling = true
              continue
            }
            if (isRetryableStatus(resumeResponse.status) && ++transientErrors <= maxTransientErrors) {
              await sleepWithSignal(backoffDelay(transientErrors), signal)
              continue
            }
            throw new Error(`OpenAI background stream resume failed (${resumeResponse.status}): ${errorText || resumeResponse.statusText}`)
          }
          if (resumeResponse.body === null) {
            usePolling = true
            continue
          }
          const seqBefore = lastSequenceNumber
          const eventsBefore = realEventCount
          let streamError: unknown
          try {
            await pumpSseBody(resumeResponse.body, true)
          } catch (error) {
            if (signal.aborted) throw error
            streamError = error
          }
          if (sawTerminal || closed || signal.aborted) return
          const progressed = lastSequenceNumber !== seqBefore || realEventCount > eventsBefore
          if (progressed) {
            transientErrors = 0
            if (streamError !== undefined) await sleepWithSignal(backoffDelay(1), signal)
            continue
          }
          if (++transientErrors > maxTransientErrors) {
            usePolling = true
            continue
          }
          await sleepWithSignal(backoffDelay(transientErrors), signal)
        }
      }

      try {
        try {
          await pumpSseBody(initialResponse.body!, false)
        } catch (error) {
          if (signal.aborted || responseId === undefined) throw error
        }
        if (!sawTerminal && !closed && !signal.aborted && responseId !== undefined) await resumeOrPoll()
        if (signal.aborted) {
          fireServerCancel()
          safeError(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          return
        }
        safeClose()
      } catch (error) {
        if (signal.aborted) fireServerCancel()
        safeError(error)
      } finally {
        clearInterval(keepaliveTimer)
        request.signal?.removeEventListener('abort', onRequestAbort)
      }
    },

    cancel() {
      closed = true
      fireServerCancel()
      internalAbort.abort(new DOMException('Stream cancelled', 'AbortError'))
      void activeReader?.cancel?.().catch(() => {})
    },
  })

  const headers = new Headers(initialResponse.headers)
  headers.delete('content-length')
  return new Response(stream, {
    status: initialResponse.status,
    statusText: initialResponse.statusText,
    headers,
  })
}
