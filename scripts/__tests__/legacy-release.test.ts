import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'

import { resolveToolsForTarget, TOOLS } from '../download-binaries'
import {
  getExpectedLegacyArtifacts,
  getLegacyReleaseTargets,
  mergeLegacyMacManifests,
  selectLegacyReleaseUpload
} from '../release/legacy-artifacts'
import { getToolCacheInfo } from '../release/prepare-tools'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeDistFixture(files: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'legacy-release-'))
  tempRoots.push(dir)
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content)
  }
  return dir
}

function manifestEntry(dir: string, fileName: string) {
  const buf = readFileSync(path.join(dir, fileName))
  return { url: fileName, sha512: createHash('sha512').update(buf).digest('base64'), size: buf.length }
}

describe('legacy release target matrix', () => {
  it('selects win7 and mac12 targets without adding legacy jobs for linux', () => {
    expect(getLegacyReleaseTargets('all').map((t) => `${t.legacyTarget}-${t.arch}`)).toEqual([
      'win7-x64',
      'mac12-x64',
      'mac12-arm64'
    ])
    expect(getLegacyReleaseTargets('windows').map((t) => `${t.legacyTarget}-${t.arch}`)).toEqual(['win7-x64'])
    expect(getLegacyReleaseTargets('mac').map((t) => `${t.legacyTarget}-${t.arch}`)).toEqual([
      'mac12-x64',
      'mac12-arm64'
    ])
    expect(getLegacyReleaseTargets('linux')).toEqual([])
    expect(() => getLegacyReleaseTargets('solaris')).toThrow('Unsupported release platform')
  })
})

describe('legacy release artifact selection and manifests', () => {
  it('stages win7 artifacts into an isolated latest-win7/beta-win7 manifest namespace', async () => {
    for (const [tag, expectedManifest] of [
      ['v2.2.6', 'latest-win7.yml'],
      ['v2.2.6-beta.1', 'beta-win7.yml']
    ] as const) {
      const version = tag.slice(1)
      const setup = `Cherry-Studio-${version}-win-x64-win7-setup.exe`
      const portable = `Cherry-Studio-${version}-win-x64-win7-portable.exe`
      const blockmap = `${setup}.blockmap`
      const dir = makeDistFixture({
        [setup]: `setup-${version}`,
        [portable]: `portable-${version}`,
        [blockmap]: 'blockmap-bytes'
      })
      const sourceManifest = tag.includes('-') ? 'beta.yml' : 'latest.yml'
      const entry = manifestEntry(dir, setup)
      writeFileSync(
        path.join(dir, sourceManifest),
        stringify({ version, files: [entry], path: entry.url, sha512: entry.sha512 })
      )

      const staged = await selectLegacyReleaseUpload({
        legacyTarget: 'win7',
        tag,
        architecture: 'x64',
        distDirectory: dir
      })
      expect(staged).toEqual({
        [`legacy/win7/${setup}`]: path.join(dir, setup),
        [`legacy/win7/${portable}`]: path.join(dir, portable),
        [`legacy/win7/${blockmap}`]: path.join(dir, blockmap),
        [`legacy/win7/${expectedManifest}`]: path.join(dir, sourceManifest)
      })
    }
  })

  it('rejects tampered win7 installers whose SHA-512 disagrees with latest.yml', async () => {
    const version = '2.2.6'
    const setup = `Cherry-Studio-${version}-win-x64-win7-setup.exe`
    const portable = `Cherry-Studio-${version}-win-x64-win7-portable.exe`
    const dir = makeDistFixture({ [setup]: 'original', [portable]: 'portable' })
    const entry = manifestEntry(dir, setup)
    writeFileSync(
      path.join(dir, 'latest.yml'),
      stringify({ version, files: [entry], path: entry.url, sha512: entry.sha512 })
    )
    writeFileSync(path.join(dir, setup), 'tampered')

    await expect(
      selectLegacyReleaseUpload({ legacyTarget: 'win7', tag: 'v2.2.6', architecture: 'x64', distDirectory: dir })
    ).rejects.toThrow('Update manifest checksum mismatch')
  })

  it('merges mac12 architecture fragments into latest-mac12.yml (both dual-arch and partial runs)', async () => {
    const version = '2.2.6'
    const x64Meta = getExpectedLegacyArtifacts({ legacyTarget: 'mac12', version, architecture: 'x64' })
    const armMeta = getExpectedLegacyArtifacts({ legacyTarget: 'mac12', version, architecture: 'arm64' })

    const x64Manifest = stringify({
      version,
      files: [{ url: x64Meta.manifestUrls[0], sha512: 'x64-sha', size: 100 }],
      path: x64Meta.manifestUrls[0],
      sha512: 'x64-sha'
    })
    const armManifest = stringify({
      version,
      files: [{ url: armMeta.manifestUrls[0], sha512: 'arm-sha', size: 200 }],
      path: armMeta.manifestUrls[0],
      sha512: 'arm-sha'
    })

    const dual = mergeLegacyMacManifests({ version, manifests: [armManifest, x64Manifest] })
    expect(dual.file).toBe('latest-mac12.yml')
    const parsedDual = parse(dual.contents)
    expect(parsedDual.files.map((f: { url: string }) => f.url)).toEqual([
      x64Meta.manifestUrls[0],
      armMeta.manifestUrls[0]
    ])

    const single = mergeLegacyMacManifests({ version, manifests: [armManifest] })
    expect(parse(single.contents).files.map((f: { url: string }) => f.url)).toEqual([armMeta.manifestUrls[0]])

    expect(() =>
      mergeLegacyMacManifests({
        version,
        manifests: [stringify({ version: '9.9.9', files: [{ url: x64Meta.manifestUrls[0], sha512: 'x', size: 1 }] })]
      })
    ).toThrow('version mismatch')
  })
})

