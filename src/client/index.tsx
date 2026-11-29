/** Browser controls, /compact decorator, and live activity line for Codex Harness. */

import { useEffect, useState, useSyncExternalStore } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { OPENAI_CODEX_PROVIDER } from '../contracts/ui-contracts.ts'
import type {
  CodexActivity, CodexConnectScope, CodexConnectSnapshot, LlmProvidersScope, ModelDirectorySnapshot, ModelDirectoryStore,
} from '../contracts/ui-contracts.ts'
import { HarnessUpdateStore, harnessUpdateNoticeKey } from '../contracts/update.ts'
import type { HarnessUpdateSnapshot } from '../contracts/update.ts'
import { modelActivity, sameModelActivity } from './activity.ts'
import presetEditorRemote from '../contracts/preset-editor-schema.ts'
import { toolPolicyEn, toolPolicyZh } from './tool-policy.tsx'
import { ContextWindowControl, isGptModelName, isProModeEligible, pillStyle, ProModeControl, useModelDirectory } from './preset-manager.tsx'
import type { PresetClientRemote, PresetManagerActions } from './preset-manager.tsx'
export { ContextWindowControl, isProModeEligible, ProModeControl }
export type { CodexConnectScope, CodexConnectSnapshot, HarnessUpdateSnapshot, ModelDirectorySnapshot, ModelDirectoryStore }

interface CompactCommandOption {
  id: string
  label: string
  detail?: string
}

interface CompactCommandSession {
  command(line: string): Promise<{
    ok: true
    value: { matched: boolean }
  } | {
    ok: false
    error: { code: string; message: string }
  }>
}

interface CompactCommandUi {
  decorate(decoration: {
    name: string
    available(session: { sessionId: string }): boolean
    ui: {
      kind: 'popupSelect'
      options(session: { sessionId: string }, signal: AbortSignal): Promise<readonly CompactCommandOption[]>
      onSelect(option: CompactCommandOption, session: { sessionId: string }): void | Promise<void>
    }
  }): () => void
}

interface CompactCommandSessions {
  binding(sessionId: string): { session: CompactCommandSession } | undefined
  scope?(sessionId: string): {
    get?(name: string): {
      input?: {
        for?(actx: unknown): { notify?(level: 'error' | 'info' | 'warning', text: string): void }
      }
    } | undefined
  } | undefined
}

function notifyCompactError(sessions: CompactCommandSessions, sessionId: string, text: string): void {
  const actx = sessions.scope?.(sessionId)
  actx?.get?.('conversation')?.input?.for?.(actx)?.notify?.('error', text)
}

const NS = 'codex' as const
const FAST_FALLBACK_SLOT = 'conversation.input.right' as const

export interface CodexSettings {
  fast: boolean
  fastModeControlEnabled: boolean
  proModeControlEnabled: boolean
  contextWindowControlEnabled: boolean
  contextWindow?: number
  persona?: string
  harnessSourcePrompt?: string
  webSurfacePrompt?: string
  systemPrompt?: string
  promptEnabled: boolean
  terminalToolsEnabled: boolean
  patchToolEnabled: boolean
  planToolEnabled: boolean
  hostedWebSearchEnabled: boolean
  remoteCompactionEnabled: boolean
  activityIndicatorEnabled: boolean
  codexSubagentEnabled?: boolean
  codexSubagentModel?: string
  codexSubagentEffort?: string
  codexSubagentPreset?: string
}

/** Observable ConfigForms settings snapshot shared with the desktop adapter. */
export interface CodexSettingsSnapshot {
  readonly status: string
  readonly value?: CodexSettings | undefined
  readonly base?: Partial<CodexSettings> | undefined
  readonly user?: Partial<CodexSettings> | undefined
  readonly revision?: number | string | undefined
  readonly writable: boolean
}

export interface CodexScope extends HostObservable<CodexSettingsSnapshot> {
  set(field: string, value: unknown): Promise<void>
  unset(field: string): Promise<void>
}

