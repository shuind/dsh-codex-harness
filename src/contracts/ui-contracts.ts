/** Browser-safe shared constants, activity shapes, and read-only preset contracts. */

/** User-selectable Codex context controls use whole K-token units. */
export const CODEX_CONTEXT_UNIT = 1_000
export const CODEX_CONTEXT_MIN = 16_000
export const CODEX_CONTEXT_MAX = 1_000_000
export const OPENAI_CODEX_PROVIDER = 'openai-codex'
export const OPENAI_CODEX_SETTINGS_NAMESPACE = 'llm-openai-codex'
export const OPENAI_CODEX_MODEL_CATALOG_PATH = '/plugins/dsh-codex-connect/models'
export const CODEX_SUBAGENT_TOOL_NAME = 'codex_subagent'
export const CODEX_SUBAGENT_DEFAULT_PRESET = 'codex-hybrid'
export const CODEX_SUBAGENT_PRESET_INHERIT = 'inherit'

export interface CodexSubagentModelOption {
  readonly id: string
  readonly name: string
  readonly efforts: readonly string[]
  readonly defaultEffort?: string
}

export interface CodexSubagentModelCatalog {
  readonly available: boolean
  readonly models: readonly CodexSubagentModelOption[]
}

/**
 * Base OpenAI Responses API models verified to accept `reasoning.mode = "pro"`.
 * Excludes non-Pro models such as `gpt-6.3-astra` (uses Persistent reasoning),
 * `gpt-5.6-cyber`, older GPT-5.4/5.5 models, and standalone `*-pro` slugs.
 */
export const API_PRO_MODE_MODELS: ReadonlySet<string> = new Set([
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
])

const DATED_MODEL_SNAPSHOT_SUFFIX = /-\d{4}-\d{2}-\d{2}$/

/**
 * Models on the OpenAI Responses API that accept `reasoning.mode = "pro"`.
 * Matches only the verified GPT-5.6–6.2 base slugs (and their `-YYYY-MM-DD` snapshots),
 * excluding `gpt-6.3-astra`, `gpt-5.6-cyber`, and standalone `*-pro` slugs.
 */
export function supportsApiProMode(model: unknown): model is string {
  if (typeof model !== 'string') return false
  const trimmed = model.trim()
  if (trimmed.length === 0) return false
  const base = (trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed).toLowerCase()
  const canonical = base.replace(DATED_MODEL_SNAPSHOT_SUFFIX, '')
  return API_PRO_MODE_MODELS.has(canonical)
}

/** Match GPT / ChatGPT model ids that consume Codex wire & capacity extensions. */
export function isGptModelId(model: unknown): model is string {
  return typeof model === 'string' && /(?:^|\/)(?:gpt|chatgpt)(?:[-_.]|\d|$)/i.test(model)
}

/** Build the per-route override key (`<provider>/<model>`) for non-Codex-Connect models. */
export function contextWindowRouteKey(provider: string, model: string): string {
  return `${provider}/${model}`
}

/**
 * Resolve the effective custom context window override for a non-`openai-codex` route.
 * Checks per-route `contextWindowOverrides["<provider>/<model>"]` first (where `null`
 * explicitly resets to the model's default), then falls back to legacy scalar
 * `contextWindow` ONLY for GPT models so older GPT settings never leak onto other models.
 */
export function resolveConfiguredContextWindow(
  settings: {
    readonly contextWindow?: number | undefined
    readonly contextWindowOverrides?: Readonly<Record<string, number | null>> | undefined
  } | undefined,
  provider: string | undefined,
  model: string | undefined,
): number | undefined {
  if (settings === undefined || typeof provider !== 'string' || provider.length === 0 || provider === OPENAI_CODEX_PROVIDER) {
    return undefined
  }
  if (typeof model !== 'string' || model.length === 0) return undefined
  const overrides = settings.contextWindowOverrides
  if (overrides !== undefined && Object.prototype.hasOwnProperty.call(overrides, contextWindowRouteKey(provider, model))) {
    const entry = overrides[contextWindowRouteKey(provider, model)]
    if (entry === null) return undefined
    if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) return entry
  }
  if (isGptModelId(model)
    && typeof settings.contextWindow === 'number'
    && Number.isSafeInteger(settings.contextWindow)
    && settings.contextWindow > 0) {
    return settings.contextWindow
  }
  return undefined
}

export interface LlmProviderRouteProfile {
  readonly api?: string | undefined
  readonly baseURL?: string | undefined
  readonly baseUrl?: string | undefined
  readonly models?: readonly { readonly id?: string; readonly api?: string; readonly baseURL?: string; readonly baseUrl?: string; readonly contextWindow?: number }[] | undefined
  readonly modelOverrides?: Readonly<Record<string, { readonly api?: string; readonly baseURL?: string; readonly baseUrl?: string; readonly contextWindow?: number }>> | undefined
}

export type LlmProvidersMap = Readonly<Record<string, LlmProviderRouteProfile>>

