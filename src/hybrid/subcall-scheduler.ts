/** Concurrent/exclusive nested subcall queue and `run_code` execution runtime for hybrid mode. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-fs'
import { createUserMessage, HarnessError, resolveImageAttachmentAccess, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import { PtcImage, PtcInspectableValue } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcBindingFunction, PtcJsonValue, PtcOutput, PtcProgramFormat, PtcRunResult, PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { approveEscalation, ESCALATION_SCHEMA_FIELDS, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { ScopeKey, Scoped } from '@deepseek-ai/dsh-scope'
import { projectToolSchema, RUN_CODE_NAME, TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolExecution, ToolExecutionInput, ToolExecutionResult, ToolRunContext, ToolsService } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, type ScheduledToolDispatch } from '@deepseek-ai/dsh-tools/pipeline'
import { boundProgramText, CodeRunFailedError, deepFreeze, jsonNormalizeArgs, toolErrorMessage } from './program-calls.ts'

export interface PtcDispatchStartEventData {
  rootCallId: ToolCallId
  parentCallId: ToolCallId
  subCallId: ToolCallId
  name: string
  arguments: unknown
}

export interface PtcDispatchEventData extends PtcDispatchStartEventData {
  isError: boolean
  content: ContentBlock[]
  meta?: PtcJsonValue
  error?: { name: string; code: string; reason?: string }
}

export interface PtcDispatchLog {
  readonly exec: ToolExecution
  readonly agent?: Agent
  readonly subCallId: ToolCallId
  readonly name: string
  readonly isError: boolean
  readonly content: ContentBlock[]
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'tools/ptc-dispatch-log'(
      this: Scoped<ToolsService>,
      dispatch: PtcDispatchLog,
      next: () => Promise<ContentBlock[]>,
    ): Promise<ContentBlock[]>
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'tool/ptc-dispatch-start': PtcDispatchStartEventData
    'tool/ptc-dispatch': PtcDispatchEventData
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'ptc-mode': { kind: 'ptc-mode' }
  }
}

export type PtcSdkLanguage = 'typescript' | 'python'
export type SupportedPtcRuntime = PtcRuntime & { readonly language: PtcSdkLanguage }

export interface RunCodeOutput {
  logs: string[]
  result?: PtcJsonValue
  outputTruncated?: boolean
  sandbox?: {
    mode: SandboxMode
    denied: boolean
    enforcement?: 'full' | 'partial'
  }
}

export interface RunCodeArgs {
  code: string
  description?: string
  timeoutMs?: number
  sandbox_permissions?: string
  justification?: string
}

class ToolCallLimitExceededError extends Error {
  constructor(name: string, limit: number, windowMs: number) {
    super(`${name} exceeded its tool-call budget (${limit} calls in ${windowMs}ms)`)
    this.name = 'ToolCallLimitExceededError'
  }
}

export function requirePtcRuntime(ctx: Context): SupportedPtcRuntime {
  const runtime = ctx.get('ptcRuntime')
  if (runtime === undefined) {
    throw new Error('codex-hybrid-executor: requires a mounted ctx.ptcRuntime implementation')
  }
  if (runtime.language !== 'typescript' && runtime.language !== 'python') {
    throw new Error(`codex-hybrid-executor: unsupported PTC runtime language ${JSON.stringify(runtime.language)}`)
  }
  return runtime as SupportedPtcRuntime
}

export function resolveProgramFormat(runtime: PtcRuntime): PtcProgramFormat {
  return runtime.programFormat ?? 'function-body'
}

const STOCK_TS_REPL_INSTRUCTIONS_SHA256 = '82e306eee53602fd2e4c189ce63d700490c23e7605ce52fc92f6f9fb1b554856'
const STOCK_TS_REPL_NO_NODE_SHA256 = '9462637c60959fc41046afba8e672317efce62f2b50d2a9431efb246ebc0e81c'
const COMPACT_TS_REPL_BASE =
  'TS REPL (erasable syntax; no enum/namespace; top-level decls & await OK; no top-level return). '
  + 'Emit via inspect(...values), not console. Write files as quoted line arrays joined with "\\n" (no huge template literals); String.raw only for short regex/backslashes. '
  + 'Strict mode (globalThis for globals); no eval/Function/require/module. '
const COMPACT_TS_REPL_TAIL =
  ' Top-level vars persist by value across calls (shared objects; reuse or re-declare, not both; no block var); restart/sandbox change/crash clears state (escalations discard env). '
  + 'Await tools, cleanup, and child processes before end.'
const COMPACT_TS_REPL_INSTRUCTIONS =
  COMPACT_TS_REPL_BASE
  + 'Use await import(...); fs follows sandbox; process.env starts empty.'
  + COMPACT_TS_REPL_TAIL
const COMPACT_TS_REPL_NO_NODE_INSTRUCTIONS =
  COMPACT_TS_REPL_BASE
  + 'Module loading, WebAssembly, network/fetch, and Node APIs are unavailable.'
  + COMPACT_TS_REPL_TAIL

function compactExecutionInstructions(instructions: string | undefined): string {
  if (!instructions) return ''
  const digest = createHash('sha256').update(instructions).digest('hex')
  if (digest === STOCK_TS_REPL_INSTRUCTIONS_SHA256) return COMPACT_TS_REPL_INSTRUCTIONS
  if (digest === STOCK_TS_REPL_NO_NODE_SHA256) return COMPACT_TS_REPL_NO_NODE_INSTRUCTIONS
  return instructions
}

/**
 * Strip canonical per-call sandbox escalation parameters from an inner PTC tool schema
 * when the active PTC runtime confines execution (matching DSH 0.4.0 native PTC).
 */
