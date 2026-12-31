/** Experimental asymmetric hybrid executor: direct Codex wire tools + `run_code` SDK batching. */
import { symbols, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { ESCALATION_TARGETS } from '@deepseek-ai/dsh-sandbox'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool, parameterSchemaSpecToJsonSchema, RUN_CODE_NAME, ToolNotFoundError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools'
import { ToolEntries, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import {
  findAgentOwnToolFilter,
  isToolBlockedByAgentFilter,
  markFilterAwareRootScope,
  wrapFilteredToolIfDeferred,
} from '../policy/agent-tool-filter.ts'
import { createInspectTool } from './inspect.ts'
import { renderHybridToolsSdk } from './hybrid-sdk.ts'
import { CodeResetFailedError, HybridProgramCalls, renderRunCodeText, toolErrorMessage } from './program-calls.ts'
import {
  escalationGuidance,
  executeHybridRunCode,
  projectBindingSchema,
  requirePtcRuntime,
  resolveProgramFormat,
  resolveRunCodeDescription,
  resolveSandboxPolicy,
  type HybridDispatchHost,
  type RunCodeArgs,
  type RunCodeOutput,
} from './subcall-scheduler.ts'

/** Direct wire tools called natively alongside `run_code` (omitted from `tools:sdk`). */
export const DEFAULT_HYBRID_DIRECT_TOOLS = [
  'bash',
  'pwsh',
  'apply_patch',
  'update_plan',
  'activate_tools',
  'cua_run_code',
  'read_image',
  'web_search',
  'ask_user_question',
  'exit_plan_mode',
  'skill',
  'present',
  'document_convert',
  'document_recalculate',
  'document_render',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'change_host',
  'list_host',
  'ralph',
  'workflow',
  'create_goal',
  'get_goal',
  'update_goal',
  'goal',
] as const

export interface Config {
  /** Register a direct, read-only composite in this preset scope. */
  enableInspect: boolean
  /** Render compact SDK signatures instead of full generated type maps. */
  compactSdk: boolean
  /** Limit model-facing program output; zero keeps the original unbounded renderer. */
  maxRunCodeOutputChars: number
  /** Native wire tools kept directly callable (not placed in `tools:sdk`). */
  directTools: string[]
  /** Tools exposed both directly on the wire and inside `run_code` (`tools:sdk`). */
  dualTools: string[]
  /** Source tools hidden from the preset scope while keeping companion plugins (e.g. `todos` projection). */
  hiddenTools: string[]
  /** Unconditional tools deferred via `activate_tools` / `deferLoading: true` by default. */
  deferredTools: string[]
  /** Permit calling direct wire tools inside `run_code` as well (default false). */
  allowNestedDirectTools: boolean
  /** Maximum concurrent direct/outer calls in one model batch. */
  maxParallelToolCalls: number
  /** Maximum overlapping concurrency-safe subcalls inside `run_code` or `inspect`. */
  maxParallelSubCalls: number
  /** Nested tool-call attempts per minute of runtime timeout budget. */
  maxSubCallsPerMinute: number
}

export const Config: z<Partial<Config>, Config> = z.object({
  enableInspect: z.boolean().default(false),
  compactSdk: z.boolean().default(false),
  maxRunCodeOutputChars: z.natural().default(0),
  directTools: z.array(z.string()).default([...DEFAULT_HYBRID_DIRECT_TOOLS]),
  dualTools: z.array(z.string()).default([]),
  hiddenTools: z.array(z.string()).default([]),
  deferredTools: z.array(z.string()).default([]),
  allowNestedDirectTools: z.boolean().default(false),
  maxParallelToolCalls: z.natural().min(1).default(10),
  maxParallelSubCalls: z.natural().min(1).default(10),
  maxSubCallsPerMinute: z.natural().min(1).default(1024),
})

const HYBRID_INSTRUCTION = [
  'This session uses an asymmetric hybrid tool architecture:',
  `- Direct wire tools (such as \`bash\`/\`pwsh\`, \`apply_patch\`, \`update_plan\`, \`activate_tools\`, etc.) are declared natively — call them directly as normal tool calls, NOT inside \`${RUN_CODE_NAME}\`.`,
  `- SDK-only tools (listed under \`tools:sdk\`, such as file reading/searching, \`web_fetch\`, and subagent helpers) are callable ONLY inside \`${RUN_CODE_NAME}\` via \`await tools.<name>(args)\` — direct tool calls to SDK-only names fail.`,
  `- Prefer batching multiple independent reads/searches in a single \`${RUN_CODE_NAME}\` program with \`Promise.all\`, filtering raw data in code, and returning concise findings before applying edits with \`apply_patch\`.`,
].join('\n')

const RUN_CODE_DESCRIPTION_PARAM_DESCRIPTION =
  'Clear, concise description of what this program does in active voice, 5-10 words (shown in the UI).'

const RUN_CODE_CONTROLS = {
  timeoutMs: { type: 'number', description: 'Positive elapsed-time budget in milliseconds, capped by the deployment maximum.' },
  sandbox_permissions: { type: 'string', enum: [...ESCALATION_TARGETS], description: 'Wider sandbox mode for this complete program execution; requires justification and approval.' },
  justification: { type: 'string', description: 'Reason this complete program needs wider access, shown to the user for approval. Use the language of the user\'s current request.' },
} as const

function unwrapRuntime(runtime: PtcRuntime): PtcRuntime {
  let provider = runtime
  for (;;) {
    const original = (provider as PtcRuntime & { [symbols.original]?: PtcRuntime })[symbols.original]
    if (original === undefined) return provider
    provider = original
  }
}

const STOCK_PWSH_DESC_PREFIX = 'Execute a PowerShell command (`pwsh -Command`)'
const STOCK_BASH_DESC_PREFIX = 'Execute a bash command (`bash -c`)'
const STOCK_SHELL_ALLOWED_KEYS = new Set([
  'command', 'description', 'justification', 'run_in_background', 'sandbox_permissions', 'timeoutMs', 'workdir',
])
const COMPACT_PWSH_PARAM_DOCS: Readonly<Record<string, string>> = {
  description: '5-10 word UI summary.',
  command: 'PowerShell command.',
  timeoutMs: 'Timeout ms; promotes to background job on expiry.',
  workdir: 'Working dir (defaults to workspace).',
  run_in_background: 'Run as background job (no timeout); collect via job_output, stop via job_kill.',
  sandbox_permissions: 'Narrowest wider mode to retry denied command once; asks approval.',
  justification: 'One sentence in user language; required with sandbox_permissions.',
}
const COMPACT_BASH_PARAM_DOCS: Readonly<Record<string, string>> = {
  ...COMPACT_PWSH_PARAM_DOCS,
  command: 'Bash command.',
}

function cloneCompactShellTool(
  definition: ToolDefinition,
  compactDescription: string,
  paramDocs: Readonly<Record<string, string>>,
): ToolDefinition {
  const rawParams = definition.parameters as { properties: Record<string, Record<string, unknown>> }
  const nextProps: Record<string, Record<string, unknown>> = {}
  for (const [key, schema] of Object.entries(rawParams.properties)) {
    nextProps[key] = { ...schema, description: paramDocs[key] ?? schema.description }
  }
  const nextParams = { ...rawParams, properties: nextProps }
  const descriptors = Object.getOwnPropertyDescriptors(definition) as PropertyDescriptorMap
  descriptors.description = { value: compactDescription, enumerable: true, configurable: true }
  descriptors.parameters = { value: nextParams, enumerable: true, configurable: true }
  descriptors.origin = { value: definition.origin ?? definition, enumerable: true, configurable: true }
  return Object.defineProperties(Object.create(Object.getPrototypeOf(definition)) as object, descriptors) as ToolDefinition
}

function buildCompactPwshTool(definition: ToolDefinition): ToolDefinition | undefined {
  if (definition.name !== 'pwsh' || !definition.description.startsWith(STOCK_PWSH_DESC_PREFIX)) return undefined
  const rawParams = definition.parameters as { properties?: Record<string, Record<string, unknown>> } | undefined
  const props = rawParams?.properties
  if (!props || !Object.hasOwn(props, 'command') || !Object.hasOwn(props, 'description')) return undefined
  for (const key of Object.keys(props)) {
    if (!STOCK_SHELL_ALLOWED_KEYS.has(key)) return undefined
  }
  const hasWinSandbox = definition.description.includes('ConstrainedLanguage')
  const compactDescription =
    'Run `pwsh -Command` in a fresh process; pass `workdir` (not `cd`), `description` before `command`. '
    + 'Windows paths (`C:\\...`); `$env:NAME`; `$env:DSH_*` has harness facts. Tail-truncated (full path noted). '
    + 'Killed process exits `[exit code: 1]` without signal (interruption). Verify resolved path before delete/move. '
    + 'Never assign case-insensitive automatic vars (`$HOME`). Blocked fs prints `[sandbox: file access denied under <mode> mode]`; do not work around.'
    + (hasWinSandbox
      ? ' Windows sandbox: read-only uses ConstrainedLanguage (core types/cmdlets only); workspace-write uses FullLanguage. No named pipes in confined modes (child piped stdio gives EPERM; use inherit/ignore or PS pipelines); escalate exact command once or restructure.'
      : '')
  return cloneCompactShellTool(definition, compactDescription, COMPACT_PWSH_PARAM_DOCS)
}

function buildCompactBashTool(definition: ToolDefinition): ToolDefinition | undefined {
  if (definition.name !== 'bash' || !definition.description.startsWith(STOCK_BASH_DESC_PREFIX)) return undefined
  const rawParams = definition.parameters as { properties?: Record<string, Record<string, unknown>> } | undefined
  const props = rawParams?.properties
  if (!props || !Object.hasOwn(props, 'command') || !Object.hasOwn(props, 'description')) return undefined
  for (const key of Object.keys(props)) {
    if (!STOCK_SHELL_ALLOWED_KEYS.has(key)) return undefined
  }
  const compactDescription =
    'Run `bash -c` in a fresh shell; pass `workdir` (not `cd`), `description` before `command`. '
    + '`$DSH_*` has harness facts. Tail-truncated (full path noted). '
    + 'Verify resolved target path before delete/move and guard unset vars with `${VAR:?}`. '
    + 'Blocked fs prints `[sandbox: file access denied under <mode> mode]`; do not work around.'
  return cloneCompactShellTool(definition, compactDescription, COMPACT_BASH_PARAM_DOCS)
}

/** Asymmetric hybrid root registry: direct Codex tools on the wire + SDK batching via `run_code`. */
export class CodexHybridExecutor implements ToolRegistry {
  private readonly entries = new ToolEntries('codex-hybrid-executor')
  private readonly dispatchHost: HybridDispatchHost
  private readonly config: Config
  private readonly directTools: ReadonlySet<string>
  private readonly dualTools: ReadonlySet<string>
  private readonly hiddenTools: ReadonlySet<string>
  private readonly calls: HybridProgramCalls
  private readonly compactedDirect = new WeakMap<ToolDefinition, ToolDefinition>()
  private runCodeTool: ToolDefinition | undefined

  constructor(private readonly ctx: Context, config: Partial<Config> = {}) {
    this.config = Config(config)
    if (this.config.maxRunCodeOutputChars && this.config.maxRunCodeOutputChars < 512) {
      throw new Error('maxRunCodeOutputChars must be 0 or at least 512')
    }
    const directTools = new Set(this.config.directTools.map(item => item.trim()).filter(Boolean))
    if (this.config.enableInspect) directTools.add('inspect')
    const dualTools = new Set(this.config.dualTools.map(item => item.trim()).filter(Boolean))
    dualTools.delete(RUN_CODE_NAME)
    for (const name of dualTools) directTools.add(name)
    this.directTools = directTools
    this.dualTools = dualTools
    this.hiddenTools = new Set(this.config.hiddenTools.map(item => item.trim()).filter(Boolean))
    this.calls = new HybridProgramCalls(ctx)
    const pipeline = new ToolExecutionPipeline(ctx, {
      get: (name, scope) => {
        if (this.isBlocked(name, scope)) return undefined
        if (name === RUN_CODE_NAME) return this.requireRunCodeTool()
        const definition = this.entries.get(name, scope)
        if (definition === undefined) return undefined
        const wrapped = wrapFilteredToolIfDeferred(findAgentOwnToolFilter(scope), definition)
        return this.isDirectTool(name) ? this.presentDirectTool(wrapped) : wrapped
      },
      reject: (exec) => {
        const name = exec.name
        if (this.isBlocked(name, exec.agent)) {
          return new ToolNotFoundError(name)
        }
        if (exec.parent === undefined) {
          if (name === RUN_CODE_NAME || this.isDirectTool(name)) return undefined
          return new ToolNotFoundError(name, [RUN_CODE_NAME])
        }
        if (!this.isSdkTool(name)) {
          return new ToolNotFoundError(name)
        }
        return undefined
      },
    })
    this.dispatchHost = {
      ctx, pipeline,
      allowNestedDirectTools: this.config.allowNestedDirectTools,
      maxParallelSubCalls: this.config.maxParallelSubCalls,
      maxSubCallsPerMinute: this.config.maxSubCallsPerMinute,
      isDirect: name => this.isDirectTool(name),
      isSdkTool: name => this.isSdkTool(name),
      getTool: (name, scope) => this.registeredTool(name, scope),
      listTools: scope => this.registeredTools(scope),
    }
  }

  register(tool: ToolDefinition): () => void {
    return this.entries.register(tool)
  }

  include(registry: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
    return this.entries.include(registry)
  }

  private presentDirectTool(definition: ToolDefinition): ToolDefinition {
    if (!this.config.compactSdk) return definition
    const cached = this.compactedDirect.get(definition)
    if (cached !== undefined) return cached
    const compacted = buildCompactPwshTool(definition) ?? buildCompactBashTool(definition) ?? definition
    this.compactedDirect.set(definition, compacted)
    return compacted
  }

  private isBlocked(name: string, scope?: ScopeKey): boolean {
    return this.hiddenTools.has(name) || isToolBlockedByAgentFilter(findAgentOwnToolFilter(scope), name)
  }

  get(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    if (this.isBlocked(name, scope)) return undefined
    if (name === RUN_CODE_NAME) return this.requireRunCodeTool()
    if (!this.isDirectTool(name)) return undefined
    const definition = this.entries.get(name, scope)
    return definition === undefined ? undefined : this.presentDirectTool(wrapFilteredToolIfDeferred(findAgentOwnToolFilter(scope), definition))
  }

  getAll(scope?: ScopeKey): readonly ToolDefinition[] {
    const filter = findAgentOwnToolFilter(scope)
    const direct: ToolDefinition[] = []
    for (const definition of this.entries.getAll(scope)) {
      if (this.hiddenTools.has(definition.name) || isToolBlockedByAgentFilter(filter, definition.name)) continue
      if (!this.isDirectTool(definition.name)) continue
      direct.push(this.presentDirectTool(wrapFilteredToolIfDeferred(filter, definition)))
    }
    return [...direct, this.requireRunCodeTool()]
  }

  /** Resolve any non-hidden registered tool (direct or SDK-only) for this registry. */
  registeredTool(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    if (this.isBlocked(name, scope)) return undefined
    const definition = this.entries.get(name, scope)
    return definition === undefined ? undefined : wrapFilteredToolIfDeferred(findAgentOwnToolFilter(scope), definition)
  }

  /** List all non-hidden registered tools (direct and SDK-only) for this registry. */
  registeredTools(scope?: ScopeKey): readonly ToolDefinition[] {
    const filter = findAgentOwnToolFilter(scope)
    const visible: ToolDefinition[] = []
    for (const definition of this.entries.resolveAll(scope)) {
      if (this.hiddenTools.has(definition.name) || isToolBlockedByAgentFilter(filter, definition.name)) continue
      visible.push(wrapFilteredToolIfDeferred(filter, definition))
    }
    return visible
  }

  /** Whether a model step declares this registry's `run_code` entry. */
  declaredBy(toolStep: ToolStep | undefined): boolean {
    if (toolStep === undefined) return true
    const entry = this.requireRunCodeTool()
    return toolStep.declarations.some(definition => definition === entry || definition.origin === entry)
  }

  /** Mount this hybrid registry as the scope's root and register its prompt sections. */
  mountRoot(): () => void {
    const ctx = this.ctx
    const sdkOnly = this.directTools.size === 0
    const dispose = ctx.effect(function* (this: CodexHybridExecutor) {
      yield ctx.tools.setRoot(this)
      const ownerScope = scopeOf(ctx)
      if (ownerScope !== undefined) yield markFilterAwareRootScope(ownerScope)
      yield ctx.systemPrompt.section({
        name: sdkOnly ? 'tools:ptc' : 'tools:hybrid',
        order: ctx.systemPrompt.getSectionOrder('PTC_ONLY'),
        interpolate: false,
        text: context => {
          if (!this.declaredBy(context.toolStep)) return ''
          const visible = this.registeredTools(context.scope)
          if (sdkOnly) {
            const names = new Set(visible.map(tool => tool.name))
            return [
              'Only call `run_code`. Use the SDK below, not raw shell commands.',
              names.has('apply_patch') && 'Edit via `tools.apply_patch`.',
              names.has('write') && 'Read before overwriting with `tools.write`; report only path/operation.',
            ].filter(Boolean).join(' ')
          }
          return this.config.compactSdk ? this.hybridGuidance(visible) : HYBRID_INSTRUCTION
        },
      })
      yield ctx.systemPrompt.section({
        name: 'tools:sdk',
        order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK'),
        interpolate: false,
        text: context => {
          if (!this.declaredBy(context.toolStep)) return ''
          return this.renderSdk(this.registeredTools(context.scope))
        },
      })
      if (typeof (ctx as Partial<Context>).on === 'function') {
        yield ctx.on('ptc-runtime/state-lost', ({ owner }) => {
          const agent = owner as Partial<Agent> | undefined
          if (typeof agent?.inject !== 'function') return
          agent.inject(createUserMessage({
            content: [{ type: 'text', text: 'Program environment reset; retained variables cleared. Completed tool effects remain.' }],
            source: { kind: 'ptc-mode' },
          }))
        })
      }
    }.bind(this), 'codex-hybrid: root registry')
    return () => { void dispose() }
  }

  inspectTool(): ToolDefinition {
    return createInspectTool(this.dispatchHost)
  }

  private hybridGuidance(tools: readonly ToolDefinition[]): string {
    const active = new Set(tools.map(tool => tool.name).filter(name => !this.hiddenTools.has(name)))
    const runtime = this.ctx.get('ptcRuntime')
    const emitVerb = runtime === undefined || resolveProgramFormat(runtime) === 'function-body' ? 'Return' : 'Emit'
    const dual = [...this.dualTools].filter(name => active.has(name)).sort()
    const prefs = [
      this.config.enableInspect && active.has('inspect') && (active.has('read') || active.has('grep'))
        && '`inspect` for excerpts, `run_code` for filtering/batching (`Promise.all`)',
      active.has('apply_patch') && this.isDirectTool('apply_patch') && '`apply_patch` for edits',
      active.has('write') && !this.isDirectTool('write') && `SDK \`write\` for new/full files (read first; ${emitVerb} just path/operation.)`,
    ].filter(Boolean)
    const dualNote = dual.length > 0
      ? ` Dual tools (${dual.map(name => `\`${name}\``).join(', ')}) work both directly and in \`run_code\`.`
      : ''
    return `Call wire tools directly (or in parallel); SDK methods in \`run_code\`.${dualNote}${prefs.length > 0 ? ` Prefer ${prefs.join(', ')}.` : ''}`
  }

  isDirectTool(name: string): boolean {
    return this.directTools.has(name)
  }

  isDualTool(name: string): boolean {
    return this.dualTools.has(name)
  }

  isSdkTool(name: string): boolean {
    if (name === RUN_CODE_NAME || this.hiddenTools.has(name)) return false
    return this.config.allowNestedDirectTools || this.dualTools.has(name) || !this.isDirectTool(name)
  }

  renderSdk(tools: readonly ToolDefinition[]): string {
    const runtime = requirePtcRuntime(this.ctx)
    const confine = runtime.sandboxMode !== undefined
    const sdkTools = tools.filter(definition => this.isSdkTool(definition.name))
    return renderHybridToolsSdk(
      sdkTools.map(definition => ({
        ...projectBindingSchema(definition, false, confine),
        output: definition.output.schema,
      })),
      runtime.language,
      resolveProgramFormat(runtime),
      this.config.compactSdk,
      this.directTools.size === 0,
    )
  }

  async reset(agent: Agent): Promise<void> {
    const runtime = requirePtcRuntime(this.ctx)
    if (!runtime.retainsState) {
      throw new CodeResetFailedError('The PTC runtime does not retain an environment')
    }
    try {
      await this.calls.reset(agent.session.id, () => runtime.release(agent), () => {
        agent.inject(createUserMessage({
          content: [{ type: 'text', text: 'Program environment reset; retained variables cleared. Completed tool effects remain.' }],
          source: { kind: 'ptc-mode' },
        }))
      })
    } catch (error) {
      throw new CodeResetFailedError(`Program environment reset failed: ${toolErrorMessage(error)}. State may not be cleared; retry the host reset before running more code.`)
    }
  }

  private requireRunCodeTool(): ToolDefinition {
    this.runCodeTool ??= this.createRunCodeTool()
    return this.runCodeTool
  }

  private createRunCodeTool(): ToolDefinition {
    const ctx = this.ctx
    const calls = this.calls
    const stateOwners = new WeakMap<object, WeakSet<PtcRuntime>>()
    const outputLimit = this.config.maxRunCodeOutputChars
    const runHost = { ...this.dispatchHost, stateOwners, unwrapRuntime, outputLimit }

    const definition = defineTool({
      name: RUN_CODE_NAME,
      description: 'Execute a program against SDK tools declared in `tools:sdk`.',
      parameters: {
        code: { type: 'string', required: true, description: 'The program to execute.' },
        description: { type: 'string', description: RUN_CODE_DESCRIPTION_PARAM_DESCRIPTION },
        ...RUN_CODE_CONTROLS,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            logs: { type: 'array', required: true, items: { type: 'string' } },
            result: { type: 'json' },
            outputTruncated: { type: 'boolean' },
            sandbox: {
              type: 'object',
              additionalProperties: false,
              properties: {
                mode: { type: 'string', required: true, enum: ['read-only', 'workspace-write', 'danger-full-access'] },
                denied: { type: 'boolean', required: true },
                enforcement: { type: 'string', enum: ['full', 'partial'] },
              },
            },
          },
        },
        render: (_args, value) => {
          const parts: string[] = []
          if (value.outputTruncated) {
            parts.push('Program completed. Output was truncated; read current state for missing information without repeating completed actions.')
          }
          if (value.sandbox?.enforcement === 'partial') parts.push('File sandbox enforcement is partial on this host.')
          if (value.sandbox?.denied) {
            parts.push(`The ${value.sandbox.mode} file sandbox denied an operation.${escalationGuidance(ctx.get('ptcRuntime')?.sandboxMode)}`)
          }
          const reserved = parts.reduce((sum, notice) => sum + notice.length + 1, 0)
          const rendered = renderRunCodeText(value.logs, value.result, outputLimit ? Math.max(1, outputLimit - reserved) : 0)
          if (rendered) parts.unshift(rendered)
          return [{ type: 'text', text: parts.length > 0 ? parts.join('\n') : '(run_code completed with no output)' }]
        },
      },
      async execute(rawArgs: RunCodeArgs, exec): Promise<RunCodeOutput> {
        const runtime = requirePtcRuntime(ctx)
        const run = (callSignal: AbortSignal) => executeHybridRunCode(runHost, rawArgs, exec, callSignal)
        return exec.agent === undefined || (runtime.sandboxMode === undefined && !runtime.retainsState)
          ? run(exec.signal)
          : calls.run(
            exec.agent.session.id,
            exec.signal,
            () => {
              if (runtime.sandboxMode === undefined) return undefined
              const resolved = resolveSandboxPolicy(ctx, exec, false)
              return { mode: resolved.mode, workspaceRoot: resolved.workspaceRoot }
            },
            run,
          )
      },
      presentCall: args => ({
        card: 'generic',
        title: args.description?.trim() || 'Run code',
        kind: 'execute',
        rawInput: args.code,
      }),
    })

    const compact = this.config.compactSdk
    Object.defineProperty(definition, 'description', {
      enumerable: true,
      get: () => resolveRunCodeDescription(requirePtcRuntime(ctx), compact)
        + (outputLimit ? ` Output capped at ${outputLimit} chars.` : ''),
    })
    Object.defineProperty(definition, 'parameters', {
      enumerable: true,
      get: () => {
        const runtime = requirePtcRuntime(ctx)
        const isFnBody = runtime.language === 'typescript' && resolveProgramFormat(runtime) === 'function-body'
        const codeDescription = compact
          ? runtime.language === 'python'
            ? 'Python program against `tools`.'
            : isFnBody ? 'Async TS function body (top-level await/return) against `tools`.' : 'TS program against `tools`.'
          : runtime.language === 'python'
            ? 'The Python program to execute against `tools`.'
            : isFnBody
              ? 'The TypeScript program (function body supporting top-level `await` and `return`) to execute against `tools`.'
              : 'The TypeScript program to execute against `tools`.'
        return parameterSchemaSpecToJsonSchema({
          code: { type: 'string', required: true, description: codeDescription },
          description: { type: 'string', description: compact ? '5-10 word UI summary.' : RUN_CODE_DESCRIPTION_PARAM_DESCRIPTION },
          ...(runtime.timeout === undefined ? {} : {
            timeoutMs: {
              ...RUN_CODE_CONTROLS.timeoutMs,
              description: compact
                ? `Budget ms incl. waits (def ${runtime.timeout.defaultMs}, max ${runtime.timeout.maxMs}).`
                : `Positive elapsed-time budget in milliseconds, including nested waits. Default ${runtime.timeout.defaultMs}; capped at ${runtime.timeout.maxMs}.`,
            },
          }),
          ...(runtime.sandboxMode === undefined ? {} : compact
            ? {
                sandbox_permissions: { ...RUN_CODE_CONTROLS.sandbox_permissions, description: 'Wider mode for whole program; needs justification + approval.' },
                justification: { ...RUN_CODE_CONTROLS.justification, description: 'Reason in user language (shown for approval).' },
              }
            : {
                sandbox_permissions: RUN_CODE_CONTROLS.sandbox_permissions,
                justification: RUN_CODE_CONTROLS.justification,
              }),
        })
      },
    })
    return definition as ToolDefinition
  }
}
