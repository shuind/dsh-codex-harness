/** Host-side update checker: npm dist-tags first, GitHub Releases fallback. */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CODEX_HARNESS_GITHUB_LATEST_RELEASE_URL,
  CODEX_HARNESS_NPM_METADATA_URL,
  CODEX_HARNESS_PACKAGE_NAME,
  compareHarnessVersions,
  harnessReleaseUrl,
  normalizeHarnessVersion,
  parseHarnessVersion,
} from '../contracts/update.ts'
import type { HarnessUpdateResult } from '../contracts/update.ts'

export const CODEX_HARNESS_UPDATE_TIMEOUT_MS = 8_000
export const CODEX_HARNESS_UPDATE_MAX_BYTES = 64 * 1024

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const MAX_ROOT_WALK_DEPTH = 6

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>

export interface HarnessUpdateCheckOptions {
  currentVersion?: string
  fetchImpl?: FetchImpl
  timeoutMs?: number
}

type SourceLookup =
  | { ok: true; latestVersion: string }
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
    return { ok: true, latestVersion }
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
    return { ok: true, latestVersion: normalizeHarnessVersion(tag) }
  } catch (error: unknown) {
    return {
      ok: false,
      reason: error instanceof SyntaxError || error instanceof RangeError ? 'invalid-registry-response' : 'registry-unavailable',
    }
  }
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
  if (npmResult.ok) {
    latestVersion = npmResult.latestVersion
  } else {
    const githubResult = await lookupGitHubLatest(fetchImpl, timeoutMs)
    if (!githubResult.ok) {
      const reason = githubResult.reason === 'invalid-registry-response' || npmResult.reason === 'invalid-registry-response'
        ? 'invalid-registry-response'
        : 'registry-unavailable'
      return { status: 'unavailable', currentVersion, reason }
    }
    latestVersion = githubResult.latestVersion
  }

  if (compareHarnessVersions(latestVersion, currentVersion) <= 0) {
    return { status: 'up-to-date', currentVersion, latestVersion: currentVersion }
  }
  return {
    status: 'update-available',
    currentVersion,
    latestVersion,
    releaseUrl: harnessReleaseUrl(latestVersion),
  }
}
