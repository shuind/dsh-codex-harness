/** Asymmetric hybrid executor plugin entry and `codexHybridDefaults` wiring. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-ptc-runtime'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { AssembledSection } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import {
  CodexHybridExecutor,
  Config,
  DEFAULT_HYBRID_DIRECT_TOOLS,
} from '../hybrid/codex-hybrid-executor.ts'
import { CodeResetFailedError, CodeRunFailedError } from '../hybrid/program-calls.ts'
import type { PtcDispatchEventData, PtcDispatchLog, PtcDispatchStartEventData } from '../hybrid/subcall-scheduler.ts'
import {
  ACTIVATE_TOOLS_NAME,
  readScopeRegisteredTool,
  readScopeRegisteredTools,
  registerHybridDefaultDeferredTools,
  registerHybridDefaultHiddenTools,
  registerScopeToolSource,
  yieldDeferredToolsOverlay,
} from '../policy/deferred-tools.ts'

export {
  CodexHybridExecutor,
  Config,
  DEFAULT_HYBRID_DIRECT_TOOLS,
  CodeResetFailedError,
  CodeRunFailedError,
}
export type { PtcDispatchEventData, PtcDispatchLog, PtcDispatchStartEventData }

export const name = 'codex-hybrid-executor'
export const inject = ['tools', 'systemPrompt', 'ptcRuntime']

// Redirect only the stock native DSH guidance. Other providers, custom text,
// suppressed sections and deferred tools retain their own presentation policy.
function hybridSection(section: AssembledSection, sdk: Set<string>, inspect: boolean): AssembledSection {
  const replace = (text: string) => ({ ...section, text })
  switch (section.name) {
    case 'tool:read':
      if (section.text !== 'Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files. Use offset and limit to read a line range or continue a large file.') break
      return replace(sdk.has('read') ? `Read files via ${inspect ? '`inspect` (files) or ' : ''}SDK \`tools.read\` (offset, limit), not shell commands.` : '')
    case 'tool:grep':
      if (!/^Use the grep tool — not shell grep or rg — to search file contents\.( Use read on a matched file when you need surrounding context\.)?$/.test(section.text)) break
      return replace(sdk.has('grep') ? `Search via ${inspect ? '`inspect` (search) or ' : ''}SDK \`tools.grep\`, not shell grep/rg.` : '')
    case 'tool:glob':
      if (section.text !== 'Use the glob tool — not shell find — to discover files by path pattern.') break
      return replace(sdk.has('glob') ? 'Discover files with SDK `tools.glob`, not shell find.' : '')
    case 'tool:write':
      if (section.text !== 'Read an existing file before overwriting it with write.') break
      return replace(sdk.has('write') ? 'Read existing files before overwriting via SDK `tools.write`.' : '')
    case 'tool:jobs': {
      if (section.text !== 'Track every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job\'s work. Before giving a final answer, collect every still-relevant job with job_output (set wait: true only when you are genuinely blocked on it), and job_kill jobs that stopped mattering.') break
      return replace([
        'Track job IDs. Completion wakes this session; keep working independently. Never busy-poll, sleep or duplicate work.',
        sdk.has('job_output') && 'Before finishing, collect relevant results in `run_code` via `await tools.job_output({job_id})`. Use wait:true only if blocked; timeout leaves the job running.',
        sdk.has('job_kill') && 'Cancel obsolete jobs with SDK `tools.job_kill`.',
      ].filter(Boolean).join(' '))
    }
  }
  return section
}

/** Mount `CodexHybridExecutor` and publish default hidden/deferred tools for the owning scope. */
export function apply(ctx: Context, config: Partial<Config> = {}): void {
  const resolved = Config(config)
  const executor = new CodexHybridExecutor(ctx, resolved)
  if (resolved.enableInspect) ctx.tools.register(executor.inspectTool())
  executor.mountRoot()
  ctx.effect(() => registerScopeToolSource(ctx, {
    get: (toolName, scope) => executor.registeredTool(toolName, scope),
    getAll: scope => executor.registeredTools(scope),
  }), 'codex-hybrid: raw tool source')
  const hiddenSet = new Set(resolved.hiddenTools.map(item => item.trim()).filter(Boolean))
  if (resolved.compactSdk) {
    ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembled = await next()
      const active = (toolName: string) => !hiddenSet.has(toolName) && executor.registeredTool(toolName, context.scope) !== undefined
      const sdk = new Set(['read', 'write', 'glob', 'grep', 'job_output', 'job_kill']
        .filter(toolName => !executor.isDirectTool(toolName) && active(toolName)))
      const inspect = resolved.enableInspect && active('inspect')
      const sections = assembled.sections.map(section => {
        if (!section.name.startsWith('tool:') || executor.isDirectTool(section.name.slice(5))) return section
        return hybridSection(section, sdk, inspect)
      })
      return { ...assembled, sections }
    })
  }
  const deferredSet = new Set(resolved.deferredTools.map(item => item.trim()).filter(Boolean))
  if (hiddenSet.size > 0) {
    ctx.effect(() => registerHybridDefaultHiddenTools(ctx, hiddenSet), 'codex-hybrid: default hidden tools')
  }
  if (deferredSet.size > 0) {
    ctx.effect(() => registerHybridDefaultDeferredTools(ctx, deferredSet), 'codex-hybrid: default deferred tools')
  }
  if ((deferredSet.size > 0 || hiddenSet.size > 0) && typeof (ctx as Partial<Context>).on === 'function') {
    const parentScope = scopeOf(ctx)
    ctx.on('agent/created', ({ agent }) => {
      if (agent.ctx.get('codexToolPolicy') !== undefined) return
      if (parentScope !== undefined && scopeParentOf(agent) !== parentScope) return
      const agentTools = agent.ctx.get('tools')
      const agentPrompt = agent.ctx.get('systemPrompt')
      if (agentTools === undefined || agentPrompt === undefined) return
      if (readScopeRegisteredTool(agentTools, ACTIVATE_TOOLS_NAME, agent) !== undefined) return
      const upstream = scopeParentOf(agent)
      const hiddenUpstream = [...hiddenSet].filter(tool => {
        const visible = readScopeRegisteredTool(agentTools, tool, agent)
        return visible !== undefined && readScopeRegisteredTool(agentTools, tool, upstream) === visible
      })
      const deferredDefs = readScopeRegisteredTools(agentTools, upstream).filter(def =>
        def.name !== ACTIVATE_TOOLS_NAME
        && !hiddenSet.has(def.name)
        && deferredSet.has(def.name)
        && readScopeRegisteredTool(agentTools, def.name, agent) === def
        && readScopeRegisteredTool(agentTools, def.name, upstream) === def)
      if (hiddenUpstream.length === 0 && deferredDefs.length === 0) return
      agent.ctx.effect(function* () {
        if (hiddenUpstream.length > 0) yield agentTools.restrict({ deny: hiddenUpstream })
        if (deferredDefs.length > 0) yield* yieldDeferredToolsOverlay(agentTools, agentPrompt, deferredDefs, agent)
      }, 'codex-hybrid: standalone baseline tools')
    })
  }
}

export default { name, inject, Config, apply }