const en = {
  ...toolPolicyEn,
  fast: 'Fast mode',
  fastModeControl: 'Show fast mode control',
  proModeControl: 'Show API Pro mode control',
  contextWindowControl: 'Show context window control',
  fastOn: 'Fast mode on (priority tier)',
  fastOff: 'Fast mode off',
  fastStateOn: 'On',
  fastStateOff: 'Off',
  pro: 'Pro',
  proOn: 'Pro mode on',
  proOff: 'Pro mode off',
  contextSize: 'Context size',
  contextShortDefault: 'Ctx',
  contextDefaultOption: 'Default',
  contextCustomPlaceholder: '≥16k (e.g. 64)',
  contextApply: 'Set',
  compactRemote: 'Remote compaction',
  compactRemoteHint: 'Use provider remote compaction first.',
  compactLocal: 'Model summary',
  compactLocalHint: 'Compact context with a model summary.',
  capabilityActivity: 'Activity indicator',
  promptDiscard: 'Discard',
  promptSaving: 'Saving...',
  promptReadOnly: 'Settings are read-only.',
  activityCompacting: 'Compacting context...',
  activityRequestingModel: 'Requesting model...',
  activityModelReply: 'Model replying...',
} as const

const zh: Record<keyof typeof en, string> = {
  ...toolPolicyZh,
  fastModeControl: '显示快速模式开关',
  proModeControl: '显示 API Pro 模式开关',
  contextWindowControl: '显示上下文大小快捷按钮',
  fast: '快速模式',
  fastOn: '快速模式已开启（优先通道）',
  fastOff: '快速模式已关闭',
  fastStateOn: '开',
  fastStateOff: '关',
  pro: 'Pro',
  proOn: 'Pro 模式已开启',
  proOff: 'Pro 模式已关闭',
  contextSize: '上下文大小',
  contextShortDefault: '上下文',
  contextDefaultOption: '默认',
  contextCustomPlaceholder: '≥16k (如 64)',
  contextApply: '确定',
  compactRemote: '远程压缩',
  compactRemoteHint: '优先使用服务端远程压缩。',
  compactLocal: '模型摘要',
  compactLocalHint: '使用模型摘要压缩上下文。',
  capabilityActivity: '活动状态',
  promptDiscard: '放弃',
  promptSaving: '保存中...',
  promptReadOnly: '当前设置为只读。',
  activityCompacting: '正在压缩上下文...',
  activityRequestingModel: '请求中...',
  activityModelReply: '回复中...',
}

type CodexKey = keyof typeof en

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    codex: CodexKey
  }
}

interface ModelDirectoriesService {
  directoryFor(sessionId: unknown): { readonly store?: ModelDirectoryStore } | undefined
}

/** Show the fallback Fast toggle only when the session uses a non-Codex-Connect GPT model. */
export function isFallbackFastEligible(snapshot: ModelDirectorySnapshot | undefined, hasDirectory: boolean): boolean {
  if (!hasDirectory) return true
  if (snapshot?.status !== 'ready' || snapshot.current === undefined) return false
  return snapshot.current.provider !== OPENAI_CODEX_PROVIDER && isGptModelName(snapshot.current.model)
}

export interface InputSettingsControlInjected {
  hooks: { settings: HostObservable<ReturnType<CodexScope['getSnapshot']>> }
  setSetting: (field: string, value: unknown) => Promise<void>
  unsetSetting: (field: string) => Promise<void>
  presetManager: PresetManagerActions
  injectedSessionId?: string | undefined
  modelDirectory?: ModelDirectoryStore | undefined
  getCodexConnectScope?: (() => CodexConnectScope | undefined) | undefined
  getLlmProvidersScope?: (() => LlmProvidersScope | undefined) | undefined
}

type InputRightProps = Pick<PropsRuntime<'conversation.input.right'>, 'sessionId' | 'useSessions'>
  & InjectFace<InputSettingsControlInjected>
  & PropsLocale<'codex'>

