import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'

import { mergeMacManifests } from '../release/merge-mac-manifests'
import { selectReleaseUpload } from '../release/select-release-upload'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function artifacts(
  platform: string,
  architecture: string,
  edition = 'global',
  { version = '2.2.1', channel = 'latest' } = {}
) {
  const directory = mkdtempSync(path.join(tmpdir(), 'release-upload-'))
  roots.push(directory)
  const product = edition === 'cn' ? 'Cherry-Studio-CN' : 'Cherry-Studio'
  const editionChannel = edition === 'cn' ? `${channel}-cn` : channel
  const base = `${product}-${version}-${platform}-${architecture}`
  const extensions = platform === 'mac' ? ['zip', 'zip.blockmap', 'dmg'] : ['AppImage', 'deb', 'rpm']
  for (const extension of extensions)
    writeFileSync(path.join(directory, `${base}.${extension}`), `${base}.${extension}`)
  const url = `${base}.${platform === 'mac' ? 'zip' : 'AppImage'}`
  const data = readFileSync(path.join(directory, url))
  const file = { url, sha512: createHash('sha512').update(data).digest('base64'), size: data.length }
  const manifest = `${editionChannel}-${platform}${platform === 'linux' && architecture === 'arm64' ? '-arm64' : ''}.yml`
  const contents = stringify({
    version,
    files: [file],
    path: url,
    sha512: file.sha512,
    releaseNotes: 'Reviewed bilingual release notes'
  })
  writeFileSync(path.join(directory, manifest), contents)
  return { directory, base, manifest, contents }
}

describe('release target uploads', () => {
  it('publishes disjoint macOS architecture manifests', async () => {
    const intel = artifacts('mac', 'x64')
    const arm = artifacts('mac', 'arm64')
    const x64 = await selectReleaseUpload({
      platform: 'mac',
      tag: 'v2.2.1',
      architecture: 'x64',
      distDirectory: intel.directory
    })
    const arm64 = await selectReleaseUpload({
      platform: 'mac',
      tag: 'v2.2.1',
      architecture: 'arm64',
      distDirectory: arm.directory
    })
    expect(Object.keys(x64)).toContain(`global/mac/${intel.manifest.replace('.yml', '-x64.yml')}`)
    expect(Object.keys(arm64)).toContain(`global/mac/${arm.manifest.replace('.yml', '-arm64.yml')}`)
    expect(Object.keys(x64).filter((name) => name in arm64)).toEqual([])
  })

  it('uploads stable release history from only the x64 Linux target', async () => {
    for (const architecture of ['x64', 'arm64']) {
      const target = artifacts('linux', architecture)
      const files = await selectReleaseUpload({
        platform: 'linux',
        tag: 'v2.2.1',
        architecture,
        distDirectory: target.directory
      })
      expect('common/release-history.json' in files).toBe(architecture === 'x64')
      expect(Object.keys(files).filter((name) => !name.startsWith('common/'))).toHaveLength(4)
    }
  })

  it('rejects changed installers before recording an upload inventory', async () => {
    const target = artifacts('mac', 'x64')
    writeFileSync(path.join(target.directory, `${target.base}.zip`), 'corrupted')
    await expect(
      selectReleaseUpload({
        platform: 'mac',
        tag: 'v2.2.1',
        architecture: 'x64',
        distDirectory: target.directory
      })
    ).rejects.toThrow('checksum mismatch')
  })

  it.each(['2.2.0', undefined])('rejects a Linux upload whose manifest version is %s', async (version) => {
    const target = artifacts('linux', 'x64')
    const manifest = parse(target.contents)
    if (version === undefined) delete manifest.version
    else manifest.version = version
    writeFileSync(path.join(target.directory, target.manifest), stringify(manifest))

    await expect(
      selectReleaseUpload({
        platform: 'linux',
        tag: 'v2.2.1',
        architecture: 'x64',
        distDirectory: target.directory
      })
    ).rejects.toThrow('version mismatch')
  })

  it.each([
    ['2.2.1-rc.1', 'rc'],
    ['2.2.1-preview-abcdef0', 'preview-abcdef0']
  ])('accepts the complete prerelease version %s', async (version, channel) => {
    const target = artifacts('linux', 'x64', 'global', { version, channel })
    const upload = await selectReleaseUpload({
      platform: 'linux',
      tag: `v${version}`,
      architecture: 'x64',
      distDirectory: target.directory
    })

    expect(upload[`global/linux/${channel}-linux.yml`]).toBe(path.join(target.directory, target.manifest))
  })

  it('rejects a target with a missing updater blockmap', async () => {
    const target = artifacts('mac', 'x64')
    rmSync(path.join(target.directory, `${target.base}.zip.blockmap`))
    await expect(
      selectReleaseUpload({
        platform: 'mac',
        tag: 'v2.2.1',
        architecture: 'x64',
        distDirectory: target.directory
      })
    ).rejects.toThrow('Missing release artifact')
  })

  it('validates and selects Windows Rust installer, portable, .csbundle, and Ed25519 manifests', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'release-upload-win-'))
    roots.push(directory)
    const version = '2.3.0'

    for (const arch of ['x64', 'arm64']) {
      const base = `Cherry-Studio-${version}-win-${arch}`
      const bundleName = `${base}-update.csbundle`
      const bundleData = Buffer.from(`CSBUNDLE-${arch}`)
      writeFileSync(path.join(directory, `${base}-setup.exe`), `setup-${arch}`)
      writeFileSync(path.join(directory, `${base}-portable.exe`), `portable-${arch}`)
      writeFileSync(path.join(directory, bundleName), bundleData)
      writeFileSync(
        path.join(directory, `latest-win-${arch}-manifest.json`),
        JSON.stringify({
          schemaVersion: 1,
          version,
          arch,
          channel: 'latest',
          bundle: {
            filename: bundleName,
            sha256: createHash('sha256').update(bundleData).digest('hex'),
            size: bundleData.length
          },
          files: [
            {
              path: 'Cherry Studio.exe',
              size: 16,
              sha256: createHash('sha256').update('electron').digest('hex'),
              range: [0, 16]
            }
          ],
          signature: { alg: 'ed25519', keyId: 'k1', sig: Buffer.alloc(64, 0xab).toString('base64') }
        })
      )
    }

    const upload = await selectReleaseUpload({
      platform: 'windows',
      tag: `v${version}`,
      distDirectory: directory
    })

    expect(Object.keys(upload).sort()).toEqual([
      `global/windows/Cherry-Studio-${version}-win-arm64-portable.exe`,
      `global/windows/Cherry-Studio-${version}-win-arm64-setup.exe`,
      `global/windows/Cherry-Studio-${version}-win-arm64-update.csbundle`,
      `global/windows/Cherry-Studio-${version}-win-x64-portable.exe`,
      `global/windows/Cherry-Studio-${version}-win-x64-setup.exe`,
      `global/windows/Cherry-Studio-${version}-win-x64-update.csbundle`,
      'global/windows/latest-win-arm64-manifest.json',
      'global/windows/latest-win-x64-manifest.json'
    ])

    // Tampering with .csbundle must fail checksum verification.
    writeFileSync(path.join(directory, `Cherry-Studio-${version}-win-x64-update.csbundle`), 'corrupted')
    await expect(
      selectReleaseUpload({
        platform: 'windows',
        tag: `v${version}`,
        distDirectory: directory
      })
    ).rejects.toThrow('checksum mismatch')
  })
})

