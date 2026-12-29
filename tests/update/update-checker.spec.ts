import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import {
  CODEX_HARNESS_GITHUB_LATEST_RELEASE_URL,
  CODEX_HARNESS_NPM_METADATA_URL,
  compareHarnessVersions,
  formatHarnessDshRange,
  harnessGitHubRawPackageUrl,
  harnessNpmVersionUrl,
  harnessReleaseUrl,
  HarnessUpdateStore,
  parseHarnessUpdateResult,
  parseHarnessVersion,
  satisfiesHarnessDshRange,
} from '../../src/contracts/update.ts'
import { checkForHarnessUpdate, readCurrentHarnessVersion, readInstalledDshVersion } from '../../src/update/checker.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('Codex Harness update checker and store', () => {
  it('parses and compares SemVer versions including prereleases and leading v', () => {
    expect(parseHarnessVersion('v0.3.2')).toEqual({ major: 0, minor: 3, patch: 2, prerelease: [] })
    expect(parseHarnessVersion('0.3.3-alpha.1')).toEqual({ major: 0, minor: 3, patch: 3, prerelease: ['alpha', 1] })
    expect(parseHarnessVersion('not-a-version')).toBeUndefined()
    expect(compareHarnessVersions('0.3.3', '0.3.2')).toBe(1)
    expect(compareHarnessVersions('0.3.3', '0.3.3-alpha.1')).toBe(1)
    expect(compareHarnessVersions('0.3.2', '0.3.2')).toBe(0)
    expect(compareHarnessVersions('0.3.1', '0.3.2')).toBe(-1)
  })

  it('reads current package version from repository package.json', async () => {
    const version = await readCurrentHarnessVersion()
    expect(version).toBeDefined()
    expect(parseHarnessVersion(version!)).toBeDefined()
  })

  it('advertises only verified DSH releases in the package and update banner', async () => {
    const { engines, peerDependencies } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
    expect(formatHarnessDshRange(engines.dsh)).toBe('0.4.0-rc.1–0.4.0-rc.2')
    expect(satisfiesHarnessDshRange('0.4.0-rc.1', engines.dsh)).toBe(true)
    expect(satisfiesHarnessDshRange('0.4.0-rc.2', engines.dsh)).toBe(true)
    expect(satisfiesHarnessDshRange('0.4.0-rc.3', engines.dsh)).toBe(false)
    for (const [name, range] of Object.entries(peerDependencies)) {
      if (name.startsWith('@deepseek-ai/dsh-')) expect(range, name).toBe(engines.dsh)
    }
  })

  it('prefers npm dist-tags and falls back to GitHub latest release', async () => {
    const npmFetch = vi.fn(async (url: string) => {
      if (url === CODEX_HARNESS_NPM_METADATA_URL) return jsonResponse({ latest: '0.3.4' })
      expect(url).toBe(harnessNpmVersionUrl('0.3.4'))
      return jsonResponse({ engines: { dsh: '>=0.3.0-rc.1 <=0.3.0-rc.4' } })
    })
    await expect(checkForHarnessUpdate({ currentVersion: '0.3.2', dshVersion: '0.3.0-rc.4', fetchImpl: npmFetch })).resolves.toEqual({
      status: 'update-available',
      currentVersion: '0.3.2',
      latestVersion: '0.3.4',
      releaseUrl: harnessReleaseUrl('0.3.4'),
      dshVersion: '0.3.0-rc.4',
      requiredDsh: '>=0.3.0-rc.1 <=0.3.0-rc.4',
      dshCompatible: true,
    })

    const fallbackFetch = vi.fn(async (url: string) => {
      if (url === CODEX_HARNESS_NPM_METADATA_URL) return new Response('down', { status: 503 })
      if (url === CODEX_HARNESS_GITHUB_LATEST_RELEASE_URL) return jsonResponse({ tag_name: 'v0.3.5' })
      expect(url).toBe(harnessGitHubRawPackageUrl('0.3.5'))
      return jsonResponse({ engines: { dsh: '>=0.3.0-rc.4 <=0.3.0-rc.4' } })
    })
    await expect(checkForHarnessUpdate({ currentVersion: '0.3.2', dshVersion: '0.3.0-rc.2', fetchImpl: fallbackFetch })).resolves.toEqual({
      status: 'update-available',
      currentVersion: '0.3.2',
      latestVersion: '0.3.5',
      releaseUrl: harnessReleaseUrl('0.3.5'),
      dshVersion: '0.3.0-rc.2',
      requiredDsh: '>=0.3.0-rc.4 <=0.3.0-rc.4',
      dshCompatible: false,
    })

    const skippedFetch = vi.fn(async (url: string) => {
      expect(url).toBe(CODEX_HARNESS_NPM_METADATA_URL)
      return jsonResponse({ latest: '0.3.6' })
    })
    await expect(checkForHarnessUpdate({ currentVersion: '0.3.2', dshVersion: null, fetchImpl: skippedFetch })).resolves.toEqual({
      status: 'update-available',
      currentVersion: '0.3.2',
      latestVersion: '0.3.6',
      releaseUrl: harnessReleaseUrl('0.3.6'),
    })

    const upToDateFetch = vi.fn(async () => jsonResponse({ latest: '0.3.2' }))
    await expect(checkForHarnessUpdate({ currentVersion: '0.3.2', fetchImpl: upToDateFetch })).resolves.toEqual({
      status: 'up-to-date',
      currentVersion: '0.3.2',
      latestVersion: '0.3.2',
    })

    const failingFetch = vi.fn(async () => { throw new Error('offline') })
    await expect(checkForHarnessUpdate({ currentVersion: '0.3.2', fetchImpl: failingFetch })).resolves.toEqual({
      status: 'unavailable',
      currentVersion: '0.3.2',
      reason: 'registry-unavailable',
    })
  })

  it('validates update results and updates store snapshot for settings notices', async () => {
    expect(satisfiesHarnessDshRange('0.3.0-rc.4', '>=0.3.0-rc.1 <=0.3.0-rc.4')).toBe(true)
    expect(satisfiesHarnessDshRange('0.3.0-rc.5', '>=0.3.0-rc.1 <=0.3.0-rc.4')).toBe(false)
    expect(satisfiesHarnessDshRange('0.3.0-rc.5', '>=0.3.0-rc.1 <=0.3.0-rc.5')).toBe(true)
    expect(satisfiesHarnessDshRange('0.3.0-rc.6', '>=0.3.0-rc.1 <=0.3.0-rc.5')).toBe(false)
    expect(satisfiesHarnessDshRange('0.4.0-rc.1', '0.4.0-rc.1')).toBe(true)
    expect(satisfiesHarnessDshRange('0.3.0-rc.5', '0.4.0-rc.1')).toBe(false)
    expect(satisfiesHarnessDshRange('0.4.0-rc.2', '0.4.0-rc.1')).toBe(false)
    expect(formatHarnessDshRange('>=0.3.0-rc.1 <=0.3.0-rc.5')).toBe('0.3.0-rc.1–0.3.0-rc.5')
    expect(formatHarnessDshRange('>=0.3.0-rc.1 <=0.3.0-rc.4')).toBe('0.3.0-rc.1–0.3.0-rc.4')
    expect(formatHarnessDshRange('>=0.3.0-rc.4 <=0.3.0-rc.4')).toBe('0.3.0-rc.4')
    expect(formatHarnessDshRange('>=0.3.0 <0.4.0')).toBe('>=0.3.0 <0.4.0')
    expect(await readInstalledDshVersion()).toBe('0.4.0-rc.2')

    expect(parseHarnessUpdateResult({
      status: 'update-available',
      currentVersion: '0.3.2',
      latestVersion: '0.3.3',
      releaseUrl: 'https://evil.example/fake',
    })).toBeUndefined()
    expect(parseHarnessUpdateResult({
      status: 'update-available',
      currentVersion: '0.3.2',
      latestVersion: '0.3.3',
      releaseUrl: harnessReleaseUrl('0.3.3'),
      dshCompatible: false,
    })).toBeUndefined()

    const store = new HarnessUpdateStore(async () => ({
      status: 'update-available',
      currentVersion: '0.3.2',
      latestVersion: '0.3.3',
      releaseUrl: harnessReleaseUrl('0.3.3'),
      dshVersion: '0.3.0-rc.4',
      requiredDsh: '>=0.3.0-rc.1 <=0.3.0-rc.4',
      dshCompatible: true,
    }), '0.3.2')

    expect(store.getSnapshot().status).toBe('idle')
    await store.refresh(true)
    expect(store.getSnapshot()).toMatchObject({
      status: 'update-available',
      currentVersion: '0.3.2',
      latestVersion: '0.3.3',
      releaseUrl: harnessReleaseUrl('0.3.3'),
      dshVersion: '0.3.0-rc.4',
      requiredDsh: '>=0.3.0-rc.1 <=0.3.0-rc.4',
      dshCompatible: true,
    })
    store.dispose()
  })
})