export function omitSandboxParameters(parameters: ToolSchema['parameters']): ToolSchema['parameters'] {
  if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) return parameters
  const record = parameters as Record<string, unknown>
  const properties = record.properties
  if (record.type !== 'object' || typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return parameters
  }
  const propRecord = properties as Record<string, unknown>
  const matchesCanonical = Object.values(ESCALATION_SCHEMA_FIELDS).some(expected =>
    isDeepStrictEqual(propRecord.sandbox_permissions, expected.sandbox_permissions)
    && isDeepStrictEqual(propRecord.justification, expected.justification),
  )
  if (!matchesCanonical) return parameters
  const nextProperties = { ...propRecord }
  delete nextProperties.sandbox_permissions
  delete nextProperties.justification
  const nextRequired = Array.isArray(record.required)
    ? (record.required as unknown[]).filter(name => name !== 'sandbox_permissions' && name !== 'justification')
    : undefined
  const next: Record<string, unknown> = { ...record, properties: nextProperties }
  if (nextRequired !== undefined && nextRequired.length > 0) next.required = nextRequired
  else delete next.required
  return next as ToolSchema['parameters']
}

/** Project one tool definition for hybrid `run_code` SDK/dispatch, omitting escalation fields when confined. */
export function projectBindingSchema(definition: ToolDefinition, detach: boolean, confine: boolean): ToolSchema {
  const schema = projectToolSchema(definition, detach)
  if (!confine) return schema
  return { ...schema, parameters: omitSandboxParameters(schema.parameters) }
}

export function escalationGuidance(mode: PtcRuntime['sandboxMode'], compact = false): string {
  if (mode === undefined) return ''
  return compact
    ? ' Escalation approves this program and its nested calls once after denial; inspect prior effects before retrying.'
    : ' A sandbox escalation approves this complete program and its nested tool calls for one execution only. Request wider access only after evidence of a denial. Earlier effects may already have completed: inspect them before explicitly retrying.'
}

