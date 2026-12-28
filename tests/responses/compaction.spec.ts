import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime, { createMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createDetachedSessionSync, initDetachedSessionHost, mountSessionServices } from '../fixtures/session-helper.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import CodexCompactionEngine from '../../src/entries/compaction.ts'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { CODEX_SETTINGS_ENTRY } from '../../src/contracts/settings.ts'
import { installSmallWindowCompaction } from '../../src/presets/small-window-compaction.ts'

const PROVIDER = 'relay'
const MODEL = 'gpt-5.4'

class ContextAdapter extends LlmAdapter {
  resolveCalls = 0

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.resolveCalls += 1
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 262_144 },
    })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

beforeAll(async () => { await initDetachedSessionHost() })

function sessionWithDurableContext(
  contextWindow: number,
  body = '',
  headerContextWindow?: number,
  route = { provider: PROVIDER, model: MODEL },
): Session {
  const session = createDetachedSessionSync(SessionId('codex-compaction-context'))
  for (let turn = 1; turn <= 3; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `${body}user ${turn}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/header', {
        header: {
          config: {
            ...route,
            ...headerContextWindow === undefined ? {} : { contextWindow: headerContextWindow },
          },
        },
        reason: 'initial',
      })
      session.append('request/context', { ...route, contextWindow })
    }
    session.append('assistant/message', {
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `${body}assistant ${turn}` }],
        source: { kind: 'model', ...route },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  session.append('turn/start', { turn: 4 })
  return session
}

function pressureMeasurement(session: Session, totalTokens: number): TokenMeasurement {
  return {
    logRevision: session.seq,
    baseline: { kind: 'estimated', tokens: 10_000 },
    surfaceDeltaTokens: totalTokens - 10_000,
    totalTokens,
    surfaceTokens: 240_000,
    nodes: session.surface.nodes.map(seq => ({ seq, tokens: 40_000, heuristicTokens: 40_000 })),
  }
}

// Pressure compaction in DSH 0.4 commits directly. Stub only the model and token
// measurement so the real range selection, summary and checkpoint all run.
function provideSummaryServices(
  ctx: Context,
  session: Session,
  totalTokens: number,
  adapterWindow: number | null = 262_144,
) {
  const stream = vi.fn((_options: Record<string, unknown>) => {
    return (async function* () {
      const summary = '<codex-remote-compaction>opaque</codex-remote-compaction>'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: summary }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: summary } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })
  const resolveModelInfo = async (provider: string, model: string): Promise<LlmResolvedModelInfo> => ({
    provider, id: model, name: model,
    ...(adapterWindow === null ? {} : { context: { contextWindow: adapterWindow } }),
  })
  ctx.provide('llm', { resolveModelInfo, stream } as never)
  ctx.provide('tokenMeter', {
    measure: () => pressureMeasurement(session, session.surface.replaceGeneration > 0 ? 0 : totalTokens),
    estimateMessage: () => 0,
  } as never)
  return stream
}

async function compactionCtx(): Promise<Context> {
  const ctx = new Context()
  await mountSessionServices(ctx)
  return ctx
}

describe('Codex compaction context capacity', () => {
  it('fits the summary minimum to each route while respecting explicit budgets', async () => {
    const ctx = await compactionCtx()
    ctx.provide('llm', {} as never)
    const compact = new CodexCompactionEngine(ctx, {
      auto: false,
      modelPolicies: [
        { provider: PROVIDER, model: 'short', maxTokens: 2_048 },
        { provider: PROVIDER, model: 'small', headroomTokens: 4_096 },
        { provider: PROVIDER, model: 'explicit', minSummaryTokens: 5_000 },
      ],
    })
    expect(compact.config.minSummaryTokens).toBe(6_144)
    expect(compact.config.modelPolicies.map(policy => policy.minSummaryTokens)).toEqual([2_048, 3_072, 5_000])
  })

  it('does not use the adapter default when request/context records a 400K override', async () => {
    const ctx = await compactionCtx()
    const session = sessionWithDurableContext(400_000)
    const measurement = pressureMeasurement(session, 250_000)
    const resolveModelInfo = vi.fn(async (): Promise<LlmResolvedModelInfo> => ({
      provider: PROVIDER,
      id: MODEL,
      name: MODEL,
      context: { contextWindow: 262_144 },
    }))
    ctx.provide('llm', { resolveModelInfo } as never)
    ctx.provide('tokenMeter', { measure: () => measurement } as never)

    const compact = new CodexCompactionEngine(ctx, { auto: false })
    await expect(compact.compactIfNeeded({
      session,
      options: { provider: PROVIDER, model: MODEL },
    } as never, 'pressure', new AbortController().signal)).resolves.toBeNull()

    expect(resolveModelInfo).toHaveBeenCalledOnce()
    expect(session.surface.replaceGeneration).toBe(0)
  })

  it.each([
    { name: 'uses the 400K override when evaluating routed pressure budgets',
      window: 400_000, total: 381_000, thresholdRatio: 0.95, expected: 400_000 },
    { name: 'uses the live Codex setting when DSH reports only the model default',
      window: 262_144, total: 361_000, settings: { contextWindow: 400_000 }, expected: 400_000 },
    { name: 'uses the changed live setting instead of a stale request-header override',
      window: 400_000, header: 400_000, total: 95_000, settings: { contextWindow: 100_000 }, expected: 100_000 },
    { name: 'returns to the model default after the live override is removed',
      window: 400_000, header: 400_000, total: 250_000, settings: { fast: false }, expected: undefined },
    { name: 'uses an explicit override even when the adapter has no context metadata',
      window: 100_000, total: 95_000, adapter: null, settings: { contextWindow: 100_000 }, expected: 100_000 },
    { name: 'compacts a 64K window without a headroom failure',
      window: 64_000, total: 56_000, settings: { contextWindow: 64_000 }, expected: 64_000 },
  ])('$name', async ({ window, header, total, thresholdRatio, settings, expected, adapter }) => {
    const ctx = await compactionCtx()
    const session = sessionWithDurableContext(window, '', header)
    if (settings !== undefined) ctx.provide('codexPreferences', { current: () => settings } as never)
    const stream = provideSummaryServices(ctx, session, total, adapter)
    const compact = new CodexCompactionEngine(ctx, {
      auto: false, ...(thresholdRatio === undefined ? {} : { thresholdRatio }),
    })
    const result = await compact.compactIfNeeded({
      session, options: { provider: PROVIDER, model: MODEL },
    } as never, 'pressure', new AbortController().signal)
    expect(result).not.toBeNull()
    expect(session.surface.replaceGeneration).toBe(1)
    expect(stream).toHaveBeenCalledOnce()
    expect(stream.mock.calls[0]![0].contextWindow).toBe(expected)
  })

  it.each(['pressure', 'region'] as const)('passes the current capacity into auxiliary summaries via %s', async mode => {
    const ctx = await compactionCtx()
    const session = sessionWithDurableContext(mode === 'region' ? 400_000 : 262_144)
    if (mode === 'pressure') ctx.provide('codexPreferences', {
      current: () => ({ contextWindow: 400_000 }),
    } as never)
    const stream = provideSummaryServices(ctx, session, 381_000)

    const compact = new CodexCompactionEngine(ctx, { auto: false })

    const agent = { session, options: { provider: PROVIDER, model: MODEL } }
    const signal = new AbortController().signal
    const operation = mode === 'region'
      ? compact.compactRegion(session.surface.nodes[0]!, session.surface.nodes[3]!, agent, signal)
      : compact.compactIfNeeded(agent, 'pressure', signal)
    await expect(operation).resolves.not.toBeNull()

    expect(stream).toHaveBeenCalledOnce()
    expect(stream.mock.calls[0]![0]).toMatchObject({
      provider: PROVIDER,
      model: MODEL,
      contextWindow: 400_000,
      purpose: 'compaction',
    })
    expect(session.surface.replaceGeneration).toBe(1)
    const checkpoint = session.snapshotEvents().findLast(event => (
      event.type === 'user/message'
      && event.data.source.kind === 'compact-checkpoint'
    ))
    expect(checkpoint).toMatchObject({
      surfaceOp: { op: 'replace' },
      data: { source: { kind: 'compact-checkpoint', compactionId: expect.any(String) } },
    })
    expect(JSON.stringify(checkpoint)).toContain('<codex-remote-compaction>opaque</codex-remote-compaction>')
  })

  it('loads through Cordis Loader and leaves a 250K session below pressure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-compaction-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      '- name: local-llm',
      '- name: local-session-data',
      '- name: local-sessions',
      '- name: local-projections',
      '- name: local-token-meter',
      '- name: local-codex-compaction',
      '  config:',
      '    auto: true',
      '',
    ].join('\n'))

    const ctx = new Context()
    try {
      await ctx.plugin(Loader)
      ctx.loader.builtins.include = Include
      const modules = new Map<string, unknown>([
        ['local-llm', LlmRuntime],
        ['local-session-data', PersistedSessionDataService],
        ['local-sessions', SessionStore],
        ['local-projections', SessionProjectionRegistry],
        ['local-token-meter', TokenMeter],
        ['local-codex-compaction', CodexCompactionEngine],
      ])
      ctx.loader.internal = {
        version: 'v2',
        async import(specifier: string) {
          const module = modules.get(specifier)
          if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
          return module
        },
      } as unknown as NonNullable<typeof ctx.loader.internal>
      ctx.baseUrl = pathToFileURL(root).href + '/'
      await ctx.loader.create({
        name: 'cordis:include',
        config: { path: pathToFileURL(configPath).href },
      })
      await ctx.loader.await()

      const adapter = new ContextAdapter()
      ctx.llm.registerAdapter([PROVIDER], adapter)

      const session = sessionWithDurableContext(400_000, 'x'.repeat(160_000))
      const compact = ctx.get('compaction')
      if (compact === undefined) throw new Error('compaction service did not load')
      const eventCount = session.snapshotEvents().length

      expect(ctx.tokenMeter.measure(session).totalTokens).toBeGreaterThan(210_000)
      expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(320_000)
      await expect(ctx.waterfall('agent/pre-step', {
        agent: {
          session,
          options: { provider: PROVIDER, model: MODEL },
        },
        modelSelection: { provider: PROVIDER, model: MODEL },
        messages: [],
        turn: 4,
        step: 1,
        signal: new AbortController().signal,
      } as never, async () => undefined)).resolves.toBeUndefined()
      expect(adapter.resolveCalls).toBe(1)
      expect(session.snapshotEvents()).toHaveLength(eventCount)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('prices the selected model before a switch and preserves the host step decision', async () => {
    const ctx = await compactionCtx()
    const session = sessionWithDurableContext(400_000, '', 400_000)
    const modelSelection = { provider: 'deepseek', model: 'deepseek-chat' }
    let total = 56_000
    const compactRegion = vi.fn(async () => { total = 10_000 })
    ctx.provide('compaction', { compactRegion } as never)
    ctx.provide('llm', { resolveModelInfo: async () => ({ context: { contextWindow: 64_000 } }) } as never)
    const measure = vi.fn(() => pressureMeasurement(session, total))
    ctx.provide('tokenMeter', { measure } as never)
    installSmallWindowCompaction(ctx, () => CODEX_SETTINGS_ENTRY)
    const admit = vi.fn(async () => ({ kind: 'reject' as const }))
    const decision = await ctx.waterfall('agent/pre-step', {
      agent: { ctx, session }, modelSelection, signal: new AbortController().signal,
    } as never, admit)
    expect(measure).toHaveBeenCalledWith(session, expect.objectContaining({ config: modelSelection }))
    expect(compactRegion).toHaveBeenCalledOnce()
    expect(compactRegion).toHaveBeenCalledBefore(admit)
    expect(admit).toHaveBeenCalledOnce()
    expect(decision).toEqual({ kind: 'reject' })
    expect(session.requestHeader()?.config.model).toBe(MODEL)
  })

  it('bridges pre-step compaction for 64k openai-codex sessions under upstream BasicCompactionEngine', async () => {
    const ctx = await compactionCtx()
    const session = sessionWithDurableContext(64_000)
    session.append('request/header', { header: { config: { provider: 'openai-codex', model: 'gpt-6.1-sol' } }, reason: 'initial' })
    let totalTokens = 200_000
    ctx.provide('llm', { resolveModelInfo: async () => ({ provider: 'openai-codex', id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', context: { contextWindow: 64_000 } }) } as never)
    ctx.provide('tokenMeter', { measure: () => pressureMeasurement(session, totalTokens) } as never)

    const upstream = new BasicCompactionEngine(ctx, { auto: true })
    const compactRegion = vi.spyOn(upstream, 'compactRegion').mockImplementation(async () => { totalTokens = 10_000; return {} as never })
    installSmallWindowCompaction(ctx, () => ({ ...CODEX_SETTINGS_ENTRY }))

    await ctx.waterfall('agent/pre-step', {
      agent: { ctx, session },
      modelSelection: { provider: 'openai-codex', model: 'gpt-6.1-sol' },
      signal: new AbortController().signal,
    } as never, async () => undefined)
    expect(compactRegion).toHaveBeenCalledOnce()
  })

  it('compacts non-GPT sessions using per-route contextWindowOverrides in both CodexCompactionEngine and small-window bridge', async () => {
    const ctx = await compactionCtx()
    const route = { provider: 'deepseek', model: 'deepseek-chat' }
    const session = sessionWithDurableContext(64_000, '', undefined, route)
    const settings = {
      ...CODEX_SETTINGS_ENTRY,
      contextWindow: 400_000,
      contextWindowOverrides: { 'deepseek/deepseek-chat': 64_000 },
    }
    ctx.provide('codexPreferences', { current: () => settings } as never)
    const stream = provideSummaryServices(ctx, session, 56_000, 128_000)
    const compact = new CodexCompactionEngine(ctx, { auto: false })
    await expect(compact.compactIfNeeded(
      { session, options: route } as never,
      'pressure',
      new AbortController().signal,
    )).resolves.not.toBeNull()
    expect(stream).toHaveBeenCalledOnce()
    expect(stream.mock.calls[0]![0]).toMatchObject({ ...route, contextWindow: 64_000 })
    expect(session.surface.replaceGeneration).toBe(1)

    const upstreamCtx = await compactionCtx()
    const upstreamSession = sessionWithDurableContext(64_000, '', undefined, route)
    let upstreamTokens = 56_000
    upstreamCtx.provide('llm', { resolveModelInfo: async () => ({ provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek', context: { contextWindow: 128_000 } }) } as never)
    upstreamCtx.provide('tokenMeter', { measure: () => pressureMeasurement(upstreamSession, upstreamTokens) } as never)

    const upstream = new BasicCompactionEngine(upstreamCtx, { auto: true })
    const upstreamCompactRegion = vi.spyOn(upstream, 'compactRegion').mockImplementation(async () => { upstreamTokens = 10_000; return {} as never })
    installSmallWindowCompaction(upstreamCtx, () => settings)

    await upstreamCtx.waterfall('agent/pre-step', {
      agent: { ctx: upstreamCtx, session: upstreamSession },
      modelSelection: { provider: 'deepseek', model: 'deepseek-chat' },
      signal: new AbortController().signal,
    } as never, async () => undefined)
    expect(upstreamCompactRegion).toHaveBeenCalledOnce()
  })
})