export function FastModeFallback(props: InputRightProps) {
  const { useSettings, setSetting, modelDirectory, t } = props
  const dirSnapshot = useModelDirectory(modelDirectory)
  const snapshot = useSettings(state => state as { value?: CodexSettings; writable: boolean })
  const visible = snapshot.value?.fastModeControlEnabled ?? true
  const fast = snapshot.value?.fast ?? false
  if (!visible || !isFallbackFastEligible(dirSnapshot, modelDirectory !== undefined)) return null
  return (
    <button
      type="button" role="switch" disabled={snapshot.writable === false} aria-checked={fast}
      aria-label={fast ? t('fastOn') : t('fastOff')} title={fast ? t('fastOn') : t('fastOff')}
      onClick={() => { void setSetting('fast', !fast) }}
      style={pillStyle(fast, snapshot.writable !== false)}
    >
      <span>{t('fast')}</span>
      <span style={{ color: 'var(--dsw-alias-label-secondary)', fontSize: 12 }}>{fast ? t('fastStateOn') : t('fastStateOff')}</span>
    </button>
  )
}

export function ComposerControls(props: InputRightProps) {
  return <><ContextWindowControl {...props} /><ProModeControl {...props} /><FastModeFallback {...props} /></>
}

type ActivityProps = PropsRuntime<'conversation.input.dock'>
  & InjectFace<InputSettingsControlInjected>
  & PropsLocale<'codex'>

type CodexActivityReader = (key: 'codexActivity') => CodexActivity | null | undefined
type ActivityFallback = ReturnType<typeof modelActivity>

function elapsedSeconds(startedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - startedAt) / 1_000))
}

/** Prefer the session snapshot when a projection has not emitted an open phase yet. */
export function resolveActivity(
  projectedActivity: CodexActivity | null | undefined,
  fallbackActivity: ActivityFallback,
): CodexActivity | null {
  if (projectedActivity === null) return fallbackActivity ?? null
  return projectedActivity ?? fallbackActivity ?? null
}

export function ActivityLine({
  sessionId: _sessionId, useSession, useSessions: _useSessions, useProjection, useSettings, t,
}: ActivityProps) {
  const settings = useSettings(state => state as { value?: CodexSettings })
  const enabled = settings.value?.activityIndicatorEnabled ?? true
  const projectedActivity = (useProjection as unknown as CodexActivityReader)('codexActivity')
  const fallbackActivity = useSession(modelActivity, sameModelActivity)
  const activity = resolveActivity(projectedActivity, fallbackActivity)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!enabled || activity === undefined || activity === null) return undefined
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, 1_000)
    return () => clearInterval(timer)
  }, [enabled, activity?.activity, activity?.startedAt])

  if (!enabled || activity === undefined || activity === null) return null
  const label = activity.activity === 'compaction'
    ? t('activityCompacting')
    : activity.activity === 'model-reply'
      ? t('activityModelReply')
      : t('activityRequestingModel')

  return (
    <span
      data-codex-activity
      aria-live="polite"
      style={{
        boxSizing: 'border-box',
        display: 'flex',
        alignItems: 'center',
        flex: 'none',
        gap: 6,
        width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 8px))',
        maxWidth: 'calc(var(--dsh-composer-card-max-width, 952px) - 4 * var(--dsh-composer-dock-inset, 8px))',
        minWidth: 0,
        minHeight: 22,
        margin: '0 auto',
        padding: '0 4px',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        lineHeight: '20px',
        whiteSpace: 'nowrap',
        pointerEvents: 'none',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 5,
          height: 5,
          flex: '0 0 auto',
          borderRadius: '50%',
          background: 'var(--dsw-alias-brand-primary)',
          opacity: 0.55,
        }}
      />
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
      <span aria-hidden="true" style={{ flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' }}>
        {'\u00b7'} {elapsedSeconds(activity.startedAt, now)}s
      </span>
    </span>
  )
}

