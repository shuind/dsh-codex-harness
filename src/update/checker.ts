/** Host-side update checker: npm dist-tags first, GitHub Releases fallback, with DSH compatibility check. */

import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CODEX_HARNESS_GITHUB_LATEST_RELEASE_URL,
  CODEX_HARNESS_NPM_METADATA_URL,
  CODEX_HARNESS_PACKAGE_NAME,
  compareHarnessVersions,
  harnessGitHubRawPackageUrl,
  harnessNpmVersionUrl,
  harnessReleaseUrl,
  normalizeHarnessVersion,
  parseHarnessVersion,
  satisfiesHarnessDshRange,
} from '../contracts/update.ts'
import type { HarnessUpdateResult } from '../contracts/update.ts'

export const CODEX_HARNESS_UPDATE_TIMEOUT_MS = 8_000
export const CODEX_HARNESS_UPDATE_MAX_BYTES = 64 * 1024

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const DSH_HOST_VERSION_PACKAGES = ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh'] as const
const DESKTOP_APPLICATION_ROOTS = ['app.asar.unpacked', 'app.asar', 'app'] as const
const MAX_ROOT_WALK_DEPTH = 6

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>

export interface HarnessUpdateCheckOptions {
  currentVersion?: string
  /** Override detected DSH version, or pass null to skip DSH compatibility lookup. */
  dshVersion?: string | null
  fetchImpl?: FetchImpl
  timeoutMs?: number
}

type SourceLookup =
  | { ok: true; latestVersion: string; source: 'npm' | 'github' }
  | { ok: false; reason: 'registry-unavailable' | 'invalid-registry-response' }

let cachedPackageVersion: string | undefined

export async function readCurrentHarnessVersion(startDir = MODULE_DIR): Promise<string | undefined> {
  if (startDir === MODULE_DIR && cachedPackageVersion !== undefined) return cachedPackageVersion
  let current = startDir
  for (let depth = 0; depth <= MAX_ROOT_WALK_DEPTH; depth += 1) {
    try {
      const raw = await readFile(join(current, 'package.json'), 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>
        if (record['name'] === CODEX_HARNESS_PACKAGE_NAME && typeof record['version'] === 'string' && parseHarnessVersion(record['version']) !== undefined) {
          const normalized = normalizeHarnessVersion(record['version'])
          if (startDir === MODULE_DIR) cachedPackageVersion = normalized
          return normalized
        }
      }
    } catch {
      // Keep walking upward.
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

async function resolveHarnessPluginRoot(startDir = MODULE_DIR): Promise<string> {
  let current = startDir
  for (let depth = 0; depth <= MAX_ROOT_WALK_DEPTH; depth += 1) {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(current, 'package.json'), 'utf8'))
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        && (parsed as Record<string, unknown>)['name'] === CODEX_HARNESS_PACKAGE_NAME) {
        return current
      }
    } catch {
      // Keep walking upward.
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return startDir
}

function dependencyRoots(packageDir: string): string[] {
  const roots = [join(packageDir, 'node_modules')]
  const parent = dirname(packageDir)
  if (basename(parent) === 'node_modules') {
    roots.push(parent)
  } else if (basename(parent).startsWith('@') && basename(dirname(parent)) === 'node_modules') {
    roots.push(dirname(parent))
  }
  return roots
}

function runtimeCandidateManifests(resourcesPath?: string, entryScript?: string): string[] {
  const candidates = new Set<string>()
  const addNodeModules = (baseDir: string): void => {
    for (const pkg of DSH_HOST_VERSION_PACKAGES) {
      candidates.add(join(baseDir, 'node_modules', pkg, 'package.json'))
    }
  }
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    for (const appRoot of DESKTOP_APPLICATION_ROOTS) {
      const base = join(resourcesPath, appRoot)
      addNodeModules(base)
      addNodeModules(join(base, 'dsh'))
    }
  }
  if (typeof entryScript === 'string' && entryScript.length > 0) {
    let current = resolve(dirname(entryScript))
    for (let depth = 0; depth < 8; depth += 1) {
      addNodeModules(current)
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return [...candidates]
}

async function readDshVersionFromManifest(manifestPath: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    if (typeof record['name'] !== 'string'
      || !(DSH_HOST_VERSION_PACKAGES as readonly string[]).includes(record['name'])
      || typeof record['version'] !== 'string') {
      return undefined
    }
    const trimmed = record['version'].trim()
    return parseHarnessVersion(trimmed) !== undefined ? normalizeHarnessVersion(trimmed) : undefined
  } catch {
    return undefined
  }
}

export async function readInstalledDshVersion(
  packageDir?: string,
  runtimePaths?: { resourcesPath?: string; entryScript?: string },
): Promise<string | undefined> {
  const rootDir = packageDir ?? await resolveHarnessPluginRoot()
  for (const root of dependencyRoots(rootDir)) {
    for (const pkg of DSH_HOST_VERSION_PACKAGES) {
      const version = await readDshVersionFromManifest(join(root, pkg, 'package.json'))
      if (version !== undefined) return version
    }
  }
  if (packageDir !== undefined && runtimePaths === undefined) return undefined
  if (runtimePaths === undefined) {
    try {
      const req = createRequire(import.meta.url)
      for (const pkg of DSH_HOST_VERSION_PACKAGES) {
        try {
          const version = await readDshVersionFromManifest(req.resolve(`${pkg}/package.json`))
          if (version !== undefined) return version
        } catch {
          continue
        }
      }
    } catch {
      // Fall through to runtime directory candidates.
    }
  }
  const resourcesPath = runtimePaths !== undefined
    ? runtimePaths.resourcesPath
    : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const entryScript = runtimePaths !== undefined ? runtimePaths.entryScript : process.argv[1]
  for (const manifestPath of runtimeCandidateManifests(resourcesPath, entryScript)) {
    const version = await readDshVersionFromManifest(manifestPath)
    if (version !== undefined) return version
  }
  return undefined
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) {
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new RangeError('update response too large')
    return text
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  let total = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new RangeError('update response too large')
      }
      chunks.push(decoder.decode(next.value, { stream: true }))
    }
    chunks.push(decoder.decode())
    return chunks.join('')
  } finally {
    reader.releaseLock()
  }
}

