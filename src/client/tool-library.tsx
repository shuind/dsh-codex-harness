/** Tool-centric cross-preset library: pick which extra presets receive each tool. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolAdditionRule, ToolLibraryCatalog, ToolLibraryEntry } from '../contracts/tool-policy-contract.ts'
import type { PresetManagerActions } from './preset-manager.tsx'
import { cachedToolLibrary, requestToolLibrary } from './preset-requests.ts'
import { groupOf, humanLabels, policyStyles } from './policy-locale.ts'
import type { ToolGroupId } from './policy-locale.ts'
import type { ToolPolicyBinding, ToolPolicyForm } from './tool-policy.tsx'

const GROUP_META: readonly {
  id: ToolGroupId
  labelKey: 'toolPolicyCommandGroup' | 'toolPolicyFileGroup' | 'toolPolicyPlanGroup' | 'toolPolicyCollabGroup' | 'toolPolicyOtherGroup'
}[] = [
  { id: 'command', labelKey: 'toolPolicyCommandGroup' },
  { id: 'file', labelKey: 'toolPolicyFileGroup' },
  { id: 'plan', labelKey: 'toolPolicyPlanGroup' },
  { id: 'collab', labelKey: 'toolPolicyCollabGroup' },
  { id: 'other', labelKey: 'toolPolicyOtherGroup' },
]

export function normalizeToolAdditions(additions: readonly ToolAdditionRule[] | undefined): ToolAdditionRule[] {
  const merged = new Map<string, { name: string; fromPreset: string; presets: Set<string> }>()
  for (const raw of additions ?? []) {
    const name = raw.name.trim()
    const fromPreset = raw.fromPreset.trim()
    if (!name || !fromPreset) continue
    const key = `${name}\0${fromPreset}`
    const row = merged.get(key) ?? { name, fromPreset, presets: new Set<string>() }
    for (const target of raw.presets ?? []) {
      const trimmed = target.trim()
      if (trimmed && trimmed !== fromPreset) row.presets.add(trimmed)
    }
    if (row.presets.size > 0) merged.set(key, row)
  }
  return [...merged.values()]
    .map(row => ({
      name: row.name,
      fromPreset: row.fromPreset,
      presets: [...row.presets].sort((a, b) => a.localeCompare(b, 'en')),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en') || a.fromPreset.localeCompare(b.fromPreset, 'en'))
}

export function sameToolAdditions(
  a: readonly ToolAdditionRule[] | undefined,
  b: readonly ToolAdditionRule[] | undefined,
): boolean {
  return JSON.stringify(normalizeToolAdditions(a)) === JSON.stringify(normalizeToolAdditions(b))
}

/** Toggle one target preset on `(name, fromPreset)`, keeping same-name variants mutually exclusive per preset. */
export function toggleToolLibraryPreset(
  current: readonly ToolAdditionRule[] | undefined,
  entry: Pick<ToolLibraryEntry, 'name' | 'fromPreset'>,
  targetPreset: string,
): ToolAdditionRule[] {
  const normalized = normalizeToolAdditions(current)
  const existing = normalized.find(item => item.name === entry.name && item.fromPreset === entry.fromPreset)
  const alreadyAdded = existing?.presets.includes(targetPreset) === true
  const next: ToolAdditionRule[] = []
  let matched = false
  for (const item of normalized) {
    if (item.name === entry.name && item.fromPreset === entry.fromPreset) {
      matched = true
      const presets = alreadyAdded
        ? item.presets.filter(id => id !== targetPreset)
        : [...item.presets, targetPreset]
      if (presets.length > 0) next.push({ ...item, presets })
      continue
    }
    if (!alreadyAdded && item.name === entry.name && item.presets.includes(targetPreset)) {
      const presets = item.presets.filter(id => id !== targetPreset)
      if (presets.length > 0) next.push({ ...item, presets })
      continue
    }
    next.push(item)
  }
  if (!matched && !alreadyAdded && targetPreset !== entry.fromPreset) {
    next.push({ name: entry.name, fromPreset: entry.fromPreset, presets: [targetPreset] })
  }
  return normalizeToolAdditions(next)
}

