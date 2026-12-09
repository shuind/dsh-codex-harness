/** Minimal single-shell tool (`bash` / `pwsh`) for the Freehand preset over DSH capability seams. */

import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  ESCALATION_TARGETS,
  SandboxEscalationError,
  approveEscalation,
  escalationHintMarker,
  sandboxDenialMarker,
  validateEscalationArgs,
} from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { parseExitStatus } from '@deepseek-ai/dsh-shell'
import type { CollectedOutput, ShellExecRequest, ShellRunResult, ShellSandboxInfo } from '@deepseek-ai/dsh-shell'
import type {} from '@deepseek-ai/dsh-shell-env'
import { TOOL_ABORTED, ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type { TerminalCallView, ToolExecution, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'

export interface FreehandShellArgs {
  command: string
  timeoutMs?: number
  workdir?: string
  sandbox_permissions?: string
  justification?: string
}

export interface FreehandShellResult {
  kind: 'foreground'
  cwd: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  timeoutMs: number
  stdout: CollectedOutput
  stderr: CollectedOutput
  sandbox?: ShellSandboxInfo
}

function streamText(output: CollectedOutput): string {
  if (!output.truncated) return output.text
  return `${output.text}\n[output truncated; full output: ${output.spillPath ?? '(unavailable)'}]`
}

export function renderFreehandShellResult(
  result: FreehandShellResult,
  escalationModes: readonly SandboxMode[] = [],
): string {
  const out = streamText(result.stdout)
  const err = streamText(result.stderr)

  let body = out
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers: string[] = []
  if (result.sandbox?.runnerFailed) {
    markers.push(`[sandbox: the sandbox runner itself failed under ${result.sandbox.mode} mode — the command did not run]`)
  } else if (result.sandbox?.denied) {
    markers.push(sandboxDenialMarker(result.sandbox.mode))
    if (escalationModes.length > 0) markers.push(escalationHintMarker('command'))
  }
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.signal !== null) {
    markers.push(`[killed by signal: ${result.signal}]`)
  } else if (result.exitCode !== 0) {
    markers.push(`[exit code: ${result.exitCode}]`)
  }
  if (markers.length === 0) return body
  if (!body.endsWith('\n')) body += '\n'
  return body + markers.join('\n')
}

function canonicalShellResult(result: ShellRunResult, cwd: string): FreehandShellResult {
  const detach = (stream: ShellRunResult['stdout']): CollectedOutput => ({
    text: stream.text,
    truncated: stream.truncated,
    ...(stream.spillPath !== undefined ? { spillPath: stream.spillPath } : {}),
  })
  return {
    kind: 'foreground',
    cwd,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    timeoutMs: result.timeoutMs,
    stdout: detach(result.stdout),
    stderr: detach(result.stderr),
    ...(result.sandbox !== undefined ? {
      sandbox: {
        mode: result.sandbox.mode,
        denied: result.sandbox.denied,
        ...(result.sandbox.enforcement !== undefined ? { enforcement: result.sandbox.enforcement } : {}),
        ...(result.sandbox.runnerFailed !== undefined ? { runnerFailed: result.sandbox.runnerFailed } : {}),
      },
    } : {}),
  }
}

function resolveWorkdir(modelWorkdir: string | undefined, sessionCwd: string | undefined): string | undefined {
  if (modelWorkdir === undefined) return sessionCwd
  if (sessionCwd !== undefined && !isAbsolute(modelWorkdir)) {
    return resolvePath(sessionCwd, modelWorkdir)
  }
  return modelWorkdir
}

function validateArgs(args: FreehandShellArgs): void {
  if (typeof args.command !== 'string' || args.command.trim().length === 0) {
    throw new ToolArgsError(['invalid command: expected a non-empty string'])
  }
  if (args.timeoutMs !== undefined && (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new ToolArgsError([`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`])
  }
  if (args.workdir !== undefined && typeof args.workdir !== 'string') {
    throw new ToolArgsError(['invalid workdir: expected a string'])
  }
  validateEscalationArgs(args.sandbox_permissions, args.justification)
}

function toolAborted(): HarnessError {
  const error = new HarnessError('tool call aborted', TOOL_ABORTED)
  error.name = 'AbortError'
  return error
}

/** Register the minimal platform shell (`pwsh` on Windows, `bash` on POSIX) on the current scope. */
export function registerFreehandShellTool(ctx: Context): () => void {
  const shell = ctx.get('shell')
  const tools = ctx.get('tools')
  if (shell === undefined || tools === undefined) return () => {}

  const isWin = process.platform === 'win32'
  const toolName = isWin ? 'pwsh' : 'bash'
  const defaultMode = shell.sandboxMode
  const escalationModes: readonly SandboxMode[] = defaultMode === undefined ? [] : ESCALATION_TARGETS
  const sandboxPolicy = defaultMode === undefined ? undefined : ctx.get('sandboxPolicy')
  if (defaultMode !== undefined && sandboxPolicy === undefined) {
    throw new Error(`${toolName}: the mounted shell executor confines but ctx.sandboxPolicy is missing`)
  }

  const definition = defineTool({
    name: toolName,
    description: isWin
      ? 'Run a PowerShell command and return stdout, stderr, and exit status.'
      : 'Run a bash command and return stdout, stderr, and exit status.',
    parameters: {
      command: {
        type: 'string',
        required: true,
        description: isWin ? 'PowerShell command to execute.' : 'Bash command to execute.',
      },
      timeoutMs: {
        type: 'number',
        description: 'Timeout in milliseconds.',
      },
      workdir: {
        type: 'string',
        description: 'Working directory.',
      },
      ...(escalationModes.length > 0 ? {
        sandbox_permissions: {
          type: 'string' as const,
          enum: [...escalationModes],
          description: 'Wider sandbox mode for retry after denial; asks approval.',
        },
        justification: {
          type: 'string' as const,
          description: 'Reason for sandbox_permissions.',
        },
      } : {}),
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'foreground' },
          cwd: { type: 'string', required: true },
          exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
          signal: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          timedOut: { type: 'boolean', required: true },
          aborted: { type: 'boolean', required: true },
          timeoutMs: { type: 'number', required: true },
          stdout: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              text: { type: 'string', required: true },
              truncated: { type: 'boolean', required: true },
              spillPath: { type: 'string' },
            },
          },
          stderr: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              text: { type: 'string', required: true },
              truncated: { type: 'boolean', required: true },
              spillPath: { type: 'string' },
            },
          },
          sandbox: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mode: { type: 'string', required: true },
              denied: { type: 'boolean', required: true },
              enforcement: { type: 'string' },
              runnerFailed: { type: 'boolean' },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: renderFreehandShellResult(value as FreehandShellResult, escalationModes),
      }],
      presentationMeta: (_args, value) => ({ cwd: (value as FreehandShellResult).cwd }),
    },
    async execute(args: FreehandShellArgs, exec: ToolExecution): Promise<FreehandShellResult> {
      validateArgs(args)
      const standingPolicy = sandboxPolicy?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
      let policy: SandboxExecutionPolicy | undefined = standingPolicy
      if (args.sandbox_permissions !== undefined) {
        if (escalationModes.length === 0) {
          throw new SandboxEscalationError(
            'sandbox_permissions is not available in this composition (no sandboxing executor to escalate)',
            'SANDBOX_ESCALATION_UNAVAILABLE',
          )
        }
        const approvedMode = await approveEscalation({
          requestedMode: args.sandbox_permissions,
          justification: args.justification!,
          effectiveMode: standingPolicy!.mode,
          subject: 'command',
        }, {
          approver: ctx.get('approval'),
          agent: exec.agent,
          callId: exec.callId,
          toolName,
          signal: exec.signal,
        })
        exec.signal.throwIfAborted()
        policy = { ...standingPolicy!, mode: approvedMode }
      }

      const workingDirectory = (ctx.get as (name: string) => unknown)('workingDirectory') as
        | { ensure?: (agent: NonNullable<ToolExecution['agent']>, signal?: AbortSignal) => Promise<string>; get?: (session: NonNullable<ToolExecution['agent']>['session']) => string }
        | undefined
      const sessionCwd = exec.agent === undefined
        ? undefined
        : typeof workingDirectory?.ensure === 'function'
          ? await workingDirectory.ensure(exec.agent, exec.signal)
          : workingDirectory?.get?.(exec.agent.session) ?? exec.agent.session.header.cwd
      const workdir = resolveWorkdir(args.workdir, sessionCwd)
      const shellEnv = ctx.get('shellEnv') as { collect?: (exec: ToolExecution) => ShellExecRequest['dshEnv'] } | undefined
      const dshEnv = typeof shellEnv?.collect === 'function' ? shellEnv.collect(exec) : undefined

      const request: ShellExecRequest = {
        command: args.command,
        ...(workdir !== undefined ? { workdir } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(dshEnv !== undefined ? { dshEnv } : {}),
        ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
        signal: exec.signal,
      }
      const spec = shell.resolve(request)
      const result = await (await shell.execute(spec)).result()
      if (result.aborted) throw toolAborted()
      return canonicalShellResult(result, spec.workdir)
    },
    presentCall: (args: FreehandShellArgs): TerminalCallView => ({
      card: 'terminal',
      title: args.command,
      ...(args.workdir !== undefined ? { cwd: args.workdir } : {}),
    }),
    presentResult: (_args: unknown, result: ToolResult): ToolResultView | undefined => {
      const block = result.content.length === 1 ? result.content[0] : undefined
      if (block === undefined || block.type !== 'text') return undefined
      const raw = block.text
      if (result.isError) {
        return { card: 'generic', content: [{ type: 'text', text: `\`\`\`console\n${raw.replace(/\n+$/, '')}\n\`\`\`` }] }
      }
      const { body, ...exit } = parseExitStatus(raw)
      return { card: 'terminal', output: body, ...exit }
    },
  })

  return tools.register(definition)
}