async function fetchBounded(
  fetchImpl: FetchImpl,
  url: string,
  timeoutMs: number,
  headers: Record<string, string>,
): Promise<{ response: Response; text: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort(new Error('update request timed out')) }, timeoutMs)
  try {
    const response = await fetchImpl(url, { headers, signal: controller.signal })
    const text = await readBoundedText(response, CODEX_HARNESS_UPDATE_MAX_BYTES)
    return { response, text }
  } finally {
    clearTimeout(timer)
  }
}

function registryCandidates(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
  const record = value as Record<string, unknown>
  const tags = record['dist-tags'] ?? record
  if (typeof tags !== 'object' || tags === null || Array.isArray(tags)) return []
  return ['latest', 'alpha']
    .map(tag => (tags as Record<string, unknown>)[tag])
    .filter((candidate): candidate is string => typeof candidate === 'string' && parseHarnessVersion(candidate) !== undefined)
    .map(normalizeHarnessVersion)
}

async function lookupNpmLatest(fetchImpl: FetchImpl, timeoutMs: number): Promise<SourceLookup> {
  try {
    const { response, text } = await fetchBounded(fetchImpl, CODEX_HARNESS_NPM_METADATA_URL, timeoutMs, { accept: 'application/json' })
    if (!response.ok) return { ok: false, reason: 'registry-unavailable' }
    const candidates = registryCandidates(JSON.parse(text) as unknown)
    if (candidates.length === 0) return { ok: false, reason: 'invalid-registry-response' }
    const latestVersion = candidates.reduce((best, item) => compareHarnessVersions(item, best) > 0 ? item : best)
    return { ok: true, latestVersion, source: 'npm' }
  } catch (error: unknown) {
    return {
      ok: false,
      reason: error instanceof SyntaxError || error instanceof RangeError ? 'invalid-registry-response' : 'registry-unavailable',
    }
  }
}