export interface LlmProvidersScope {
  getSnapshot(): LlmProvidersMap | undefined
  subscribe(listener: () => void): () => void
}

/** True only when `url` is an HTTPS official OpenAI API endpoint (`api.openai.com`). */
export function isOfficialOpenAiBaseUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false
  const trimmed = url.trim()
  if (trimmed.length === 0) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.openai.com'
  } catch {
    return false
  }
}

/**
 * True only when `(provider, model)` routes to the official OpenAI Responses API
 * (`https://api.openai.com`) on a verified Pro-capable GPT-5.6–6.2 model.
 */
export function isOfficialOpenAiApiRoute(
  provider: string | undefined,
  model: string | undefined,
  providers?: LlmProvidersMap | undefined,
): boolean {
  if (typeof provider !== 'string' || provider.length === 0 || provider === OPENAI_CODEX_PROVIDER) return false
  if (!supportsApiProMode(model)) return false
  const profile = providers?.[provider]
  const override = model !== undefined ? profile?.modelOverrides?.[model] : undefined
  const modelEntry = model !== undefined && Array.isArray(profile?.models)
    ? profile.models.find(item => item?.id === model)
    : undefined
  const effectiveApi = override?.api ?? modelEntry?.api ?? profile?.api
  if (effectiveApi !== undefined && effectiveApi !== 'openai-responses') return false
  const effectiveBaseUrl = override?.baseURL ?? override?.baseUrl
    ?? modelEntry?.baseURL ?? modelEntry?.baseUrl
    ?? profile?.baseURL ?? profile?.baseUrl
  if (typeof effectiveBaseUrl === 'string' && effectiveBaseUrl.trim().length > 0) {
    return isOfficialOpenAiBaseUrl(effectiveBaseUrl)
  }
  return provider === 'openai'
}

export interface ContextWindowBounds {
  readonly defaultTokens?: number
  readonly maxTokens: number
}

export const OPENAI_CODEX_MODEL_LIMITS: Readonly<Record<string, { readonly defaultTokens: number; readonly maxTokens: number }>> = {
  'gpt-6.3-astra': { defaultTokens: 272_000, maxTokens: 872_000 },
  'gpt-6.2-astra': { defaultTokens: 272_000, maxTokens: 872_000 },
  'gpt-6.2-sol': { defaultTokens: 500_000, maxTokens: 872_000 },
  'gpt-6.1-sol': { defaultTokens: 500_000, maxTokens: 872_000 },
  'gpt-6.1-terra': { defaultTokens: 500_000, maxTokens: 872_000 },
  'gpt-6-astra': { defaultTokens: 272_000, maxTokens: 872_000 },
  'gpt-6-sol': { defaultTokens: 272_000, maxTokens: 872_000 },
  'gpt-6-luna': { defaultTokens: 272_000, maxTokens: 872_000 },
  'gpt-5.6-sol': { defaultTokens: 272_000, maxTokens: 872_000 },
  'gpt-5.6-terra': { defaultTokens: 272_000, maxTokens: 872_000 },
  'gpt-5.6-luna': { defaultTokens: 272_000, maxTokens: 872_000 },
  'gpt-5.4': { defaultTokens: 272_000, maxTokens: 1_000_000 },
  'gpt-5.5': { defaultTokens: 272_000, maxTokens: 272_000 },
  'gpt-5.4-mini': { defaultTokens: 272_000, maxTokens: 272_000 },
}

const CONTEXT_PRESET_TIERS: readonly number[] = [64_000, 128_000, 200_000, 272_000, 400_000, 500_000, 872_000, 1_000_000]