describe('macOS updater manifest aggregation', () => {
  it('retains both architectures, checksums, sizes, and release notes', () => {
    const intel = artifacts('mac', 'x64')
    const arm = artifacts('mac', 'arm64')
    const merged = mergeMacManifests({ version: '2.2.1', manifests: [intel.contents, arm.contents] })
    const update = parse(merged.contents)
    expect(update.files.map(({ url }) => url)).toEqual([`${intel.base}.zip`, `${arm.base}.zip`])
    for (const entry of update.files) {
      const directory = entry.url.includes('-x64.') ? intel.directory : arm.directory
      const bytes = readFileSync(path.join(directory, entry.url))
      expect(entry.sha512).toBe(createHash('sha512').update(bytes).digest('base64'))
      expect(entry.size).toBe(bytes.length)
    }
    expect(update.path).toBe(`${intel.base}.zip`)
    expect(update.sha512).toBe(update.files[0].sha512)
    expect(update.releaseNotes).toBe('Reviewed bilingual release notes')
    expect(merged.file).toBe('latest-mac.yml')
  })

  it('rejects a missing architecture and duplicate or foreign-edition entries', () => {
    const intel = artifacts('mac', 'x64')
    const arm = artifacts('mac', 'arm64')
    expect(() => mergeMacManifests({ version: '2.2.1', manifests: [intel.contents] })).toThrow('Incomplete')
    expect(() => mergeMacManifests({ version: '2.2.1', manifests: [intel.contents, intel.contents] })).toThrow(
      'Unexpected'
    )
    expect(() =>
      mergeMacManifests({ version: '2.2.1', manifests: [intel.contents, artifacts('mac', 'arm64', 'cn').contents] })
    ).toThrow('Unexpected')
    expect(() => mergeMacManifests({ version: '2.2.2', manifests: [intel.contents, arm.contents] })).toThrow(
      'version mismatch'
    )
  })
})
