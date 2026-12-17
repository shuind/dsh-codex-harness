/** Node-free update constants, SemVer helpers, and browser update store for Codex Harness. */

declare const __CODEX_HARNESS_VERSION__: string | undefined

export const CODEX_HARNESS_PACKAGE_NAME = '@shuind/dsh-codex-harness'
export const CODEX_HARNESS_REPO_URL = 'https://github.com/shuind/dsh-codex-harness'
export const CODEX_HARNESS_RELEASES_URL = 'https://github.com/shuind/dsh-codex-harness/releases'
export const CODEX_HARNESS_NPM_METADATA_URL = `https://registry.npmjs.org/-/package/${CODEX_HARNESS_PACKAGE_NAME}/dist-tags`
export const CODEX_HARNESS_NPM_VERSION_METADATA_BASE = `https://registry.npmjs.org/${CODEX_HARNESS_PACKAGE_NAME}/`
export const CODEX_HARNESS_GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/shuind/dsh-codex-harness/releases/latest'
export const CODEX_HARNESS_GITHUB_RAW_PACKAGE_URL_BASE = 'https://raw.githubusercontent.com/shuind/dsh-codex-harness/v'
export const CODEX_HARNESS_RELEASE_TAG_BASE = 'https://github.com/shuind/dsh-codex-harness/releases/tag/v'

const MAX_DSH_RANGE_LENGTH = 256

export const CODEX_CONNECT_PACKAGE_NAME = '@shuind/dsh-codex-connect'
export const CODEX_CONNECT_REPO_URL = 'https://github.com/shuind/dsh-codex-connect'

export const CODEX_HARNESS_UPDATE_CACHE_KEY = '@shuind/dsh-codex-harness:update-check'
export const CODEX_HARNESS_UPDATE_DISMISSED_KEY = '@shuind/dsh-codex-harness:update-seen'
export const CODEX_HARNESS_UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1_000
export const CODEX_HARNESS_UPDATE_RECHECK_MS = 5 * 60 * 1_000

export type HarnessUpdateResult =
  | {
      status: 'up-to-date'
      currentVersion: string
      latestVersion: string
    }
  | {
      status: 'update-available'
      currentVersion: string
      latestVersion: string
      releaseUrl: string
      dshVersion?: string
      requiredDsh?: string
      dshCompatible?: boolean
    }
  | {
      status: 'unavailable'
      currentVersion: string
      reason: 'invalid-current-version' | 'registry-unavailable' | 'invalid-registry-response'
    }

export interface HarnessUpdateSnapshot {
  readonly status: 'idle' | 'checking' | HarnessUpdateResult['status']
  readonly currentVersion?: string
  readonly checkedAt?: number
  readonly latestVersion?: string
  readonly releaseUrl?: string
  readonly dshVersion?: string
  readonly requiredDsh?: string
  readonly dshCompatible?: boolean
  readonly dismissedNotice?: string
}

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: Array<number | string>
}

export function normalizeHarnessVersion(raw: string): string {
  return raw.startsWith('v') ? raw.slice(1) : raw
}

export function harnessReleaseUrl(version: string): string {
  return `${CODEX_HARNESS_RELEASE_TAG_BASE}${normalizeHarnessVersion(version)}`
}

export function harnessNpmVersionUrl(version: string): string {
  return `${CODEX_HARNESS_NPM_VERSION_METADATA_BASE}${encodeURIComponent(normalizeHarnessVersion(version))}`
}

export function harnessGitHubRawPackageUrl(version: string): string {
  return `${CODEX_HARNESS_GITHUB_RAW_PACKAGE_URL_BASE}${encodeURIComponent(normalizeHarnessVersion(version))}/package.json`
}

export function parseHarnessVersion(raw: string): ParsedVersion | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = normalizeHarnessVersion(raw.trim())
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(normalized)
  if (match === null) return undefined
  const rawPrerelease = match[4] === undefined ? [] : match[4].split('.')
  if (rawPrerelease.some(part => /^\d+$/u.test(part) && !/^(0|[1-9]\d*)$/u.test(part))) return undefined
  const prerelease = rawPrerelease.map(part => /^(0|[1-9]\d*)$/u.test(part) ? Number(part) : part)
  if (prerelease.some(part => typeof part === 'number' && !Number.isSafeInteger(part))) return undefined
  const parsed = { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease }
  return [parsed.major, parsed.minor, parsed.patch].every(Number.isSafeInteger) ? parsed : undefined
}

