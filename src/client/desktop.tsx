/** A single Settings workspace; the bundle page is only a signpost. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { applyWithSettingsApi } from './index.tsx'
import type {
  CodexConnectScope,
  CodexConnectSnapshot,
  CodexSettings,
  CodexSettingsSnapshot,
  InputSettingsControlInjected,
} from './index.tsx'
import {
  CODEX_SUBAGENT_DEFAULT_PRESET,
  CODEX_SUBAGENT_PRESET_INHERIT,
  CODEX_SUBAGENT_TOOL_NAME,
} from '../contracts/ui-contracts.ts'
import type { CodexSubagentModelCatalog } from '../contracts/ui-contracts.ts'
import { CODEX_CONNECT_PACKAGE_NAME, CODEX_CONNECT_REPO_URL, CODEX_HARNESS_RELEASES_URL, formatHarnessDshRange, HarnessUpdateStore } from '../contracts/update.ts'
import type { HarnessUpdateSnapshot } from '../contracts/update.ts'
import type { PresetClientRemote } from './preset-manager.tsx'
import {
  adaptConfigForm,
  bindCodexConnectScope,
  bindLlmProvidersScope,
  invalidatePresetPrompts,
  invalidatePresetTools,
  invalidateToolLibrary,
  requestCodexSubagentModels,
  saveDesktopSettings,
} from './preset-requests.ts'
import type { DesktopConfigForm, DesktopSettingsContext } from './preset-requests.ts'
import type { LlmProvidersScope } from '../contracts/ui-contracts.ts'
import { ToolLibrarySection } from './tool-library.tsx'
import { bindToolPolicy, formatGptImageBadge, resolveGptCapabilities, ToolPolicySection } from './tool-policy.tsx'
import type { ToolPolicyBinding, ToolPolicyMode } from './tool-policy.tsx'

export { adaptConfigForm, bindCodexConnectScope, saveDesktopSettings }
export type { DesktopConfigForm }

interface DesktopSettingsActions extends InputSettingsControlInjected {
  saveSettings(edits: Record<string, unknown>, expectedRevision?: number | string): Promise<void>
  toolPolicy?: ToolPolicyBinding
  updateStore?: HarnessUpdateStore
}

type DesktopSettingsProps = InjectFace<DesktopSettingsActions> & PropsLocale<'codex'>
type SettingsPage = 'tools' | 'library' | 'runtime' | 'help'

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

const desktopStyles = `
.codex-harness-settings { max-width:760px; min-width:0; font-size:13px; color:var(--dsw-alias-label-primary); }
.codex-harness-settings h3 { font-size:14px; margin:0 0 10px; }
.codex-harness-settings .codex-harness-nav { display:flex; align-items:flex-end; gap:20px; margin-bottom:14px; border-bottom:0.5px solid var(--dsw-alias-border-l2); }
.codex-harness-settings .codex-harness-nav button { position:relative; border:0; padding:7px 1px 9px; background:transparent; color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font:inherit; font-size:13px; line-height:20px; cursor:pointer; }
.codex-harness-settings .codex-harness-nav button[data-nav-align=end] { margin-left:auto; }
.codex-harness-settings .codex-harness-nav button[aria-pressed=true] { color:var(--dsw-alias-label-primary); font-weight:500; }
.codex-harness-settings .codex-harness-nav button[aria-pressed=true]::after { position:absolute; right:0; bottom:-1px; left:0; height:2px; border-radius:2px 2px 0 0; background:var(--dsw-alias-label-primary); content:''; }
.codex-harness-settings .codex-harness-help-list { margin:0; padding:0; list-style:none; display:flex; flex-direction:column; gap:8px; }
.codex-harness-settings .codex-harness-help-list li { display:flex; flex-direction:column; gap:2px; padding-top:8px; border-top:0.5px solid var(--dsw-alias-border-l1); }
.codex-harness-settings .codex-harness-help-list li:first-child { padding-top:0; border-top:0; }
.codex-harness-settings .codex-harness-help-list strong { font-size:13px; font-weight:600; }
.codex-harness-settings .codex-harness-help-list span { font-size:12px; color:var(--dsw-alias-label-secondary); line-height:1.5; }
.codex-harness-settings .codex-harness-link { color:var(--dsw-alias-brand-primary); text-decoration:underline; text-underline-offset:2px; font-size:12px; }
.codex-harness-settings .codex-harness-inline-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; }
.codex-harness-settings .codex-harness-update-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:12px; padding:8px 12px; border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-state-success-bg, rgba(16,163,127,0.1)); border:0.5px solid var(--dsw-alias-border-l2); font-size:12px; }
.codex-harness-settings .codex-harness-update-bar[data-tone=warn] { background:var(--dsw-alias-state-warning-bg, rgba(181,71,8,0.1)); color:var(--dsw-alias-state-warning-primary, #b54708); }
.codex-harness-settings button { box-sizing:border-box; min-width:0; max-width:100%; font:inherit; color:inherit; }
.codex-harness-settings .codex-harness-btn { background:var(--dsw-alias-bg-layer-2); border:0.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); border-radius:var(--dsw-radius-md, 8px); padding:6px 12px; font-size:12px; cursor:pointer; }
.codex-harness-settings .codex-harness-btn:disabled { opacity:.48; cursor:default; }
.codex-harness-settings .codex-harness-primary { background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-base); border-color:transparent; font-weight:500; }
.codex-harness-settings :is(input,select,button):focus-visible { outline:2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset:2px; }
.codex-harness-settings fieldset { min-width:0; border:0; padding:0; margin:0; display:flex; flex-direction:column; gap:12px; }
.codex-harness-settings .codex-harness-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr)); gap:12px; }
.codex-harness-settings .codex-harness-stack { display:flex; flex-direction:column; gap:12px; }
.codex-harness-settings .codex-harness-card { border:0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2)); border-radius:var(--dsw-radius-xl, 12px); background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); padding:12px 16px; }
.codex-harness-settings details.codex-harness-collapse > summary { display:flex; align-items:center; justify-content:space-between; gap:8px; cursor:pointer; list-style:none; user-select:none; font-size:13px; font-weight:500; }
.codex-harness-settings details.codex-harness-collapse > summary::-webkit-details-marker { display:none; }
.codex-harness-settings details.codex-harness-collapse[open] > summary { padding-bottom:8px; margin-bottom:8px; border-bottom:0.5px solid var(--dsw-alias-border-l1); }
.codex-harness-settings .codex-harness-group h4 { margin:0 0 6px; font-size:12px; font-weight:600; color:var(--dsw-alias-label-secondary); }
.codex-harness-settings .codex-harness-setting-row { min-width:0; display:flex; gap:12px; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:0.5px solid var(--dsw-alias-border-l1); }
.codex-harness-settings .codex-harness-setting-row:last-child { border-bottom:0; }
.codex-harness-settings .codex-harness-cap-row { min-width:0; display:flex; gap:12px; justify-content:space-between; align-items:flex-start; padding:10px 0; border-bottom:0.5px solid var(--dsw-alias-border-l1); }
.codex-harness-settings .codex-harness-cap-row:last-child { border-bottom:0; }
.codex-harness-settings .codex-harness-cap-info { min-width:0; flex:1 1 240px; display:flex; flex-direction:column; gap:4px; }
.codex-harness-settings .codex-harness-cap-head { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.codex-harness-settings .codex-harness-cap-title { font-size:13px; font-weight:600; }
.codex-harness-settings .codex-harness-cap-detail { font-size:12px; color:var(--dsw-alias-label-secondary); line-height:1.45; }
.codex-harness-settings .codex-harness-subagent-controls { display:flex; flex-wrap:wrap; gap:8px; margin-top:4px; }
.codex-harness-settings .codex-harness-subagent-field { display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--dsw-alias-label-secondary); }
.codex-harness-settings .codex-harness-subagent-field select { height:28px; padding:0 8px; border:0.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; }
.codex-harness-settings .codex-harness-badge { font-size:11px; line-height:16px; padding:1px 7px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); border:0.5px solid var(--dsw-alias-border-l2); }
.codex-harness-settings .codex-harness-badge[data-tone=ok] { background:var(--dsw-alias-state-success-bg, rgba(16,163,127,0.12)); color:var(--dsw-alias-state-success-primary, #10a37f); border-color:transparent; font-weight:500; }
.codex-harness-settings .codex-harness-badge[data-tone=warn] { background:var(--dsw-alias-state-warning-bg, rgba(181,71,8,0.12)); color:var(--dsw-alias-state-warning-primary, #b54708); border-color:transparent; font-weight:500; }
.codex-harness-settings .codex-harness-note { margin:0 0 12px; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.5; }
.codex-harness-settings input[role=switch] { appearance:none; width:34px; height:20px; border:0.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); border-radius:16px; background:var(--dsw-alias-bg-layer-2); position:relative; cursor:pointer; flex-shrink:0; margin:0; transition:background .15s; }
.codex-harness-settings input[role=switch]:disabled { opacity:.45; cursor:default; }
.codex-harness-settings input[role=switch]:before { content:''; position:absolute; width:14px; height:14px; top:2.5px; left:2.5px; border-radius:50%; background:var(--dsw-alias-label-secondary); transition:left .15s, background .15s; }
.codex-harness-settings input[role=switch]:checked { background:var(--dsw-alias-label-primary); border-color:transparent; }
.codex-harness-settings input[role=switch]:checked:before { left:16.5px; background:var(--dsw-alias-bg-base); }
`

/** There is intentionally no second editable form on a bundle detail page. */
export function DesktopSettingsCard({ t }: DesktopSettingsProps & { view: 'summary' | 'page' }) {
  return <section><p>{t('settingsBundleSummary')}</p><p>{t('settingsBundlePath')}</p></section>
}