async function lookupGitHubLatest(fetchImpl: FetchImpl, timeoutMs: number): Promise<SourceLookup> {
  try {
    const { response, text } = await fetchBounded(
      fetchImpl,
      CODEX_HARNESS_GITHUB_LATEST_RELEASE_URL,
      timeoutMs,
      { accept: 'application/vnd.github+json' },
    )
    if (!response.ok) return { ok: false, reason: 'registry-unavailable' }
    const value = JSON.parse(text) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { ok: false, reason: 'invalid-registry-response' }
    }
    const tag = (value as Record<string, unknown>)['tag_name']
    if (typeof tag !== 'string' || parseHarnessVersion(tag) === undefined) {
      return { ok: false, reason: 'invalid-registry-response' }
    }
    return { ok: true, latestVersion: normalizeHarnessVersion(tag), source: 'github' }
  } catch (error: unknown) {
    return {
      ok: false,
      reason: error instanceof SyntaxError || error instanceof RangeError ? 'invalid-registry-response' : 'registry-unavailable',
    }
  }
}

function extractRequiredDshRange(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const engines = (value as Record<string, unknown>)['engines']
  if (typeof engines !== 'object' || engines === null || Array.isArray(engines)) return undefined
  const range = (engines as Record<string, unknown>)['dsh']
  if (typeof range !== 'string') return undefined
  const trimmed = range.trim()
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined
}

async function fetchRequiredDshFromUrl(
  fetchImpl: FetchImpl,
  url: string,
  timeoutMs: number,
): Promise<string | undefined> {
  try {
    const { response, text } = await fetchBounded(fetchImpl, url, timeoutMs, { accept: 'application/json' })
    if (!response.ok) return undefined
    return extractRequiredDshRange(JSON.parse(text) as unknown)
  } catch {
    return undefined
  }
}

async function lookupRequiredDshRange(
  fetchImpl: FetchImpl,
  version: string,
  source: 'npm' | 'github',
  timeoutMs: number,
): Promise<string | undefined> {
  if (source === 'npm') {
    const fromNpm = await fetchRequiredDshFromUrl(fetchImpl, harnessNpmVersionUrl(version), timeoutMs)
    if (fromNpm !== undefined) return fromNpm
  }
  return fetchRequiredDshFromUrl(fetchImpl, harnessGitHubRawPackageUrl(version), timeoutMs)
}

export async function checkForHarnessUpdate(options: HarnessUpdateCheckOptions = {}): Promise<HarnessUpdateResult> {
  const rawCurrent = options.currentVersion ?? await readCurrentHarnessVersion()
  if (rawCurrent === undefined || parseHarnessVersion(rawCurrent) === undefined) {
    return { status: 'unavailable', currentVersion: rawCurrent ?? '0.0.0', reason: 'invalid-current-version' }
  }
  const currentVersion = normalizeHarnessVersion(rawCurrent)
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? CODEX_HARNESS_UPDATE_TIMEOUT_MS

  const npmResult = await lookupNpmLatest(fetchImpl, timeoutMs)
  let latestVersion: string
  let source: 'npm' | 'github'
  if (npmResult.ok) {
    latestVersion = npmResult.latestVersion
    source = npmResult.source
  } else {
    const githubResult = await lookupGitHubLatest(fetchImpl, timeoutMs)
    if (!githubResult.ok) {
      const reason = githubResult.reason === 'invalid-registry-response' || npmResult.reason === 'invalid-registry-response'
        ? 'invalid-registry-response'
        : 'registry-unavailable'
      return { status: 'unavailable', currentVersion, reason }
    }
    latestVersion = githubResult.latestVersion
    source = githubResult.source
  }

  if (compareHarnessVersions(latestVersion, currentVersion) <= 0) {
    return { status: 'up-to-date', currentVersion, latestVersion: currentVersion }
  }
  const baseResult = {
    status: 'update-available' as const,
    currentVersion,
    latestVersion,
    releaseUrl: harnessReleaseUrl(latestVersion),
  }
  const rawDshVersion = options.dshVersion === undefined ? await readInstalledDshVersion() : options.dshVersion
  if (rawDshVersion === null) return baseResult
  const requiredDsh = await lookupRequiredDshRange(fetchImpl, latestVersion, source, timeoutMs)
  if (requiredDsh === undefined) return baseResult
  if (typeof rawDshVersion !== 'string' || parseHarnessVersion(rawDshVersion) === undefined) {
    return { ...baseResult, requiredDsh }
  }
  const dshVersion = normalizeHarnessVersion(rawDshVersion)
  const dshCompatible = satisfiesHarnessDshRange(dshVersion, requiredDsh)
  if (dshCompatible === undefined) return { ...baseResult, requiredDsh }
  return { ...baseResult, dshVersion, requiredDsh, dshCompatible }
}