function compareIdentifiers(left: number | string, right: number | string): number {
  if (typeof left === 'number' && typeof right === 'number') return left < right ? -1 : left > right ? 1 : 0
  if (typeof left === 'number') return -1
  if (typeof right === 'number') return 1
  return left < right ? -1 : left > right ? 1 : 0
}

export function compareHarnessVersions(left: string, right: string): number {
  const a = parseHarnessVersion(left)
  const b = parseHarnessVersion(right)
  if (a === undefined || b === undefined) throw new TypeError('invalid Codex Harness version')
  for (const [aPart, bPart] of [[a.major, b.major], [a.minor, b.minor], [a.patch, b.patch]] as const) {
    if (aPart !== bPart) return aPart < bPart ? -1 : 1
  }
  if (a.prerelease.length === 0 && b.prerelease.length !== 0) return 1
  if (a.prerelease.length !== 0 && b.prerelease.length === 0) return -1
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i += 1) {
    const aPart = a.prerelease[i]
    const bPart = b.prerelease[i]
    if (aPart === undefined) return -1
    if (bPart === undefined) return 1
    const cmp = compareIdentifiers(aPart, bPart)
    if (cmp !== 0) return cmp
  }
  return 0
}

function matchComparator(dshVersion: string, token: string): boolean | undefined {
  const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/u.exec(token)
  if (match === null) return undefined
  const operator = match[1] ?? '='
  const rawTarget = match[2] ?? ''
  const target = parseHarnessVersion(rawTarget)
  if (target === undefined) return undefined
  const normalizedTarget = normalizeHarnessVersion(rawTarget)
  if (operator === '=') return compareHarnessVersions(dshVersion, normalizedTarget) === 0
  if (operator === '>=') return compareHarnessVersions(dshVersion, normalizedTarget) >= 0
  if (operator === '<=') return compareHarnessVersions(dshVersion, normalizedTarget) <= 0
  if (operator === '>') return compareHarnessVersions(dshVersion, normalizedTarget) > 0
  if (operator === '<') {
    const ceiling = target.prerelease.length === 0 ? `${target.major}.${target.minor}.${target.patch}-0` : normalizedTarget
    return compareHarnessVersions(dshVersion, ceiling) < 0
  }
  if (operator === '^') {
    if (compareHarnessVersions(dshVersion, normalizedTarget) < 0) return false
    const ceiling = target.major > 0
      ? `${target.major + 1}.0.0-0`
      : target.minor > 0
        ? `0.${target.minor + 1}.0-0`
        : `0.0.${target.patch + 1}-0`
    return compareHarnessVersions(dshVersion, ceiling) < 0
  }
  if (operator === '~') {
    if (compareHarnessVersions(dshVersion, normalizedTarget) < 0) return false
    return compareHarnessVersions(dshVersion, `${target.major}.${target.minor + 1}.0-0`) < 0
  }
  return undefined
}

export function satisfiesHarnessDshRange(dshVersion: string, range: string): boolean | undefined {
  if (parseHarnessVersion(dshVersion) === undefined) return undefined
  const trimmed = range.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_DSH_RANGE_LENGTH) return undefined
  const normalizedDsh = normalizeHarnessVersion(dshVersion)
  const clauses = trimmed.split('||').map(part => part.trim())
  if (clauses.some(clause => clause.length === 0)) return undefined
  let matched = false
  for (const clause of clauses) {
    const tokens = clause.split(/\s+/u).filter(Boolean)
    if (tokens.length === 0) return undefined
    let clauseMatches = true
    for (const token of tokens) {
      const result = matchComparator(normalizedDsh, token)
      if (result === undefined) return undefined
      if (!result) clauseMatches = false
    }
    if (clauseMatches) matched = true
  }
  return matched
}

export function formatHarnessDshRange(range: string): string {
  const trimmed = range.trim()
  const bounds = /^>=\s*(\S+)\s+<=\s*(\S+)$/u.exec(trimmed)
  if (bounds !== null) {
    return bounds[1] === bounds[2] ? bounds[1]! : `${bounds[1]}–${bounds[2]}`
  }
  return trimmed
}