function createPresetManager(ctx: Context): PresetManagerActions {
  const remote = (ctx as unknown as { remote?: TypertClientRemote }).remote
  const ready: Promise<void> = remote === undefined
    ? Promise.resolve()
    : remote.$mount(presetEditorRemote).then(dispose => {
      ctx.effect(() => () => { void dispose() }, 'codex client: preset editor remote')
    })
  void ready.catch(() => {})
  let boundRemote: PresetClientRemote | undefined
  ctx.inject(['remote', 'remote.codexPresetEditor'], remoteCtx => {
    boundRemote = (remoteCtx as unknown as { remote?: PresetClientRemote }).remote
    return () => { boundRemote = undefined }
  })
  const resolveCodexPresetEditor = (): PresetClientRemote['codexPresetEditor'] | undefined => {
    if (boundRemote !== undefined) return boundRemote.codexPresetEditor
    const fromCtx = (ctx as unknown as { get?(key: string): unknown }).get?.('remote.codexPresetEditor')
    if (fromCtx !== undefined) return fromCtx as PresetClientRemote['codexPresetEditor']
    try {
      return (remote as unknown as PresetClientRemote | undefined)?.codexPresetEditor
    } catch {
      return undefined
    }
  }
  const safeRemote = new Proxy((remote ?? {}) as PresetClientRemote, {
    get(target, prop, receiver) {
      if (prop === 'codexPresetEditor') return resolveCodexPresetEditor()
      return Reflect.get(target, prop, receiver)
    },
  })
  return {
    remote: safeRemote,
    ready,
  }
}

export function HarnessUpdateOverlay({ updater, t }: { updater: HarnessUpdateStore } & PropsLocale<'codex'>) {
  const snapshot = useSyncExternalStore(updater.subscribe, updater.getSnapshot, updater.getSnapshot)
  const noticeKey = harnessUpdateNoticeKey(snapshot)
  const visible = snapshot.status === 'update-available' && noticeKey !== undefined && snapshot.dismissedNotice !== noticeKey && snapshot.latestVersion !== undefined
  useEffect(() => {
    if (visible && noticeKey !== undefined) updater.markShown(noticeKey)
  }, [visible, noticeKey, updater])
  if (!visible || noticeKey === undefined || snapshot.latestVersion === undefined) return null
  return (
    <div
      role="status"
      aria-label={t('updateHeading')}
      data-codex-update-overlay
      style={{
        position: 'absolute', top: 52, right: 18, zIndex: 30, display: 'inline-flex', alignItems: 'center', gap: 10,
        maxWidth: 'calc(100vw - 36px)', padding: '6px 10px 6px 12px', border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 8, background: 'var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-1))',
        color: 'var(--dsw-alias-label-primary)', boxShadow: '0 4px 16px rgba(0, 0, 0, 0.14)',
        fontSize: 12, lineHeight: '18px', whiteSpace: 'nowrap', boxSizing: 'border-box',
      }}
    >
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>Codex Harness {t('updateAvailable')} v{snapshot.latestVersion}</span>
      {snapshot.releaseUrl && (
        <a href={snapshot.releaseUrl} target="_blank" rel="noopener noreferrer"
          style={{ color: 'var(--dsw-alias-brand-primary)', textDecoration: 'underline', textUnderlineOffset: 2, flexShrink: 0 }}>
          {t('updateOpenRelease')}
        </a>
      )}
      <button type="button" aria-label={t('updateDismiss')} title={t('updateDismiss')} onClick={() => updater.dismiss(noticeKey)}
        style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, padding: 0, border: 0,
          borderRadius: 4, background: 'transparent', color: 'var(--dsw-alias-label-secondary)', font: 'inherit', fontSize: 14, lineHeight: 1, cursor: 'pointer', flexShrink: 0 }}>
        ×
      </button>
    </div>
  )
}

/** Mount request controls and the plugin settings card through shared slots. */
export interface ClientSettingsApi {
  bind(ctx: Context): CodexScope
  getCodexConnectScope?: () => CodexConnectScope | undefined
  getLlmProvidersScope?: () => LlmProvidersScope | undefined
  register(ctx: Context, settings: CodexScope, manager: PresetManagerActions, updateStore: HarnessUpdateStore): () => void
}