describe('legacy release tool cache & workflow wiring', () => {
  it('isolates Win7 tool caches and matches Win7-only tool set without altering modern cache keys', () => {
    const modern = getToolCacheInfo('windows', 'all', '/runner-cache')
    const win7 = getToolCacheInfo('windows', 'x64', '/runner-cache', { win7: true })
    expect(win7.prefix).toContain('-win7-')
    expect(win7.root).toContain('windows-x64-win7')
    expect(win7.key).not.toBe(modern.key)
    expect(resolveToolsForTarget({ win7: true }).map((t: { name: string }) => t.name)).toEqual(['rg', 'mingit'])
    expect(resolveToolsForTarget({ win7: false })).toBe(TOOLS)
  })

  it('wires release-legacy and publish-legacy non-blockingly and retires sync-legacy-os.yml', () => {
    const workflowRoot = path.resolve(import.meta.dirname, '../../.github/workflows')
    expect(existsSync(path.join(workflowRoot, 'sync-legacy-os.yml'))).toBe(false)

    const release = parse(readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    expect(release.jobs.prepare.outputs).toHaveProperty('legacy-targets')
    expect(release.jobs['release-legacy'].needs).toEqual(['prepare', 'bundle'])
    expect(release.jobs['publish-legacy'].needs).toEqual(['prepare', 'finalize-build', 'release-legacy'])
    // Legacy builds must never block mainline draft assembly, approval, or publication.
    expect(release.jobs['finalize-build'].needs).toEqual(['prepare', 'release'])
    expect(release.jobs.approve.needs).toEqual(['prepare', 'finalize-build'])
    expect(release.jobs.publish.needs).toEqual(['prepare', 'finalize-build', 'approve'])

    const legacyTarget = parse(readFileSync(path.join(workflowRoot, 'release-legacy-target.yml'), 'utf8'))
    expect(legacyTarget.jobs.package.permissions.contents).toBe('read')
    const restoreStep = legacyTarget.jobs.package.steps.find(
      (step: { name?: string }) => step.name === 'Restore node_modules after legacy pack'
    )
    expect(restoreStep).toMatchObject({ if: 'always()' })
  })
})