export function parseHarnessUpdateResult(value: unknown): HarnessUpdateResult | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const currentVersion = record['currentVersion']
  if (typeof currentVersion !== 'string' || parseHarnessVersion(currentVersion) === undefined) return undefined
  if (record['status'] === 'unavailable') {
    const reason = record['reason']
    return reason === 'invalid-current-version' || reason === 'registry-unavailable' || reason === 'invalid-registry-response'
      ? { status: 'unavailable', currentVersion: normalizeHarnessVersion(currentVersion), reason }
      : undefined
  }
  const latestVersion = record['latestVersion']
  if (typeof latestVersion !== 'string' || parseHarnessVersion(latestVersion) === undefined) return undefined
  const normalizedCurrent = normalizeHarnessVersion(currentVersion)
  const normalizedLatest = normalizeHarnessVersion(latestVersion)
  if (record['status'] === 'up-to-date') {
    return { status: 'up-to-date', currentVersion: normalizedCurrent, latestVersion: normalizedLatest }
  }
  if (record['status'] !== 'update-available' || compareHarnessVersions(normalizedLatest, normalizedCurrent) <= 0) return undefined
  const expectedUrl = harnessReleaseUrl(normalizedLatest)
  if (record['releaseUrl'] !== expectedUrl) return undefined
  const dshVersion = record['dshVersion']
  const requiredDsh = record['requiredDsh']
  const dshCompatible = record['dshCompatible']
  if (requiredDsh === undefined) {
    if (dshVersion !== undefined || dshCompatible !== undefined) return undefined
    return { status: 'update-available', currentVersion: normalizedCurrent, latestVersion: normalizedLatest, releaseUrl: expectedUrl }
  }
  if (typeof requiredDsh !== 'string' || requiredDsh.trim().length === 0 || requiredDsh.length > MAX_DSH_RANGE_LENGTH) return undefined
  const trimmedRequired = requiredDsh.trim()
  if (dshVersion === undefined && dshCompatible === undefined) {
    return { status: 'update-available', currentVersion: normalizedCurrent, latestVersion: normalizedLatest, releaseUrl: expectedUrl, requiredDsh: trimmedRequired }
  }
  if (typeof dshVersion !== 'string' || parseHarnessVersion(dshVersion) === undefined) return undefined
  if (typeof dshCompatible !== 'boolean') return undefined
  return {
    status: 'update-available',
    currentVersion: normalizedCurrent,
    latestVersion: normalizedLatest,
    releaseUrl: expectedUrl,
    dshVersion: normalizeHarnessVersion(dshVersion),
    requiredDsh: trimmedRequired,
    dshCompatible,
  }
}

export function bundledHarnessVersion(): string | undefined {
  try {
    return typeof __CODEX_HARNESS_VERSION__ === 'string' && parseHarnessVersion(__CODEX_HARNESS_VERSION__) !== undefined
      ? normalizeHarnessVersion(__CODEX_HARNESS_VERSION__)
      : undefined
  } catch {
    return undefined
  }
}