export function resolveRunCodeDescription(runtime: SupportedPtcRuntime, compact = false): string {
  const langLabel = runtime.language === 'python' ? 'Python' : 'TypeScript'
  if (compact) {
    const formatNote = runtime.language === 'typescript' && resolveProgramFormat(runtime) === 'function-body'
      ? ' (async TS function body; top-level await/return OK)'
      : ''
    const extra = compactExecutionInstructions(runtime.executionInstructions)
    return `Run a ${langLabel} program${formatNote} against \`tools:sdk\` via \`await tools.name(args)\` (not raw shell). Only \`tools:sdk\` methods exist on \`tools\`; images attach after run; starts in session cwd.`
      + (extra ? ` ${extra}` : '')
      + escalationGuidance(runtime.sandboxMode, true)
  }
  const formatNote = runtime.language === 'typescript' && resolveProgramFormat(runtime) === 'function-body'
    ? 'the BODY of an async TypeScript function (erasable syntax only; top-level `await` and `return` work)'
    : `the ${langLabel} program to execute`
  const extra = runtime.executionInstructions ? ` ${runtime.executionInstructions}` : ''
  return `Execute a ${langLabel} program against the SDK tools declared in \`tools:sdk\`. Takes \`code\` (${formatNote}) and optional \`description\`. `
    + 'Call SDK tools via `await tools.name(args)`. Only tools listed in `tools:sdk` are bound on `tools`; wire-only tools stay outside `run_code`. Image-bearing subtool results are attached after the run.'
    + extra
    + ' Each program starts in the Session current directory.'
    + escalationGuidance(runtime.sandboxMode)
}

async function resolveWorkingDirectory(ctx: Context, exec: ToolRunContext): Promise<string | undefined> {
  if (exec.agent === undefined) return undefined
  const directories = exec.agent.ctx.get('workingDirectory') ?? ctx.get('workingDirectory')
  if (directories === undefined) throw new Error('codex-hybrid: run_code with an Agent requires workingDirectory')
  return directories.ensure(exec.agent, exec.signal)
}

export function resolveSandboxPolicy(ctx: Context, exec: ToolRunContext, includeParent = false): SandboxExecutionPolicy {
  const policy = exec.agent?.ctx.get('sandboxPolicy') ?? ctx.get('sandboxPolicy')
  if (policy === undefined) throw new Error('codex-hybrid: confined PTC runtime requires sandboxPolicy')
  const request: { session?: Agent['session']; parent?: symbol } = {}
  if (exec.agent !== undefined) request.session = exec.agent.session
  if (includeParent && exec.parent !== undefined) request.parent = exec.parent.token
  return policy.resolve(request)
}

export interface HybridDispatchHost {
  readonly ctx: Context
  readonly pipeline: ToolExecutionPipeline
  readonly allowNestedDirectTools: boolean
  readonly maxParallelSubCalls: number
  readonly maxSubCallsPerMinute: number
  readonly isDirect: (name: string) => boolean
  readonly isSdkTool?: (name: string) => boolean
  readonly getTool: (name: string, scope?: ScopeKey) => ToolDefinition | undefined
  readonly listTools: (scope?: ScopeKey) => readonly ToolDefinition[]
}

export interface HybridRunHost extends HybridDispatchHost {
  readonly outputLimit: number
  readonly stateOwners: WeakMap<object, WeakSet<PtcRuntime>>
  readonly unwrapRuntime: (runtime: PtcRuntime) => PtcRuntime
}

/** Replace `{ type: 'image', attachment }` entries matching finalized result images with `PtcImage`. */
function mapImageEntries(
  value: unknown,
  replace: (attachmentId: string) => PtcImage | undefined,
): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const items = value.map(item => mapImageEntries(item, replace))
    return items.some((item, index) => item !== value[index]) ? items : value
  }
  const record = value as Record<string, unknown>
  const attachment = record.attachment
  if (
    record.type === 'image'
    && attachment !== null
    && typeof attachment === 'object'
    && !Array.isArray(attachment)
    && typeof (attachment as { attachmentId?: unknown }).attachmentId === 'string'
  ) {
    const replaced = replace((attachment as { attachmentId: string }).attachmentId)
    if (replaced !== undefined) return replaced
  }
  const entries = Object.entries(record)
  const mapped = entries.map(([key, item]) => [key, mapImageEntries(item, replace)] as const)
  return mapped.some(([, item], index) => item !== entries[index]?.[1]) ? Object.fromEntries(mapped) : value
}

