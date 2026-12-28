/** Pre-step compaction for small model windows under a host-provided compaction engine. */

import type { Context } from '@deepseek-ai/cordis'
import { toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import type { CodexSettings } from '../contracts/settings.ts'
import { resolveConfiguredContextWindow } from '../contracts/ui-contracts.ts'

const SMALL_WINDOW_LIMIT = 80_000
const DEFAULT_SMALL_THRESHOLD_RATIO = 0.8
const DEFAULT_SMALL_RETAIN_RATIO = 0.16

interface CompactRange {
  readonly start: SessionSeq
  readonly end: SessionSeq
}

interface ScopedCompactionService {
  readonly codexSmallWindowReady?: boolean
  compactRegion?: (start: SessionSeq, end: SessionSeq, agent: unknown, signal: AbortSignal) => Promise<unknown>
}

interface AgentPresetsLookup {
  serviceFor?: (agent: unknown, name: string) => unknown
}

interface AgentLike {
  readonly ctx?: Context
  readonly session: Session
}

/** Select the oldest tool-balanced span outside `retainTokens`, preserving a leading system node. */
export function selectSmallWindowRange(
  session: Session,
  measurement: TokenMeasurement,
  retainTokens: number,
): CompactRange | null {
  const pricedNodes = measurement.nodes
  if (pricedNodes.length === 0) return null
  const surfaceNodes = session.surface.nodes
  if (surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)) return null
  const firstIdx = session.eventAt(surfaceNodes[0]!)?.type === 'system/message' ? 1 : 0
  let accumulated = 0
  let keepFromIdx = pricedNodes.length
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    accumulated += pricedNodes[index]!.tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  while (keepFromIdx > firstIdx && !toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx]!)) {
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null
  return { start: surfaceNodes[firstIdx]!, end: surfaceNodes[keepFromIdx - 1]! }
}

async function compactSmallWindowIfNeeded(
  ctx: Context,
  agent: AgentLike,
  header: { readonly config?: { readonly provider?: unknown; readonly model?: unknown; readonly contextWindow?: unknown } },
  signal: AbortSignal,
  currentSettings: () => CodexSettings,
): Promise<void> {
  const provider = header.config?.provider
  const model = header.config?.model
  if (typeof provider !== 'string' || typeof model !== 'string' || model.length === 0) return

  const agentCtx = agent.ctx ?? ctx
  const agentPresets = (ctx as unknown as {
    get?: (name: string) => AgentPresetsLookup | undefined
  }).get?.('agentPresets')
  const compaction = (agentPresets?.serviceFor?.(agent, 'compaction') ?? agentCtx.get('compaction')) as ScopedCompactionService | undefined
  if (compaction?.compactRegion === undefined || compaction.codexSmallWindowReady === true) return
  const tokenMeter = agentCtx.get('tokenMeter') as {
    measure?: (session: Session, header?: unknown) => TokenMeasurement
  } | undefined
  if (tokenMeter?.measure === undefined) return

  const llm = agentCtx.get('llm') as {
    resolveModelInfo?: (p: string, m: string, s?: AbortSignal) => Promise<{ context?: { contextWindow?: number } } | undefined>
  } | undefined
  const info = await llm?.resolveModelInfo?.(provider, model, signal)
  const headerWindow = typeof header.config?.contextWindow === 'number' ? header.config.contextWindow : undefined
  const configuredWindow = resolveConfiguredContextWindow(currentSettings(), provider, model)
  const effectiveWindow = provider === 'openai-codex'
    ? info?.context?.contextWindow
    : (configuredWindow ?? headerWindow ?? info?.context?.contextWindow)
  if (typeof effectiveWindow !== 'number'
    || !Number.isSafeInteger(effectiveWindow)
    || effectiveWindow <= 0
    || effectiveWindow >= SMALL_WINDOW_LIMIT) return

  const thresholdTokens = Math.max(1_024, Math.floor(effectiveWindow * DEFAULT_SMALL_THRESHOLD_RATIO))
  const retainTokens = Math.floor(effectiveWindow * DEFAULT_SMALL_RETAIN_RATIO)
  let measurement = tokenMeter.measure(agent.session, header)
  if (measurement.totalTokens < thresholdTokens) return

  const pruner = (agentPresets?.serviceFor?.(agent, 'toolResultPruner') ?? agentCtx.get('toolResultPruner')) as { pruneSession?: (session: Session) => void } | undefined
  if (pruner?.pruneSession !== undefined) {
    pruner.pruneSession(agent.session)
    measurement = tokenMeter.measure(agent.session, header)
    if (measurement.totalTokens < thresholdTokens) return
  }

  for (let attempt = 0; attempt <= 1; attempt += 1) {
    const range = selectSmallWindowRange(agent.session, measurement, retainTokens)
    if (range === null) return
    await compaction.compactRegion(range.start, range.end, agent, signal)
    measurement = tokenMeter.measure(agent.session, header)
    if (measurement.totalTokens < thresholdTokens) return
  }
}

/** DSH 0.4 checks model switches at pre-step, before agent/request runs. */
export function installSmallWindowCompaction(
  ctx: Context,
  currentSettings: () => CodexSettings,
): void {
  ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
    if (signal.aborted) return next()
    const previous = agent.session.requestHeader()
    if (previous === undefined) return next()
    // A new route must not inherit the previous model's context window.
    const switched = modelSelection !== undefined && (previous.config.provider !== modelSelection.provider
      || previous.config.model !== modelSelection.model)
    const header = switched ? { ...previous, config: modelSelection } : previous
    try {
      await compactSmallWindowIfNeeded(ctx, agent, header, signal, currentSettings)
    } catch (error) {
      ctx.logger.warn(error)
    }
    // The host still owns step admission and reports any failed model switch.
    return next()
  }, { prepend: true })
}