export function harnessUpdateNoticeKey(snapshot: HarnessUpdateSnapshot): string | undefined {
  if (snapshot.status !== 'update-available' || !snapshot.currentVersion || !snapshot.latestVersion) return undefined
  return `${snapshot.currentVersion}:${snapshot.latestVersion}`
}

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export class HarnessUpdateStore {
  private snapshot: HarnessUpdateSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly shownInSession = new Set<string>()
  private dismissedInSession: string | undefined
  private inFlight = false
  private disposed = false
  private recheckTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly fetchUpdate: () => Promise<HarnessUpdateResult | undefined>,
    private readonly initialVersion: string | undefined = bundledHarnessVersion(),
  ) {
    this.snapshot = {
      status: 'idle',
      ...(initialVersion === undefined ? {} : { currentVersion: initialVersion }),
    }
  }

  getSnapshot = (): HarnessUpdateSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private setSnapshot(next: HarnessUpdateSnapshot): void {
    if (this.disposed) return
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
  }

  private effectiveDismissed(): string | undefined {
    if (this.dismissedInSession !== undefined) return this.dismissedInSession
    try {
      const stored = browserStorage()?.getItem(CODEX_HARNESS_UPDATE_DISMISSED_KEY)
      if (!stored) return undefined
      return this.shownInSession.has(stored) ? undefined : stored
    } catch {
      return undefined
    }
  }

  private readCached(): { result: HarnessUpdateResult; checkedAt: number } | undefined {
    try {
      const raw = browserStorage()?.getItem(CODEX_HARNESS_UPDATE_CACHE_KEY)
      if (!raw) return undefined
      const parsed = JSON.parse(raw) as { checkedAt?: unknown; result?: unknown }
      if (typeof parsed.checkedAt !== 'number' || !Number.isSafeInteger(parsed.checkedAt)) return undefined
      const now = Date.now()
      if (parsed.checkedAt > now || now - parsed.checkedAt > CODEX_HARNESS_UPDATE_CACHE_TTL_MS) return undefined
      const result = parseHarnessUpdateResult(parsed.result)
      if (result === undefined || result.status === 'unavailable') return undefined
      if (this.initialVersion !== undefined && result.currentVersion !== this.initialVersion) return undefined
      return { result, checkedAt: parsed.checkedAt }
    } catch {
      return undefined
    }
  }

  private writeCached(result: HarnessUpdateResult, checkedAt: number): void {
    try {
      if (result.status === 'unavailable') browserStorage()?.removeItem(CODEX_HARNESS_UPDATE_CACHE_KEY)
      else browserStorage()?.setItem(CODEX_HARNESS_UPDATE_CACHE_KEY, JSON.stringify({ checkedAt, result }))
    } catch {
      // Ignore blocked browser storage.
    }
  }

  private toSnapshot(result: HarnessUpdateResult, checkedAt: number): HarnessUpdateSnapshot {
    const dismissedNotice = this.effectiveDismissed()
    return {
      status: result.status,
      currentVersion: result.currentVersion,
      checkedAt,
      ...(result.status === 'up-to-date' || result.status === 'update-available' ? { latestVersion: result.latestVersion } : {}),
      ...(result.status === 'update-available' ? {
        releaseUrl: result.releaseUrl,
        ...(result.dshVersion === undefined ? {} : { dshVersion: result.dshVersion }),
        ...(result.requiredDsh === undefined ? {} : { requiredDsh: result.requiredDsh }),
        ...(result.dshCompatible === undefined ? {} : { dshCompatible: result.dshCompatible }),
      } : {}),
      ...(dismissedNotice === undefined ? {} : { dismissedNotice }),
    }
  }

  async refresh(force = false): Promise<void> {
    if (this.disposed || this.inFlight) return
    clearTimeout(this.recheckTimer)
    this.recheckTimer = undefined
    this.inFlight = true
    const dismissedNotice = this.effectiveDismissed()
    this.setSnapshot({
      status: 'checking',
      ...(this.snapshot.currentVersion === undefined ? {} : { currentVersion: this.snapshot.currentVersion }),
      ...(dismissedNotice === undefined ? {} : { dismissedNotice }),
    })
    try {
      if (!force) {
        const cached = this.readCached()
        if (cached !== undefined) {
          this.setSnapshot(this.toSnapshot(cached.result, cached.checkedAt))
          return
        }
      }
      const raw = await this.fetchUpdate()
      if (this.disposed) return
      const valid = parseHarnessUpdateResult(raw)
      if (valid !== undefined) {
        const checkedAt = Date.now()
        this.writeCached(valid, checkedAt)
        this.setSnapshot(this.toSnapshot(valid, checkedAt))
        if (valid.status === 'unavailable') {
          this.recheckTimer = setTimeout(() => { void this.refresh(true) }, CODEX_HARNESS_UPDATE_RECHECK_MS)
        }
        return
      }
      const fallbackVersion = this.snapshot.currentVersion ?? this.initialVersion
      this.setSnapshot({
        status: 'unavailable',
        ...(fallbackVersion === undefined ? {} : { currentVersion: fallbackVersion }),
        checkedAt: Date.now(),
        ...(dismissedNotice === undefined ? {} : { dismissedNotice }),
      })
    } catch {
      if (this.disposed) return
      const fallbackVersion = this.snapshot.currentVersion ?? this.initialVersion
      this.setSnapshot({
        status: 'unavailable',
        ...(fallbackVersion === undefined ? {} : { currentVersion: fallbackVersion }),
        checkedAt: Date.now(),
        ...(dismissedNotice === undefined ? {} : { dismissedNotice }),
      })
    } finally {
      this.inFlight = false
    }
  }

  markShown(notice: string): void {
    this.shownInSession.add(notice)
    try {
      browserStorage()?.setItem(CODEX_HARNESS_UPDATE_DISMISSED_KEY, notice)
    } catch {
      // Fall back to in-session tracking.
    }
  }

  dismiss(notice: string): void {
    this.dismissedInSession = notice
    try {
      browserStorage()?.setItem(CODEX_HARNESS_UPDATE_DISMISSED_KEY, notice)
    } catch {
      // Keep in-session dismissal.
    }
    this.setSnapshot({ ...this.snapshot, dismissedNotice: notice })
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.recheckTimer)
    this.recheckTimer = undefined
    this.listeners.clear()
  }
}