export function saveToolAdditions(
  form: ToolPolicyForm,
  additions: readonly ToolAdditionRule[],
  revision: number | undefined,
): Promise<boolean> {
  const value = normalizeToolAdditions(additions).map(entry => ({
    name: entry.name,
    fromPreset: entry.fromPreset,
    presets: [...entry.presets],
  }))
  return form.mutate([{ op: 'set', path: ['additions'], value }], revision)
}

interface LibraryDraft {
  readonly revision: number | undefined
  readonly baseline: readonly ToolAdditionRule[]
  readonly additions: readonly ToolAdditionRule[]
}

export function ToolLibrarySection({ binding, ...props }: {
  binding: ToolPolicyBinding
  presetManager?: PresetManagerActions | undefined
  active: boolean
  toolsVersion?: number | undefined
  onSaved?: (() => void) | undefined
} & PropsLocale<'codex'>) {
  const form = useSyncExternalStore(binding.subscribe, binding.getSnapshot, binding.getSnapshot)
  return form === undefined ? null : <ToolLibraryCard form={form} {...props} />
}

export function ToolLibraryCard({ form, presetManager, active, toolsVersion = 0, onSaved, t }: {
  form: ToolPolicyForm
  presetManager?: PresetManagerActions | undefined
  active: boolean
  toolsVersion?: number | undefined
  onSaved?: (() => void) | undefined
} & PropsLocale<'codex'>) {
  const snapshot = useSyncExternalStore(listener => form.subscribe(listener), () => form.getSnapshot(), () => form.getSnapshot())
  const [library, setLibrary] = useState<ToolLibraryCatalog | undefined>(() => presetManager ? cachedToolLibrary(presetManager) : undefined)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(() => library ? 'ready' : presetManager ? 'loading' : 'error')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'added'>('all')
  const [groupOpen, setGroupOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [draft, setDraft] = useState<LibraryDraft>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const alive = useRef(true)
  const requestSeq = useRef(0)
  const prevActive = useRef(active)
  const loadedVersion = useRef(toolsVersion)

  function loadLibrary(refresh = false, silent = false): void {
    const ticket = ++requestSeq.current
    if (presetManager === undefined) { setStatus('error'); return }
    if (!silent) setStatus('loading')
    void requestToolLibrary(presetManager, refresh).then(value => {
      if (alive.current && ticket === requestSeq.current) {
        setLibrary(value)
        setStatus('ready')
      }
    }).catch(() => {
      if (alive.current && ticket === requestSeq.current && !silent) setStatus('error')
    })
  }

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; requestSeq.current++ }
  }, [])

  useEffect(() => {
    const activated = active && !prevActive.current
    const versionChanged = active && loadedVersion.current !== toolsVersion
    prevActive.current = active
    if (!active) return
    if (versionChanged) {
      loadedVersion.current = toolsVersion
      loadLibrary(true, library !== undefined)
      return
    }
    if (activated || library === undefined) {
      loadLibrary(library !== undefined, library !== undefined)
    }
  }, [active, presetManager, toolsVersion])

  if (!active || snapshot.status !== 'ready' || snapshot.value === undefined) return null

  const acceptedAdditions = normalizeToolAdditions(snapshot.value.additions)
  const effectiveAdditions = draft ? draft.additions : acceptedAdditions
  const isDirty = draft !== undefined && !sameToolAdditions(draft.baseline, draft.additions)

  const addedPresetsFor = (entry: Pick<ToolLibraryEntry, 'name' | 'fromPreset'>): ReadonlySet<string> =>
    new Set(effectiveAdditions.find(item => item.name === entry.name && item.fromPreset === entry.fromPreset)?.presets ?? [])

  const onTogglePreset = (entry: ToolLibraryEntry, targetPreset: string): void => {
    if (!snapshot.writable || saving) return
    const latest = form.getSnapshot()
    const base = draft?.baseline ?? normalizeToolAdditions(latest.value?.additions)
    const rev = draft === undefined ? latest.revision : draft.revision
    const nextAdditions = toggleToolLibraryPreset(draft?.additions ?? base, entry, targetPreset)
    setError('')
    setNotice('')
    if (sameToolAdditions(base, nextAdditions)) {
      setDraft(undefined)
    } else {
      setDraft({ revision: rev, baseline: base, additions: nextAdditions })
    }
  }

  const onSave = (): void => {
    if (!draft || saving || !snapshot.writable || snapshot.status !== 'ready') return
    const latest = form.getSnapshot()
    const currentAccepted = normalizeToolAdditions(latest.value?.additions)
    if (draft.revision !== latest.revision || !sameToolAdditions(draft.baseline, currentAccepted)) {
      setError(t('toolPolicyRefused'))
      return
    }
    setSaving(true)
    setError('')
    setNotice('')
    void saveToolAdditions(form, draft.additions, draft.revision).then(accepted => {
      if (!alive.current) return
      if (!accepted) {
        setError(t('toolPolicyRefused'))
        return
      }
      setDraft(undefined)
      setNotice(t('toolLibrarySaved'))
      onSaved?.()
    }).catch(() => {
      if (alive.current) setError(t('toolPolicyFailed'))
    }).finally(() => {
      if (alive.current) setSaving(false)
    })
  }

  const human = (tool: ToolLibraryEntry): string => {
    const key = humanLabels[tool.name as keyof typeof humanLabels]
    if (key !== undefined) return t(key)
    const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(tool.name)
    if (mcp !== null) return `${t('toolLabelMcpDynamic')} (${mcp[1]} · ${mcp[2]})`
    return tool.description.split(/[\n。.!]/u)[0]?.trim() || t('toolLabelOther')
  }

  const presetList = library?.presets ?? []
  const presetNameById = new Map(presetList.map(preset => [preset.id, preset.name]))
  const text = query.trim().toLowerCase()
  const isFiltering = text.length > 0 || filter !== 'all'
  const allTools = library?.tools ?? []
  const shown = allTools.filter(tool => {
    const added = addedPresetsFor(tool)
    if (filter === 'added' && added.size === 0) return false
    if (!text) return true
    const haystack = `${human(tool)} ${tool.name} ${tool.fromPreset} ${tool.description}`.toLowerCase()
    return haystack.includes(text)
  })

  const changedTools = draft
    ? [...new Set([
      ...draft.baseline.map(item => item.name),
      ...draft.additions.map(item => item.name),
    ])].filter(name => {
      const before = draft.baseline.filter(item => item.name === name)
      const after = draft.additions.filter(item => item.name === name)
      return !sameToolAdditions(before, after)
    })
    : []
  const summaryText = changedTools.length > 0
    ? `${t('toolLibrarySummary')}: ${changedTools.slice(0, 4).join(', ')}${changedTools.length > 4 ? ` (+${changedTools.length - 4})` : ''}`
    : t('toolLibraryNoChanges')

  const renderRows = (tools: readonly ToolLibraryEntry[]) => <div className="codex-tool-policy-table" role="table" aria-label={t('settingsLibraryPage')}>
    {tools.map(tool => {
      const nativeSet = new Set(tool.nativePresets)
      const conflictSet = new Set(tool.conflictPresets ?? [])
      const addedSet = addedPresetsFor(tool)
      const rowKey = `${tool.name}\0${tool.fromPreset}`
      const sourceLabel = presetNameById.get(tool.fromPreset) ?? tool.fromPreset
      return <div key={rowKey} role="row" className="codex-tool-policy-tool" data-library-tool={tool.name} data-library-source={tool.fromPreset}>
        <div role="cell" className="codex-tool-policy-name">
          <code className="codex-tool-policy-identifier">{tool.name}</code>
          <span className="codex-tool-policy-description" title={tool.description}>{human(tool)}</span>
          {tool.distinctVariant && <span className="codex-badge" data-tone="blue">{t('toolPolicyAddedFrom')} {sourceLabel}</span>}
          {tool.requires && tool.requires.length > 0 && (
            <span className="codex-badge">{t('toolLibraryRequires')}: {tool.requires.join(', ')}</span>
          )}
        </div>
        <div role="cell" className="codex-library-presets" aria-label={`${tool.name} presets`}>
          {presetList.map(preset => {
            const isNative = nativeSet.has(preset.id)
            const isConflict = conflictSet.has(preset.id)
            const isAdded = addedSet.has(preset.id)
            const chipState = isNative ? 'native' : isConflict ? 'conflict' : isAdded ? 'added' : 'available'
            const disabled = isNative || isConflict || !snapshot.writable || saving
            const title = isNative
              ? t('toolLibraryNativeHint')
              : isConflict
                ? t('toolLibraryConflictHint')
                : undefined
            return <button
              key={preset.id}
              type="button"
              className="codex-preset-chip"
              data-preset-id={preset.id}
              data-chip-state={chipState}
              aria-pressed={isNative || isAdded}
              disabled={disabled}
              title={title}
              onClick={() => onTogglePreset(tool, preset.id)}
            >
              <span>{isNative ? '✓' : isAdded ? '✓' : '+'}</span>
              <span>{preset.name}</span>
              {isNative && <span>({t('toolLibraryNative')})</span>}
            </button>
          })}
        </div>
      </div>
    })}
    {tools.length === 0 && <p className="codex-tool-policy-note" style={{ padding: '12px 14px' }}>{t('toolPolicyNoMatches')}</p>}
  </div>

  return <section className="codex-tool-policy" aria-label={t('settingsLibraryPage')}>
    <style>{policyStyles}</style>
    <p className="codex-tool-policy-note">{t('toolLibraryNote')}</p>
    <form onSubmit={event => { event.preventDefault(); onSave() }}><fieldset disabled={!snapshot.writable || saving}>
      <div className="codex-toolbar">
        <input type="text" aria-label={t('toolPolicySearch')} placeholder={t('toolPolicySearch')} value={query} onChange={event => setQuery(event.target.value)} />
        <div className="codex-seg" role="group" aria-label={t('toolPolicyFilter')}>
          <button type="button" data-filter="all" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>{t('toolPolicyAll')}</button>
          <button type="button" data-filter="added" aria-pressed={filter === 'added'} onClick={() => setFilter('added')}>{t('toolLibraryAddedFilter')}</button>
        </div>
        {presetManager && <button type="button" className="codex-btn" disabled={status === 'loading'} onClick={() => loadLibrary(true)}>{t('toolLibraryRefresh')}</button>}
      </div>
      {status !== 'ready' && <p className="codex-tool-policy-note" role="status">{t(status === 'loading' ? 'toolLibraryLoading' : 'toolLibraryFailed')}</p>}
      {status === 'ready' && allTools.length === 0 && <p className="codex-tool-policy-note">{t('toolLibraryEmpty')}</p>}
      {status === 'ready' && allTools.length > 0 && (isFiltering && shown.length === 0
        ? <div className="codex-card">{renderRows(shown)}</div>
        : GROUP_META.map(group => {
          const tools = shown.filter(tool => groupOf(tool) === group.id)
          if (!tools.length) return null
          const addedCount = tools.filter(tool => addedPresetsFor(tool).size > 0).length
          return <details key={group.id} className="codex-group" data-library-group={group.id} open={isFiltering ? true : (groupOpen.get(group.id) ?? true)}
            onToggle={event => { const open = event.currentTarget.open; setGroupOpen(previous => new Map(previous).set(group.id, open)) }}>
            <summary>
              <span>{t(group.labelKey)}</span>
              <span className="codex-tool-policy-note">{tools.length}{addedCount > 0 ? ` · ${addedCount} ${t('toolLibraryAddedFilter')}` : ''}</span>
            </summary>
            {renderRows(tools)}
          </details>
        }))}
      <div className="codex-save-bar" data-dirty={isDirty}>
        {isDirty ? <span className="codex-tool-policy-note" aria-label={t('toolPolicyDraftSummary')}>{t('toolPolicyDraftSummary')}: {summaryText}</span>
          : <span className="codex-tool-policy-note">{t('toolPolicyTiming')}</span>}
        <div className="codex-save-buttons">
          <button type="button" className="codex-btn" disabled={!isDirty} onClick={() => { setDraft(undefined); setError(''); setNotice('') }}>{t('toolPolicyDiscard')}</button>
          <button className="codex-btn codex-btn-primary" type="submit" disabled={!isDirty}>{t(saving ? 'toolPolicySaving' : 'toolPolicySave')}</button>
        </div>
      </div>
    </fieldset></form>
    {!snapshot.writable && <p className="codex-tool-policy-note">{t('toolPolicyReadOnly')}</p>}
    {error && <p className="codex-tool-policy-error" role="alert">{error}</p>}
    {notice && <p className="codex-tool-policy-note" role="status">{notice}</p>}
  </section>
}