const EMPTY_CONNECT_SUBSCRIBE = () => () => {}
const EMPTY_CONNECT_SNAPSHOT = (): CodexConnectSnapshot | undefined => undefined

/** Unified environment-wide settings: live subscription registrations, model requests, and display toggles. */
export function RuntimeSettingsEditor({
  active,
  connectScope,
  connectSnapshot,
  onImageRegistrationChanged,
  ...props
}: DesktopSettingsProps & {
  active: boolean
  connectScope?: CodexConnectScope | undefined
  connectSnapshot?: CodexConnectSnapshot | undefined
  onImageRegistrationChanged?: (() => void) | undefined
}) {
  const { useSettings, saveSettings, presetManager, t } = props
  const snapshot = useSettings(state => state)
  const [busyField, setBusyField] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [capBusy, setCapBusy] = useState<'search' | 'image' | null>(null)
  const [capError, setCapError] = useState('')
  const [subagentModels, setSubagentModels] = useState<CodexSubagentModelCatalog>()
  const [subagentModelsStatus, setSubagentModelsStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')

  useEffect(() => {
    if (!active || presetManager === undefined) return undefined
    let alive = true
    setSubagentModelsStatus(current => current === 'ready' ? 'ready' : 'loading')
    void requestCodexSubagentModels(presetManager)
      .then(result => {
        if (!alive) return
        setSubagentModels(result)
        setSubagentModelsStatus('ready')
      })
      .catch(() => {
        if (alive) setSubagentModelsStatus('error')
      })
    return () => { alive = false }
  }, [active, presetManager])

  if (!active) return null

  const value = (field: keyof CodexSettings) => {
    const raw = snapshot.value?.[field]
    if (typeof raw === 'boolean') return raw
    return field !== 'fast' && field !== 'codexSubagentEnabled'
  }
  const saveCodex = (key: string, edits: Record<string, unknown>, refreshTools = false) => {
    if (busyField !== null || !snapshot.writable || snapshot.status !== 'ready') return
    setBusyField(key)
    setError('')
    void saveSettings(edits, snapshot.revision)
      .then(() => { if (refreshTools) onImageRegistrationChanged?.() })
      .catch(() => setError(t('settingsSharedFailed')))
      .finally(() => setBusyField(current => current === key ? null : current))
  }

  const connectReady = connectSnapshot?.status === 'ready'
  const connectLoading = connectSnapshot?.status === 'loading'
  const searchRegistered = connectReady && connectSnapshot.searchEnabled === true
  const imageRegistered = connectReady && connectSnapshot.imageGenerationEnabled === true
  const hostedWebSearch = value('hostedWebSearchEnabled')
  const canToggleSearch = connectReady && connectSnapshot.writable && connectScope?.setSearchEnabled !== undefined && capBusy === null
  const canToggleImage = connectReady && connectSnapshot.writable && connectScope?.setImageGenerationEnabled !== undefined && capBusy === null

  const subagentAvailable = connectReady || subagentModels?.available === true
  const subagentNeedsRestart = subagentModelsStatus === 'error'
  const subagentEnabled = subagentAvailable && value('codexSubagentEnabled')
  const subagentModel = snapshot.value?.codexSubagentModel?.trim() || ''
  const subagentEffort = snapshot.value?.codexSubagentEffort?.trim() || ''
  const subagentPreset = snapshot.value?.codexSubagentPreset?.trim() || CODEX_SUBAGENT_DEFAULT_PRESET
  const availableModels = subagentModels?.models ?? []
  const effectiveModelId = subagentModel || availableModels[0]?.id || ''
  const selectedModelMeta = availableModels.find(model => model.id === effectiveModelId)
  const effortChoices = selectedModelMeta && selectedModelMeta.efforts.length > 0 ? selectedModelMeta.efforts : DEFAULT_EFFORTS
  const canEditSubagent = subagentAvailable && !subagentNeedsRestart && snapshot.writable && snapshot.status === 'ready' && busyField === null

  const toggleRegistration = (kind: 'search' | 'image', next: boolean) => {
    const write = kind === 'search' ? connectScope?.setSearchEnabled : connectScope?.setImageGenerationEnabled
    if (!write || capBusy !== null || !connectReady || !connectSnapshot.writable) return
    setCapBusy(kind)
    setCapError('')
    void write(next)
      .then(() => { if (kind === 'image') onImageRegistrationChanged?.() })
      .catch(() => setCapError(t('capabilityWriteFailed')))
      .finally(() => setCapBusy(current => current === kind ? null : current))
  }

  const registrationBadge = (registered: boolean, available = connectReady) => (
    <span className="codex-harness-badge" data-tone={registered ? 'ok' : undefined}>
      {available ? t(registered ? 'capabilityRegistered' : 'capabilityNotRegistered') : t('capabilityUnavailable')}
    </span>
  )

  const groups = [
    { label: 'globalGroupRequest', fields: [['fast', 'fast'], ['hostedWebSearchEnabled', 'settingsPreferHostedSearch'], ['remoteCompactionEnabled', 'settingsPreferRemoteCompaction']] },
    { label: 'globalGroupDisplay', fields: [['contextWindowControlEnabled', 'contextWindowControl'], ['proModeControlEnabled', 'proModeControl'], ['fastModeControlEnabled', 'fastModeControl'], ['activityIndicatorEnabled', 'capabilityActivity']] },
  ] as const

  return <section aria-label={t('settingsRuntimePage')} className="codex-harness-stack">
    <p className="codex-harness-note" style={{ marginBottom: 0 }}>{t('settingsRuntimeScope')}</p>
    <fieldset disabled={!snapshot.writable || snapshot.status !== 'ready' || busyField !== null}>
      <div className="codex-harness-grid">{groups.map(group => <div key={group.label} className="codex-harness-card codex-harness-group">
        <h4>{t(group.label)}</h4>{group.fields.map(([field, label]) => <label key={field} className="codex-harness-setting-row">
          <span>{t(label)}</span><input type="checkbox" role="switch" aria-label={t(label)} aria-checked={value(field)}
            checked={value(field)} onChange={event => saveCodex(field, { [field]: event.target.checked })} />
        </label>)}
      </div>)}</div>
    </fieldset>
    {!snapshot.writable && <p className="codex-harness-note">{t('promptReadOnly')}</p>}
    {error && <p role="alert">{error}</p>}
    {subagentAvailable ? <div className="codex-harness-card codex-harness-group" data-capability-group="connect">
      <h4>{t('capabilitiesConnectHeading')}</h4>
      <p className="codex-harness-note">{t('capabilitiesConnectNote')}</p>
      <div className="codex-harness-cap-row" data-global-capability="web_search">
        <div className="codex-harness-cap-info">
          <div className="codex-harness-cap-head">
            <span className="codex-harness-cap-title">{t('capabilitySearchTitle')}</span>
            <code>web_search</code>
            {registrationBadge(searchRegistered)}
            {connectReady && connectSnapshot.searchModel && <span className="codex-harness-badge">{connectSnapshot.searchModel}</span>}
          </div>
          <span className="codex-harness-cap-detail">{t(hostedWebSearch ? 'capabilitySearchNoteFallback' : 'capabilitySearchNoteAll')}</span>
        </div>
        <input type="checkbox" role="switch" aria-label={t('capabilitySearchTitle')} aria-checked={searchRegistered}
          checked={searchRegistered} disabled={!canToggleSearch} onChange={event => toggleRegistration('search', event.target.checked)} />
      </div>
      <div className="codex-harness-cap-row" data-global-capability="codex_connect_image_generate">
        <div className="codex-harness-cap-info">
          <div className="codex-harness-cap-head">
            <span className="codex-harness-cap-title">{t('capabilityImageTitle')}</span>
            <code>codex_connect_image_generate</code>
            {registrationBadge(imageRegistered)}
            {connectReady && <span className="codex-harness-badge">{formatGptImageBadge(connectSnapshot.imageModelHint)}</span>}
          </div>
          <span className="codex-harness-cap-detail">{t('capabilityImageNote')}</span>
        </div>
        <input type="checkbox" role="switch" aria-label={t('capabilityImageTitle')} aria-checked={imageRegistered}
          checked={imageRegistered} disabled={!canToggleImage} onChange={event => toggleRegistration('image', event.target.checked)} />
      </div>
      <div className="codex-harness-cap-row" data-global-capability={CODEX_SUBAGENT_TOOL_NAME}>
        <div className="codex-harness-cap-info">
          <div className="codex-harness-cap-head">
            <span className="codex-harness-cap-title">{t('capabilitySubagentTitle')}</span>
            <code>{CODEX_SUBAGENT_TOOL_NAME}</code>
            {registrationBadge(subagentEnabled, subagentAvailable)}
            {effectiveModelId && <span className="codex-harness-badge">{effectiveModelId}{subagentEffort ? ` · ${subagentEffort}` : ''}</span>}
          </div>
          <span className="codex-harness-cap-detail">{t('capabilitySubagentNote')}</span>
          <div className="codex-harness-subagent-controls">
            <label className="codex-harness-subagent-field">
              <span>{t('capabilitySubagentModel')}</span>
              <select aria-label={t('capabilitySubagentModel')} value={effectiveModelId} disabled={!canEditSubagent || (availableModels.length === 0 && !subagentModel)} onChange={event => {
                const nextModel = event.target.value
                if (!nextModel) return
                const targetMeta = availableModels.find(model => model.id === nextModel)
                const keepEffort = !subagentEffort || !targetMeta?.efforts.length || targetMeta.efforts.includes(subagentEffort)
                saveCodex('codexSubagentModel', {
                  codexSubagentModel: nextModel,
                  ...(keepEffort ? {} : { codexSubagentEffort: undefined }),
                })
              }}>
                {availableModels.length === 0 && !subagentModel && (
                  <option value="">{t(subagentNeedsRestart ? 'capabilitySubagentRestart' : subagentModelsStatus === 'loading' ? 'capabilityLoading' : 'capabilitySubagentNoModels')}</option>
                )}
                {subagentModel && !availableModels.some(model => model.id === subagentModel) && <option value={subagentModel}>{subagentModel}</option>}
                {availableModels.map(model => <option key={model.id} value={model.id}>{model.id}</option>)}
              </select>
            </label>
            <label className="codex-harness-subagent-field">
              <span>{t('capabilitySubagentEffort')}</span>
              <select aria-label={t('capabilitySubagentEffort')} value={subagentEffort} disabled={!canEditSubagent} onChange={event => {
                saveCodex('codexSubagentEffort', { codexSubagentEffort: event.target.value || undefined })
              }}>
                <option value="">{t('capabilitySubagentEffortDefault')}</option>
                {subagentEffort && !effortChoices.includes(subagentEffort) && <option value={subagentEffort}>{subagentEffort}</option>}
                {effortChoices.map(effort => <option key={effort} value={effort}>{effort}</option>)}
              </select>
            </label>
            <label className="codex-harness-subagent-field">
              <span>{t('capabilitySubagentPreset')}</span>
              <select aria-label={t('capabilitySubagentPreset')} value={subagentPreset} disabled={!canEditSubagent} onChange={event => {
                saveCodex('codexSubagentPreset', { codexSubagentPreset: event.target.value })
              }}>
                <option value={CODEX_SUBAGENT_DEFAULT_PRESET}>{t('capabilitySubagentPresetHybrid')}</option>
                <option value={CODEX_SUBAGENT_PRESET_INHERIT}>{t('capabilitySubagentPresetInherit')}</option>
                {subagentPreset !== CODEX_SUBAGENT_DEFAULT_PRESET && subagentPreset !== CODEX_SUBAGENT_PRESET_INHERIT && <option value={subagentPreset}>{subagentPreset}</option>}
              </select>
            </label>
          </div>
        </div>
        <input type="checkbox" role="switch" aria-label={t('capabilitySubagentTitle')} aria-checked={subagentEnabled}
          checked={subagentEnabled} disabled={!canEditSubagent} onChange={event => {
            const next = event.target.checked
            saveCodex('codexSubagentEnabled', {
              codexSubagentEnabled: next,
              ...(next && !subagentModel && effectiveModelId ? { codexSubagentModel: effectiveModelId } : {}),
            }, true)
          }} />
      </div>
      {connectReady && !connectSnapshot.writable && <p className="codex-harness-note">{t('promptReadOnly')}</p>}
      {capError && <p role="alert">{capError}</p>}
    </div> : <details className="codex-harness-card codex-harness-collapse" data-capability-group="connect" data-collapsed="true">
      <summary>
        <span>{t('capabilitiesConnectCollapsedTitle')}</span>
        {connectLoading && <span className="codex-harness-badge">{t('capabilityLoading')}</span>}
      </summary>
      <div className="codex-harness-inline-row">
        <span className="codex-harness-cap-detail">{t('capabilitiesConnectInstallHint')}</span>
        <a className="codex-harness-link" href={CODEX_CONNECT_REPO_URL} target="_blank" rel="noopener noreferrer">github.com/shuind/dsh-codex-connect</a>
      </div>
    </details>}
  </section>
}

const EMPTY_UPDATE_SNAPSHOT = (): HarnessUpdateSnapshot | undefined => undefined

export function HelpGuideSection({ active, updateStore, updateSnapshot, t }: {
  active: boolean
  updateStore?: HarnessUpdateStore | undefined
  updateSnapshot?: HarnessUpdateSnapshot | undefined
  t: PropsLocale<'codex'>['t']
}) {
  if (!active) return null
  const cards = [
    { id: 'faq', heading: 'helpFaqHeading', items: [
      ['helpDeferDisabledTitle', 'helpDeferDisabledDesc'],
      ['helpDeferLifecycleTitle', 'helpDeferLifecycleDesc'],
      ['helpNativeSearchTitle', 'helpNativeSearchDesc'],
    ] },
    { id: 'connect', heading: 'helpConnectHeading', items: [
      ['helpRegistrationScopeTitle', 'helpRegistrationScopeDesc'],
      ['helpProComboTitle', 'helpProComboDesc'],
      ['helpConnectContextTitle', 'helpConnectContextDesc'],
    ] },
  ] as const
  const status = updateSnapshot?.status ?? 'idle'
  const currentVersion = updateSnapshot?.currentVersion
  const hasUpdate = status === 'update-available' && updateSnapshot?.latestVersion !== undefined
  const requiredDshLabel = updateSnapshot?.requiredDsh === undefined ? undefined : formatHarnessDshRange(updateSnapshot.requiredDsh)
  const incompatible = hasUpdate && updateSnapshot.dshCompatible === false && updateSnapshot.dshVersion !== undefined && requiredDshLabel !== undefined
  return <section aria-label={t('settingsHelpPage')} className="codex-harness-stack">
    {cards.map(card => <div key={card.id} className="codex-harness-card codex-harness-group" data-help-section={card.id}>
      <h4>{t(card.heading)}</h4>
      <ul className="codex-harness-help-list">
        {card.items.map(([titleKey, descKey]) => <li key={titleKey}><strong>{t(titleKey)}</strong><span>{t(descKey)}</span></li>)}
      </ul>
      {card.id === 'connect' && <div className="codex-harness-inline-row" style={{ marginTop: 10, paddingTop: 8, borderTop: '0.5px solid var(--dsw-alias-border-l1)' }}>
        <span className="codex-harness-cap-detail">{t('helpConnectLinkLabel')} · <code>{CODEX_CONNECT_PACKAGE_NAME}</code></span>
        <a className="codex-harness-link" href={CODEX_CONNECT_REPO_URL} target="_blank" rel="noopener noreferrer">github.com/shuind/dsh-codex-connect</a>
      </div>}
    </div>)}
    <div className="codex-harness-card codex-harness-group" data-help-section="updates">
      <h4>{t('helpUpdateHeading')}</h4>
      <div className="codex-harness-inline-row" style={{ marginBottom: 8 }}>
        <div className="codex-harness-cap-head">
          <span className="codex-harness-cap-title">Codex Harness{currentVersion ? ` v${currentVersion}` : ''}</span>
          {hasUpdate && <span className="codex-harness-badge" data-tone={incompatible ? 'warn' : 'ok'}>
            {t('updateAvailable')} v{updateSnapshot.latestVersion}{requiredDshLabel ? ` (${t('updateForDsh')} ${requiredDshLabel})` : ''}
          </span>}
          {status === 'up-to-date' && <span className="codex-harness-badge">{t('updateUpToDate')}</span>}
          {status === 'checking' && <span className="codex-harness-badge">{t('updateChecking')}</span>}
          {status === 'unavailable' && <span className="codex-harness-badge">{t('updateUnavailable')}</span>}
        </div>
        {updateStore && <button type="button" className="codex-harness-btn" disabled={status === 'checking'} onClick={() => { void updateStore.refresh(true) }}>{t('updateCheckNow')}</button>}
      </div>
      <p className="codex-harness-note" style={{ marginBottom: 6 }}>{t('updateHowTo')}</p>
      <div className="codex-harness-cap-head">
        {hasUpdate && updateSnapshot.releaseUrl && <a className="codex-harness-link" href={updateSnapshot.releaseUrl} target="_blank" rel="noopener noreferrer">{t('updateOpenRelease')} (v{updateSnapshot.latestVersion})</a>}
        <a className="codex-harness-link" href={CODEX_HARNESS_RELEASES_URL} target="_blank" rel="noopener noreferrer">GitHub Releases</a>
      </div>
    </div>
  </section>
}

export function CodexSettingsTab(props: DesktopSettingsProps & { initialPage?: SettingsPage }) {
  const { toolPolicy, presetManager, getCodexConnectScope, updateStore, t } = props
  const [page, setPage] = useState<SettingsPage>(props.initialPage ?? 'tools')
  const [toolsVersion, setToolsVersion] = useState(0)
  const settingsSnapshot = typeof props.useSettings === 'function'
    ? props.useSettings(state => state as CodexSettingsSnapshot)
    : undefined
  const connectScope = getCodexConnectScope?.()
  const connectSnapshot = useSyncExternalStore(
    connectScope ? connectScope.subscribe : EMPTY_CONNECT_SUBSCRIBE,
    connectScope ? connectScope.getSnapshot : EMPTY_CONNECT_SNAPSHOT,
    connectScope ? connectScope.getSnapshot : EMPTY_CONNECT_SNAPSHOT,
  )
  const updateSnapshot = useSyncExternalStore(
    updateStore ? updateStore.subscribe : EMPTY_CONNECT_SUBSCRIBE,
    updateStore ? updateStore.getSnapshot : EMPTY_UPDATE_SNAPSHOT,
    updateStore ? updateStore.getSnapshot : EMPTY_UPDATE_SNAPSHOT,
  )
  const hasUpdate = updateSnapshot?.status === 'update-available' && updateSnapshot.latestVersion !== undefined
  const imageEnabled = connectSnapshot?.status === 'ready' ? connectSnapshot.imageGenerationEnabled === true : undefined
  const subagentEnabled = settingsSnapshot?.status === 'ready' ? settingsSnapshot.value?.codexSubagentEnabled === true : undefined
  const prevRegistration = useRef<string | undefined>(undefined)
  const registrationKey = `${String(imageEnabled)}:${String(subagentEnabled)}`
  useEffect(() => {
    if (prevRegistration.current !== undefined && prevRegistration.current !== registrationKey) {
      if (presetManager !== undefined) {
        invalidatePresetTools(presetManager)
        invalidateToolLibrary(presetManager)
      }
      setToolsVersion(version => version + 1)
    }
    prevRegistration.current = registrationKey
  }, [registrationKey, presetManager])
  const gptCapabilities = resolveGptCapabilities(settingsSnapshot?.value, connectSnapshot)
  const mode: ToolPolicyMode = page === 'tools' ? 'tools' : 'inactive'
  const invalidateToolsAndLibrary = () => {
    if (presetManager !== undefined) {
      invalidatePresetTools(presetManager)
      invalidatePresetPrompts(presetManager)
      invalidateToolLibrary(presetManager)
    }
    setToolsVersion(version => version + 1)
  }
  return <section className="codex-harness-settings">
    <style>{desktopStyles}</style>
    <nav className="codex-harness-nav" aria-label={t('settingsTabLabel')}>
      <button type="button" aria-pressed={page === 'tools'} onClick={() => setPage('tools')}>{t('settingsToolsPage')}</button>
      <button type="button" aria-pressed={page === 'library'} onClick={() => setPage('library')}>{t('settingsLibraryPage')}</button>
      <button type="button" aria-pressed={page === 'runtime'} onClick={() => setPage('runtime')}>{t('settingsRuntimePage')}</button>
      <button type="button" data-nav-align="end" aria-pressed={page === 'help'} onClick={() => setPage('help')}>
        {hasUpdate ? <>{t('settingsHelpPage')}<span className="codex-harness-badge" data-tone={updateSnapshot.dshCompatible === false && updateSnapshot.dshVersion !== undefined && updateSnapshot.requiredDsh !== undefined ? 'warn' : 'ok'} style={{ marginLeft: 6 }}>{t('updateBadge')}</span></> : t('settingsHelpPage')}
      </button>
    </nav>
    {hasUpdate && (() => {
      const requiredDshLabel = updateSnapshot.requiredDsh === undefined ? undefined : formatHarnessDshRange(updateSnapshot.requiredDsh)
      const incompatible = updateSnapshot.dshCompatible === false && updateSnapshot.dshVersion !== undefined && requiredDshLabel !== undefined
      return <div className="codex-harness-update-bar" role="status" data-codex-update-banner data-tone={incompatible ? 'warn' : undefined}>
        <span>
          Codex Harness {t('updateAvailable')} v{updateSnapshot.latestVersion}
          {incompatible
            ? ` · ${t('updateIncompatible')} (${updateSnapshot.dshVersion}, ${t('updateRequiresDsh')} DSH ${requiredDshLabel})`
            : requiredDshLabel
              ? ` (${t('updateForDsh')} ${requiredDshLabel})`
              : ''}
        </span>
        {updateSnapshot.releaseUrl && <a className="codex-harness-link" href={updateSnapshot.releaseUrl} target="_blank" rel="noopener noreferrer">{t('updateOpenRelease')}</a>}
      </div>
    })()}
    {toolPolicy !== undefined && <ToolPolicySection binding={toolPolicy} presetManager={presetManager} mode={mode} gptCapabilities={gptCapabilities} toolsVersion={toolsVersion} t={t} />}
    {toolPolicy !== undefined && <ToolLibrarySection binding={toolPolicy} presetManager={presetManager} active={page === 'library'} toolsVersion={toolsVersion} onSaved={invalidateToolsAndLibrary} t={t} />}
    <RuntimeSettingsEditor
      {...props}
      active={page === 'runtime'}
      connectScope={connectScope}
      connectSnapshot={connectSnapshot}
      onImageRegistrationChanged={invalidateToolsAndLibrary}
    />
    <HelpGuideSection active={page === 'help'} updateStore={updateStore} updateSnapshot={updateSnapshot} t={t} />
  </section>
}

export const inject = ['commandUi', 'sessions', 'slots', 'locale', 'configForms', 'remote']
export function apply(ctx: Context): void {
  let form: DesktopConfigForm
  let connectScope: CodexConnectScope | undefined
  let llmProvidersScope: LlmProvidersScope | undefined
  const getCodexConnectScope = (): CodexConnectScope | undefined => {
    try { return connectScope ??= bindCodexConnectScope((ctx as unknown as DesktopSettingsContext).configForms) }
    catch { return undefined }
  }
  const getLlmProvidersScope = (): LlmProvidersScope | undefined => {
    try { return llmProvidersScope ??= bindLlmProvidersScope((ctx as unknown as DesktopSettingsContext).configForms) }
    catch { return undefined }
  }
  applyWithSettingsApi(ctx, {
    bind: host => { form = (host as unknown as DesktopSettingsContext).configForms.get('codex'); return adaptConfigForm(form) },
    getCodexConnectScope,
    getLlmProvidersScope,
    register: (host, settings, manager, updateStore) => {
      const desktop = host as unknown as DesktopSettingsContext
      const presetManager = { ...manager, remote: (host as unknown as { remote: PresetClientRemote }).remote }
      const t = host.locale.bind('codex'); const toolPolicy = bindToolPolicy(host, host.configForms)
      const injected = (): DesktopSettingsActions => ({
        hooks: { settings },
        setSetting: (field, value) => settings.set(field, value),
        unsetSetting: field => settings.unset(field),
        presetManager,
        toolPolicy,
        updateStore,
        getCodexConnectScope,
        saveSettings: async (edits, revision) => {
          await saveDesktopSettings(form, edits, revision)
          if (typeof edits.remoteCompactionEnabled === 'boolean') {
            const scope = getCodexConnectScope()
            if (scope?.setNativeCompaction !== undefined && scope.getSnapshot().writable) {
              await scope.setNativeCompaction(edits.remoteCompactionEnabled).catch(() => {})
            }
          }
        },
      })
      return desktop.configForms.whileServed(['codex'], () => {
        const disposers: Array<() => void> = []; const dispose = () => { for (const off of disposers.splice(0).reverse()) off() }
        try {
          disposers.push(host.slots.inject('settings.section', () => host.slots.register({ name: 'settings.section', id: 'codex-harness', order: 30,
            label: () => t('settingsTabLabel'), locale: 'codex', inject: injected }, CodexSettingsTab)))
          disposers.push(host.slots.inject('plugins.bundle.config', () => host.slots.register({
            name: 'plugins.bundle.config',
            key: '@shuind/dsh-codex-harness',
            locale: 'codex',
            inject: injected,
          }, DesktopSettingsCard)))
          return dispose
        } catch (error) { dispose(); throw error }
      })
    },
  })
}
export default { inject, apply }