function substituteProgramImages(
  value: unknown,
  images: readonly Extract<ContentBlock, { type: 'image' }>[],
  createImage: (ref: ImageAttachmentRef) => PtcImage | undefined,
): PtcJsonValue | undefined {
  const refs = new Map<string, ImageAttachmentRef>(
    images.map(block => [String(block.attachment.attachmentId), block.attachment]),
  )
  const substituted = new Set<string>()
  const unreadable = new Set<string>()
  const result = mapImageEntries(value, attachmentId => {
    const ref = refs.get(attachmentId)
    if (ref === undefined) return undefined
    const programImage = createImage(ref)
    if (programImage === undefined) unreadable.add(attachmentId)
    else substituted.add(attachmentId)
    return programImage
  })
  return unreadable.size === 0 && substituted.size === refs.size ? (result as PtcJsonValue) : undefined
}

export interface HybridDispatchOptions {
  /** Wrap image-bearing results in `PtcImage` and text-only objects in `PtcInspectableValue` (for `run_code`). */
  readonly wrapProgramValues?: boolean
}

/** Shared nested execution: same step admission, policy pipeline, queue and logs for inspect and run_code. */
export function createHybridDispatch(
  host: HybridDispatchHost,
  exec: ToolRunContext,
  callSignal: AbortSignal,
  names?: readonly string[],
  options: HybridDispatchOptions = {},
) {
  callSignal.throwIfAborted()
  const { ctx, pipeline } = host
  const wrapProgramValues = options.wrapProgramValues === true
  const tools = ctx.tools
  const readableImage = (ref: ImageAttachmentRef): PtcImage | undefined => {
    const attachments = exec.agent?.ctx.get('attachments') ?? ctx.get('attachments')
    const fs = exec.agent?.ctx.get('fs') ?? ctx.get('fs')
    if (attachments === undefined || fs === undefined || typeof fs.processPathFromHostPath !== 'function') {
      return undefined
    }
    const access = resolveImageAttachmentAccess(attachments, hostPath => fs.processPathFromHostPath(hostPath), ref)
    return access === undefined ? undefined : new PtcImage(access.readonlyPath, ref)
  }
  const definitions = names === undefined
    ? host.listTools(exec.agent)
    : names.flatMap(name => {
      const tool = host.getTool(name, exec.agent)
      return tool === undefined ? [] : [tool]
    })
  const confine = wrapProgramValues && ctx.get('ptcRuntime')?.sandboxMode !== undefined
  const schemas = definitions.map(tool => projectBindingSchema(tool, true, confine))
  const runController = new AbortController()
  const onOuterAbort = (): void => { runController.abort(callSignal.reason) }
  callSignal.addEventListener('abort', onOuterAbort, { once: true })

  let dispatches = 0
  let maxSubCalls = Infinity
  let subCallWindowMs = 60_000
  let subSeq = 1
  let closed = false

  interface PendingDispatch {
    start(): Promise<void>
    classify(): 'parallel' | 'exclusive'
    abandon(): void
    commit(): Promise<void>
    flight: Promise<void>
    settled: boolean
    mode?: 'parallel' | 'exclusive'
  }

  const pendingQueue: PendingDispatch[] = []
  const commitQueue: PendingDispatch[] = []
  const inFlight = new Set<Promise<void>>()
  const logWork = new Set<Promise<void>>()
  let exclusiveActive = false
  let driving = false
  let driverRun: Promise<void> = Promise.resolve()
  let wake: (() => void) | undefined
  const wakeup = (): void => {
    const release = wake
    wake = undefined
    release?.()
  }

  const shapeDispatchLog = async (dispatch: PtcDispatchLog): Promise<ContentBlock[]> => {
    try {
      return await ctx.waterfall(
        scopeTarget(tools, dispatch.agent),
        'tools/ptc-dispatch-log',
        dispatch,
        () => Promise.resolve(dispatch.content),
      )
    } catch (error: unknown) {
      ctx.logger.warn(`codex-hybrid: ptc-dispatch-log listener failed for ${dispatch.name}: ${toolErrorMessage(error)}`)
      return dispatch.content
    }
  }

  const drive = (): Promise<void> => {
    if (driving) return driverRun
    driving = true
    driverRun = (async () => {
      try {
        for (;;) {
          const waitSignal = new Promise<void>((resolve) => { wake = resolve })
          const commitHead = commitQueue[0]
          if (commitHead !== undefined && commitHead.settled) {
            commitQueue.shift()
            await commitHead.commit()
            if (commitHead.mode === 'exclusive') exclusiveActive = false
            continue
          }
          const head = pendingQueue[0]
          if (head !== undefined && !closed && !runController.signal.aborted && !exclusiveActive) {
            const mode = head.classify()
            const canStart = mode === 'parallel'
              ? inFlight.size < host.maxParallelSubCalls && commitQueue.every(entry => entry.mode !== 'exclusive')
              : inFlight.size === 0 && commitQueue.length === 0
            if (canStart) {
              pendingQueue.shift()
              head.mode = mode
              if (mode === 'exclusive') exclusiveActive = true
              await head.start()
              commitQueue.push(head)
              if (!head.settled) {
                const wrapped = head.flight.finally(() => {
                  inFlight.delete(wrapped)
                  wakeup()
                })
                inFlight.add(wrapped)
              }
              continue
            }
          }
          if (pendingQueue.length === 0 && commitQueue.length === 0 && inFlight.size === 0) break
          if ((closed || runController.signal.aborted) && commitQueue.length === 0 && inFlight.size === 0) break
          await waitSignal
        }
      } finally {
        driving = false
      }
    })()
    return driverRun
  }

  const drainDispatches = async (): Promise<void> => {
    closed = true
    wakeup()
    await drive()
    await Promise.allSettled(inFlight)
    while (commitQueue.length > 0) {
      const entry = commitQueue.shift()!
      if (entry.settled) await entry.commit()
    }
    await Promise.allSettled(logWork)
  }

  const runOver = (): boolean => closed || runController.signal.aborted || callSignal.aborted

  const runBinding = (schema: Readonly<ToolSchema>) => async (rawBindingArgs: unknown): Promise<PtcJsonValue> => {
    if (runOver()) {
      throw new Error(`${exec.name} is over (${String(runController.signal.reason)}); cannot start ${schema.name}`)
    }
    dispatches++
    if (dispatches > maxSubCalls) {
      const limitError = new ToolCallLimitExceededError(exec.name, maxSubCalls, subCallWindowMs)
      runController.abort(limitError)
      throw limitError
    }
    const usesProgramImage = wrapProgramValues && (schema.name === 'read_image' || schema.name === 'cua')
    const normalized = jsonNormalizeArgs(rawBindingArgs)
    const subCallId = ToolCallId(`${exec.callId}:ptc:${subSeq++}`)
    const input: ToolExecutionInput = {
      callId: subCallId,
      rootCallId: exec.rootCallId,
      name: schema.name,
      arguments: normalized.dispatched,
      ...(exec.agent === undefined ? {} : { agent: exec.agent }),
      ...(exec.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
      schema,
      signal: runController.signal,
      parent: { token: exec.token, host: exec.host },
    }
    const outcome = await new Promise<
      | {
        isError: false
        value: PtcJsonValue
        content: ContentBlock[]
        programValue?: PtcJsonValue
        imageRemoved: boolean
        imagesCount: number
      }
      | { isError: true; message: string }
    >((resolve, reject) => {
      let parked: (ScheduledToolDispatch & { exec: ToolRunContext }) | undefined
      const settle = (
        result: ToolExecutionResult,
        imageRemoved: boolean,
        imagesCount: number,
        programValue?: PtcJsonValue,
      ): void => {
        resolve(result.isError
          ? { isError: true, message: result.error.message }
          : {
            isError: false,
            value: result.value as PtcJsonValue,
            content: result.content,
            ...(programValue === undefined ? {} : { programValue }),
            imageRemoved,
            imagesCount,
          })
        if (exec.agent === undefined) return
        const agent = exec.agent
        const task = (async () => {
          const logged = await shapeDispatchLog({
            exec, agent, subCallId, name: schema.name, isError: result.isError, content: result.content,
          })
          agent.session.append('tool/ptc-dispatch', {
            rootCallId: exec.rootCallId,
            parentCallId: exec.callId,
            subCallId,
            name: schema.name,
            arguments: normalized.logged,
            isError: result.isError,
            ...(result.error?.info === undefined ? {} : { error: result.error.info }),
            content: logged,
            ...(result.meta === undefined ? {} : { meta: result.meta as PtcJsonValue }),
          })
        })().finally(() => { logWork.delete(task) })
        logWork.add(task)
      }
      pendingQueue.push({
        flight: Promise.resolve(),
        settled: false,
        classify: () => pipeline.executionMode(input).kind,
        abandon: () => {
          reject(new Error(`${exec.name} is over (${String(runController.signal.reason)}); ${schema.name} tool call abandoned`))
        },
        async start(): Promise<void> {
          exec.agent?.session.append('tool/ptc-dispatch-start', {
            rootCallId: exec.rootCallId, parentCallId: exec.callId, subCallId, name: schema.name, arguments: normalized.logged,
          })
          const prepared = await pipeline.prepare(input)
          if (prepared.kind === 'dispatch') {
            this.flight = pipeline.dispatch(prepared.exec).then((dispatchOutcome) => {
              parked = { ...dispatchOutcome, exec: prepared.exec }
              this.settled = true
            })
            return
          }
          parked = { kind: prepared.kind, exec: prepared.exec, result: prepared.result }
          this.settled = true
        },
        async commit(): Promise<void> {
          if (parked === undefined) return
          const result = await pipeline.complete(parked.exec, parked)
          const images = result.content.filter(
            (block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image',
          )
          let programValue: PtcJsonValue | undefined
          if (!result.isError && images.length > 0) {
            if (usesProgramImage && images.length === 1) {
              try {
                programValue = readableImage(images[0]!.attachment)
              } catch (error) {
                ctx.logger.warn(`codex-hybrid: ${schema.name} image stays in model context: ${toolErrorMessage(error)}`)
              }
            } else if (wrapProgramValues && !usesProgramImage) {
              try {
                programValue = substituteProgramImages(result.value, images, readableImage)
              } catch (error) {
                ctx.logger.warn(`codex-hybrid: ${schema.name} result images stay in model context: ${toolErrorMessage(error)}`)
              }
            }
            if (programValue === undefined) {
              exec.deferContext(createUserMessage({ content: result.content, source: { kind: 'ptc-mode' } }))
            }
          }
          for (const context of result.additionalContexts ?? []) exec.deferContext(context)
          if (result.concludesTurn) exec.concludeTurn()
          const hadInitialImage = parked.result.content.some(block => block.type === 'image')
          settle(result, hadInitialImage && images.length === 0, images.length, programValue)
          while (logWork.size > host.maxParallelSubCalls) await Promise.race(logWork)
        },
      })
      wakeup()
      void drive()
    })
    if (runOver()) {
      throw new Error(`${exec.name} is over (${String(runController.signal.reason)}); ${schema.name} result discarded`)
    }
    if (outcome.isError) {
      if (wrapProgramValues && schema.name === 'grep' && /regex parse error/i.test(outcome.message)) {
        const hint = host.isDirect('grep')
          ? 'Hint: JS string literals strip single backslashes; use /.../.source, String.raw`...`, \\\\, or direct `grep`.'
          : 'Hint: JS string literals strip single backslashes; use /.../.source, String.raw`...`, or \\\\.'
        throw new Error(`${outcome.message}\n${hint}`)
      }
      throw new Error(outcome.message)
    }
    if (usesProgramImage) {
      if (outcome.programValue !== undefined) return outcome.programValue
      if (outcome.imageRemoved) {
        const text = outcome.content
          .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
          .map(block => block.text)
          .join('\n')
        throw new Error(`Image output was removed by a tool output policy.\n${text}`)
      }
      if (schema.name === 'read_image' && outcome.imagesCount !== 1 || outcome.imagesCount > 1) {
        throw new Error('Image-producing tools must return exactly one image')
      }
    }
    if (outcome.programValue !== undefined) return outcome.programValue
    if (
      wrapProgramValues
      && outcome.value !== null
      && typeof outcome.value === 'object'
      && outcome.content.length > 0
      && outcome.content.every((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    ) {
      return new PtcInspectableValue(
        outcome.value as PtcJsonValue[] | { [key: string]: PtcJsonValue },
        outcome.content.map(block => block.text).join('\n'),
      )
    }
    return outcome.value
  }

  const binding = (schema: Readonly<ToolSchema>): PtcBindingFunction => {
    const execute = runBinding(schema)
    return (rawBindingArgs: unknown, signal?: AbortSignal): Promise<PtcJsonValue> => {
      if (signal === undefined) return execute(rawBindingArgs)
      const onAbort = (): void => { runController.abort(signal.reason) }
      signal.addEventListener('abort', onAbort, { once: true })
      return execute(rawBindingArgs).finally(() => {
        signal.removeEventListener('abort', onAbort)
      })
    }
  }

  // A native composite awaits its children. Reject queued work on cancellation
  // immediately rather than waiting for the outer execution to finish first.
  runController.signal.addEventListener('abort', () => {
    while (pendingQueue.length > 0) pendingQueue.shift()!.abandon()
    wakeup()
  }, { once: true })

  const functions: Record<string, PtcBindingFunction> = Object.create(null) as Record<string, PtcBindingFunction>
  const canBindSdk = host.isSdkTool ?? ((name: string) => host.allowNestedDirectTools || !host.isDirect(name))
  for (const schema of schemas) {
    if (!canBindSdk(schema.name)) continue
    Object.defineProperty(functions, schema.name, { enumerable: true, value: binding(deepFreeze(schema)) })
  }

  return {
    functions,
    signal: runController.signal,
    setBudget(timeoutMs: number | null) {
      subCallWindowMs = timeoutMs ?? 60_000
      maxSubCalls = timeoutMs === null ? Infinity : Math.max(1, Math.floor(timeoutMs / 60_000 * host.maxSubCallsPerMinute))
    },
    async close() {
      callSignal.removeEventListener('abort', onOuterAbort)
      runController.abort(`${exec.name} settled`)
      await drainDispatches()
    },
  }
}

export async function executeHybridRunCode(
  host: HybridRunHost,
  rawArgs: RunCodeArgs,
  exec: ToolRunContext,
  callSignal: AbortSignal,
): Promise<RunCodeOutput> {
  const { ctx } = host
  const runtime = requirePtcRuntime(ctx)
  validateEscalationArgs(rawArgs.sandbox_permissions, rawArgs.justification)
  if (rawArgs.timeoutMs !== undefined && runtime.timeout === undefined) {
    throw new Error('timeoutMs is not available for this PTC runtime')
  }
  if (rawArgs.timeoutMs !== undefined && (!Number.isFinite(rawArgs.timeoutMs) || rawArgs.timeoutMs <= 0)) {
    throw new Error('invalid timeoutMs: expected a positive finite number')
  }
  const standingPolicy = runtime.sandboxMode === undefined ? undefined : resolveSandboxPolicy(ctx, exec, false)
  let policy = runtime.sandboxMode === undefined ? undefined : resolveSandboxPolicy(ctx, exec, true)
  if (rawArgs.sandbox_permissions !== undefined && rawArgs.justification !== undefined) {
    if (policy === undefined) throw new Error('sandbox_permissions is not available for this PTC runtime')
    const approver = exec.agent?.ctx.get('approval') ?? ctx.get('approval')
    const approvedMode = await approveEscalation({
      requestedMode: rawArgs.sandbox_permissions,
      justification: rawArgs.justification,
      effectiveMode: policy.mode,
      subject: 'program',
    }, { approver, agent: exec.agent, callId: exec.callId, toolName: RUN_CODE_NAME, signal: callSignal })
    policy = { ...policy, mode: approvedMode }
  }
  const escalatedMode = policy !== undefined && policy.mode !== standingPolicy?.mode ? policy.mode : undefined
  const sandboxPolicyService = exec.agent?.ctx.get('sandboxPolicy') ?? ctx.get('sandboxPolicy')
  const releaseExecutionMode = escalatedMode !== undefined && typeof sandboxPolicyService?.registerExecutionMode === 'function'
    ? sandboxPolicyService.registerExecutionMode(exec.token, escalatedMode)
    : undefined
  const cwd = await resolveWorkingDirectory(ctx, { ...exec, signal: callSignal })
  const dispatch = createHybridDispatch(host, exec, callSignal, undefined, { wrapProgramValues: true })
  const format = resolveProgramFormat(runtime)
  let result: PtcRunResult
  try {
    if (exec.agent !== undefined && typeof runtime.release === 'function') {
      const agent = exec.agent
      let runtimes = host.stateOwners.get(agent)
      if (runtimes === undefined) {
        runtimes = new WeakSet()
        host.stateOwners.set(agent, runtimes)
      }
      const provider = host.unwrapRuntime(runtime)
      if (!runtimes.has(provider)) {
        agent.ctx.effect(() => () => runtime.release(agent), 'Codex hybrid PTC retained environment')
        runtimes.add(provider)
      }
    }
    const spec = runtime.resolve({
      program: rawArgs.code,
      ...(format === 'function-body' ? {} : { discardCompletion: true }),
      ...(exec.agent === undefined || escalatedMode !== undefined ? {} : { stateOwner: exec.agent }),
      bindings: [{ global: 'tools', functions: dispatch.functions, errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' } }],
      signal: dispatch.signal,
      ...(cwd === undefined ? {} : { cwd }),
      ...(policy === undefined ? {} : { sandboxPolicy: policy }),
      ...(rawArgs.timeoutMs === undefined ? {} : { timeoutMs: rawArgs.timeoutMs }),
    })
    dispatch.setBudget(spec.timeoutMs)
    result = await runtime.run(spec)
  } finally {
    try {
      await dispatch.close()
    } finally {
      releaseExecutionMode?.()
    }
  }

  const outputEntries: readonly PtcOutput[] = Array.isArray(result.output) ? result.output : []
  const logsTextRaw = outputEntries
    .filter((entry): entry is Extract<PtcOutput, { type: 'text' }> => entry.type === 'text')
    .map(entry => entry.text)
    .join('')
  const logs = logsTextRaw.length === 0 ? [] : logsTextRaw.replace(/\r?\n$/u, '').split(/\r?\n/u)
  const imageOutputs = outputEntries.filter((entry): entry is Extract<PtcOutput, { type: 'image' }> => entry.type === 'image')
  if (imageOutputs.length > 0) {
    exec.deferContext(createUserMessage({
      content: imageOutputs.map(entry => ({ type: 'image' as const, attachment: entry.attachment })),
      source: { kind: 'ptc-mode' },
    }))
  }

  if (result.error) {
    const limitError = dispatch.signal.reason instanceof ToolCallLimitExceededError ? dispatch.signal.reason : undefined
    const truncation = result.outputTruncated ? '\nOutput was truncated.' : ''
    if (result.error.kind === 'abort' && exec.signal.aborted && limitError === undefined) {
      const message = (runtime.retainsState ? `tool call aborted: ${result.error.message}` : 'tool call aborted') + truncation
      const error = new HarnessError(message, TOOL_ABORTED)
      error.name = 'AbortError'
      throw error
    }
    const logsText = logs.length > 0 ? `\nCaptured output:\n${logs.join('\n')}` : ''
    const sandboxText = result.sandbox === undefined ? ''
      : `\nFile sandbox: ${result.sandbox.mode}${result.sandbox.enforcement === undefined ? '' : `; enforcement: ${result.sandbox.enforcement}`}${result.sandbox.denied ? '; operation denied' : ''}.`
    const failureText = limitError === undefined || limitError.message === result.error.message
      ? result.error.message
      : `${limitError.message}\n${result.error.message}`
    const notice = sandboxText + (result.sandbox?.denied ? escalationGuidance(runtime.sandboxMode) : '') + truncation
    const message = `code run failed (${result.error.kind}): ${failureText}${logsText}`
    throw new CodeRunFailedError(boundProgramText(message, host.outputLimit ? Math.max(1, host.outputLimit - notice.length) : 0) + notice)
  }
  return {
    logs,
    ...(result.outputTruncated ? { outputTruncated: true } : {}),
    ...(result.sandbox === undefined ? {} : { sandbox: result.sandbox }),
    ...(result.value === undefined ? {} : { result: result.value }),
  }
}