export function resolveContextWindowBounds(
  provider: string | undefined,
  model: string | undefined,
  dynamicCatalog?: Readonly<Record<string, { readonly defaultTokens: number; readonly maxTokens: number }>>,
  providers?: LlmProvidersMap | undefined,
): ContextWindowBounds {
  if (provider === OPENAI_CODEX_PROVIDER) {
    return (model !== undefined ? dynamicCatalog?.[model] ?? OPENAI_CODEX_MODEL_LIMITS[model] : undefined)
      ?? { defaultTokens: 272_000, maxTokens: 272_000 }
  }
  const profile = provider !== undefined ? providers?.[provider] : undefined
  const overrideTokens = model !== undefined ? profile?.modelOverrides?.[model]?.contextWindow : undefined
  const modelEntryTokens = model !== undefined && Array.isArray(profile?.models)
    ? profile.models.find(item => item?.id === model)?.contextWindow
    : undefined
  const defaultTokens = typeof overrideTokens === 'number' && Number.isSafeInteger(overrideTokens) && overrideTokens > 0
    ? overrideTokens
    : typeof modelEntryTokens === 'number' && Number.isSafeInteger(modelEntryTokens) && modelEntryTokens > 0
      ? modelEntryTokens
      : undefined
  return {
    ...(defaultTokens === undefined ? {} : { defaultTokens }),
    maxTokens: Math.max(CODEX_CONTEXT_MAX, defaultTokens ?? 0),
  }
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000) {
    return tokens % 1_000 === 0
      ? `${tokens / 1_000}k`
      : `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  }
  return `${tokens}`
}

export function contextPresetsForBounds(bounds: ContextWindowBounds): number[] {
  const filtered = CONTEXT_PRESET_TIERS.filter(v => v <= bounds.maxTokens && v !== bounds.defaultTokens)
  if (bounds.maxTokens > 0 && bounds.maxTokens !== bounds.defaultTokens && !filtered.includes(bounds.maxTokens)) {
    filtered.push(bounds.maxTokens)
  }
  return filtered.sort((a, b) => a - b)
}

export function parseCustomContextInput(raw: string, maxTokens: number): number | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const match = /^(\d+(?:\.\d+)?)\s*(k)?$/i.exec(trimmed)
  if (match === null) return undefined
  const num = Number(match[1])
  if (!Number.isFinite(num) || num <= 0) return undefined
  const tokens = match[2] !== undefined
    ? Math.round(num * CODEX_CONTEXT_UNIT)
    : Number.isSafeInteger(num) && num > Math.floor(maxTokens / CODEX_CONTEXT_UNIT) && num <= maxTokens
      ? num
      : Math.round(num * CODEX_CONTEXT_UNIT)
  return Number.isSafeInteger(tokens) && tokens >= Math.min(CODEX_CONTEXT_MIN, maxTokens) && tokens <= maxTokens ? tokens : undefined
}

export function nextOpenAICodexOverrides(
  currentValue: Readonly<Record<string, unknown>> | undefined,
  baseValue: Readonly<Record<string, unknown>> | undefined,
  modelId: string,
  tokens: number | undefined,
): Record<string, number | null> | undefined {
  const next: Record<string, number | null> = {}
  if (currentValue !== undefined) {
    for (const [id, value] of Object.entries(currentValue)) {
      if (id.length > 0 && id.trim() === id && (value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0))) {
        next[id] = value
      }
    }
  }
  if (tokens !== undefined) {
    next[modelId] = tokens
    return next
  }
  if (typeof baseValue?.[modelId] === 'number') next[modelId] = null
  else delete next[modelId]
  return Object.keys(next).length === 0 ? undefined : next
}

/** Pure client/host-shared type for the Codex activity projection value. */
export type CodexActivity = {
  activity: 'compaction' | 'requesting-model' | 'model-reply'
  startedAt: number
}

/** Client-safe read-only preset catalog and definition types for Harness 0.2.2+. */
export interface PresetCatalogRow {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly isDefault: boolean
}

export interface PresetCatalog {
  readonly presets: readonly PresetCatalogRow[]
  readonly excludedCount: number
}

export interface PresetDefinitionDocument {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly composition: string
}

/** Client-safe current-preset prompt catalog; editable targets have reviewed native contracts. */
export const PRESET_PROMPT_NAMES = ['deployment:persona-prefix', 'deployment:persona-suffix', 'codex:base'] as const
export type PresetPromptName = typeof PRESET_PROMPT_NAMES[number]

export interface PresetPromptOverride {
  readonly name: PresetPromptName
  readonly text: string
}

export type PresetPromptKind = 'section' | 'context' | 'conditional'
export type PresetPromptSource = 'preset' | 'overlay' | 'host'

export interface PresetPromptEntry {
  readonly name: string
  readonly label: string
  readonly text: string
  readonly editable: boolean
  readonly order?: number
  readonly complete?: boolean
  readonly interpolate?: boolean
  readonly reason?: string
  readonly kind?: PresetPromptKind
  readonly source?: PresetPromptSource
  readonly removable?: boolean
}

export interface PresetPromptToolSummary {
  readonly count: number
  readonly schemaChars: number
}

export interface ModelDirectorySnapshot {
  readonly status?: string
  readonly current?: { readonly provider?: string; readonly model?: string } | undefined
}

export interface ModelDirectoryStore {
  subscribe(listener: () => void): () => void
  getSnapshot(): ModelDirectorySnapshot | undefined
}

export interface CodexConnectSnapshot {
  readonly status: string
  readonly writable: boolean
  readonly overrides?: Readonly<Record<string, number | null>> | undefined
  readonly baseOverrides?: Readonly<Record<string, number | null>> | undefined
  readonly nativeCompaction?: boolean | undefined
  readonly searchEnabled?: boolean | undefined
  readonly searchModel?: string | undefined
  readonly imageGenerationEnabled?: boolean | undefined
  readonly imageModelHint?: string | undefined
}

export interface CodexConnectScope {
  getSnapshot(): CodexConnectSnapshot
  subscribe(listener: () => void): () => void
  setModelOverride(modelId: string, tokens: number | undefined): Promise<void>
  setNativeCompaction?(enabled: boolean): Promise<void>
  setSearchEnabled?(enabled: boolean): Promise<void>
  setImageGenerationEnabled?(enabled: boolean): Promise<void>
}

export interface PresetPromptCatalog {
  readonly preset: string
  readonly sections: readonly PresetPromptEntry[]
  readonly toolSummary?: PresetPromptToolSummary
}