export function applyWithSettingsApi(ctx: Context, api: ClientSettingsApi): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'codex client: dictionaries')
  const commandUi = ctx.get('commandUi') as CompactCommandUi
  const sessions = ctx.get('sessions') as unknown as CompactCommandSessions
  const t = ctx.locale.bind(NS)
  const sessionFor = (session: { sessionId: string }): CompactCommandSession | undefined =>
    sessions.binding(session.sessionId)?.session
  ctx.effect(() => commandUi.decorate({
    name: 'compact',
    available: session => sessionFor(session) !== undefined,
    ui: {
      kind: 'popupSelect',
      options: async () => [
        { id: 'remote', label: t('compactRemote'), detail: t('compactRemoteHint') },
        { id: 'local', label: t('compactLocal'), detail: t('compactLocalHint') },
      ],
      onSelect: (option, session) => {
        const live = sessionFor(session)
        if (live === undefined) throw new Error('this session is not materialized yet')
        void live.command(`/compact ${option.id}`).then(result => {
          if (!result.ok) {
            notifyCompactError(sessions, session.sessionId, `compact failed: ${result.error.code}: ${result.error.message}`)
            return
          }
          if (!result.value.matched) {
            notifyCompactError(sessions, session.sessionId, 'the host offers no /compact command')
          }
        }, error => {
          notifyCompactError(sessions, session.sessionId, error instanceof Error ? error.message : String(error))
        })
      },
    },
  }), 'codex client: /compact mode picker')
  const settings = api.bind(ctx)
  const presetManager = createPresetManager(ctx)
  const updateStore = new HarnessUpdateStore(async () => {
    await presetManager.ready
    const check = presetManager.remote.codexPresetEditor?.updateCheck
    if (typeof check !== 'function') return undefined
    const result = await check()
    return result.ok ? result.value : undefined
  })
  ctx.effect(() => {
    let active = true
    void presetManager.ready.then(() => {
      if (active && typeof presetManager.remote.codexPresetEditor?.updateCheck === 'function') {
        void updateStore.refresh()
      }
    }).catch(() => {})
    return () => { active = false; updateStore.dispose() }
  }, 'codex client: update checker')
  const injected = () => ({
    hooks: { settings },
    setSetting: (field: string, value: unknown) => settings.set(field, value),
    unsetSetting: (field: string) => settings.unset(field),
    presetManager,
  })
  ctx.slots.inject(FAST_FALLBACK_SLOT, () => ctx.slots.register({
    name: FAST_FALLBACK_SLOT,
    id: 'codex-fast',
    order: 0,
    locale: NS,
    inject: (sessionId?: unknown) => ({
      ...injected(),
      injectedSessionId: typeof sessionId === 'string' ? sessionId : sessionId !== undefined && sessionId !== null ? String(sessionId) : undefined,
      getCodexConnectScope: api.getCodexConnectScope,
      getLlmProvidersScope: api.getLlmProvidersScope,
      modelDirectory: sessionId === undefined
        ? undefined
        : ((ctx as unknown as { get(key: string): ModelDirectoriesService | undefined }).get('modelDirectories'))?.directoryFor(sessionId)?.store,
    }),
  }, ComposerControls))
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'codex-activity',
    order: -100,
    locale: NS,
    inject: injected,
  }, ActivityLine))
  if (typeof (ctx.slots as { spec?(name: string): unknown }).spec !== 'function'
    || (ctx.slots as { spec(name: string): unknown }).spec('shell.overlay') !== undefined) {
    ctx.slots.inject('shell.overlay' as never, () => ctx.slots.register({
      name: 'shell.overlay' as never,
      id: 'codex-harness-update',
      order: 45,
      locale: NS,
      inject: () => ({ updater: updateStore }),
    } as never, HarnessUpdateOverlay as never))
  }
  ctx.inject(
    ['remote', 'remote.codexPresetEditor'],
    settingsCtx => api.register(settingsCtx, settings, presetManager, updateStore),
  )
}
