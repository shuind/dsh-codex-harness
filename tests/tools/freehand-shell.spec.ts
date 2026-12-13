import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import PwshLocalExecutor from '@deepseek-ai/dsh-pwsh-local'
import { mountSessionServices } from '../fixtures/session-helper.ts'
import {
  WIN_PWSH_UTF8_PREAMBLE,
  detectWindowsPowerShellFlavor,
  registerFreehandShellTool,
  renderFreehandShellResult,
  windowsUtf8Env,
  wrapWindowsPwshCommand,
} from '../../src/tools/freehand-shell.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

const expectedTool = process.platform === 'win32' ? 'pwsh' : 'bash'

describe('minimal Freehand shell wrapper', () => {
  it('registers a compact schema and executes commands with sandbox policy and escalation', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountSessionServices(ctx)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(Tools)
    await ctx.plugin(NativeRegistry)

    const executedSpecs: any[] = []
    const shell = {
      sandboxMode: 'workspace-write' as const,
      resolve: (req: any) => ({ ...req, workdir: req.workdir ?? '/workspace', timeoutMs: req.timeoutMs ?? 30_000 }),
      execute: vi.fn(async (spec: any) => {
        executedSpecs.push(spec)
        return {
          result: async () => ({
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            stdout: { text: 'hello\n', truncated: false },
            stderr: { text: '', truncated: false },
            sandbox: { mode: spec.sandboxPolicy.mode, denied: false },
          }),
        }
      }),
    }
    ctx.provide('shell', shell as never)
    ctx.provide('sandboxPolicy', {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/workspace' }),
    } as never)
    const approvalRequest = vi.fn(async () => 'allowed-once')
    ctx.provide('approval', { request: approvalRequest } as never)
    ctx.provide('workingDirectory', { ensure: async () => '/workspace', get: () => '/workspace' } as never)
    ctx.provide('shellEnv', { collect: () => ({ DSH_TEST: '1' }) } as never)

    registerFreehandShellTool(ctx)
    const assembled = await ctx.systemPrompt.assemble()
    expect(assembled.tools.map(t => t.name)).toEqual([expectedTool])
    const schemaJson = JSON.stringify(assembled.tools[0])
    expect(schemaJson.length).toBeLessThan(700)
    expect(Object.keys((assembled.tools[0]!.parameters as any).properties).sort()).toEqual([
      'command', 'justification', 'sandbox_permissions', 'timeoutMs', 'workdir',
    ])

    const def = ctx.tools.get(expectedTool)!
    const controller = new AbortController()
    const fakeAgent = { id: 'a1', session: { header: { cwd: '/workspace' } } } as any
    const normal = await def.execute(
      { command: 'echo hello', workdir: 'sub' },
      { agent: fakeAgent, callId: 'c1', signal: controller.signal } as any,
    )
    expect(normal).toMatchObject({ kind: 'foreground', exitCode: 0, stdout: { text: 'hello\n' } })
    expect(executedSpecs[0].sandboxPolicy.mode).toBe('workspace-write')
    expect(executedSpecs[0].dshEnv).toEqual({ DSH_TEST: '1' })

    await def.execute(
      { command: 'echo hi', sandbox_permissions: 'danger-full-access', justification: 'Need host access.' },
      { agent: fakeAgent, callId: 'c2', signal: controller.signal } as any,
    )
    expect(approvalRequest).toHaveBeenCalledOnce()
    expect(executedSpecs[1].sandboxPolicy.mode).toBe('danger-full-access')
  })

  it('omits escalation fields without a confining sandbox and fails closed if sandboxPolicy is missing', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountSessionServices(ctx)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(Tools)
    await ctx.plugin(NativeRegistry)
    ctx.provide('shell', { resolve: (r: any) => r, execute: vi.fn() } as never)
    registerFreehandShellTool(ctx)
    const assembled = await ctx.systemPrompt.assemble()
    expect(Object.keys((assembled.tools[0]!.parameters as any).properties).sort()).toEqual(['command', 'timeoutMs', 'workdir'])
    expect(JSON.stringify(assembled.tools[0]).length).toBeLessThan(450)

    const ctx2 = new Context()
    contexts.push(ctx2)
    await mountSessionServices(ctx2)
    await ctx2.plugin(SystemPrompt, {})
    await ctx2.plugin(Tools)
    ctx2.provide('shell', { sandboxMode: 'workspace-write', resolve: (r: any) => r, execute: vi.fn() } as never)
    expect(() => registerFreehandShellTool(ctx2)).toThrow(/ctx\.sandboxPolicy is missing/)
  })

  it('renders stdout, stderr, sandbox denial hints, and exit markers cleanly', () => {
    const rendered = renderFreehandShellResult({
      kind: 'foreground',
      cwd: '/workspace',
      exitCode: 1,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 30_000,
      stdout: { text: '', truncated: false },
      stderr: { text: 'Access denied\n', truncated: false },
      sandbox: { mode: 'workspace-write', denied: true },
    }, ['workspace-write', 'danger-full-access'])
    expect(rendered).toContain('[stderr]\nAccess denied')
    expect(rendered).toContain('sandbox')
    expect(rendered).toContain('[exit code: 1]')
  })

  it('provides Windows UTF-8 env, idempotent PowerShell preamble, and flavor detection', () => {
    const env = windowsUtf8Env({})
    expect(env).toEqual({
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      LESSCHARSET: 'utf-8',
      LANG: 'C.UTF-8',
    })
    const preserved = windowsUtf8Env({ PYTHONUTF8: '0', LANG: 'zh_CN.UTF-8' })
    expect(preserved.PYTHONUTF8).toBe('0')
    expect(preserved.LANG).toBeUndefined()

    const wrapped = wrapWindowsPwshCommand('Get-Content README.md')
    expect(wrapped.startsWith(WIN_PWSH_UTF8_PREAMBLE)).toBe(true)
    expect(wrapped.endsWith('Get-Content README.md')).toBe(true)
    expect(wrapped.includes('\n')).toBe(false)
    expect(wrapWindowsPwshCommand(wrapped)).toBe(wrapped)

    expect(detectWindowsPowerShellFlavor({ pwshPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' })).toBe('pwsh7')
    expect(detectWindowsPowerShellFlavor({ pwshPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' })).toBe('powershell5')
  })

  it.runIf(process.platform === 'win32')('round-trips Chinese UTF-8 cleanly through real Windows pwsh-local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-freehand-utf8-'))
    const samplePath = join(dir, '中文样本.txt')
    writeFileSync(samplePath, '你好 Freehand UTF-8 🚀\n第二行测试\n', 'utf8')
    const ctx = new Context()
    contexts.push(ctx)
    try {
      await mountSessionServices(ctx)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(Tools)
      await ctx.plugin(NativeRegistry)
      await ctx.plugin(LocalSubprocessRuntime)
      await ctx.plugin(PwshLocalExecutor, { cwd: dir })
      registerFreehandShellTool(ctx)

      const def = ctx.tools.get('pwsh')!
      const controller = new AbortController()
      const res = await def.execute(
        { command: `Get-Content '${samplePath}'; Write-Output '---'; (Select-String -Path '${samplePath}' -Pattern 'Freehand').Line` },
        { callId: 'utf8-1', signal: controller.signal } as any,
      ) as any
      expect(res.exitCode).toBe(0)
      expect(res.stdout.text).toContain('你好 Freehand UTF-8 🚀')
      expect(res.stdout.text).toContain('第二行测试')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 25_000)
})
