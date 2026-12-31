import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { FlattenedSign } from 'jose'
import { expect, it } from 'vitest'

import { npmPackage } from '@cherrystudio/agent-plugin-format/archive'

import type { Catalog, Release } from '../package/official/contracts'
import {
  assetUrl,
  capabilityDigest,
  catalogHeader,
  verifyCatalog,
  verifyOfficialRelease
} from '../package/official/trust'
import { packFixture } from './npmFixture'

const catalog = generateKeyPairSync('ed25519')
const development = generateKeyPairSync('ed25519')
const key = catalog.publicKey
const archive = packFixture(
  new Map([
    ['plugin.json', readFileSync('scripts/official-plugins/github.example.json')],
    ['com.cherryai.studio/server/index.mjs', Buffer.from('throw new Error("never import")')]
  ])
)
const { pluginId, version, extension } = archive.manifest
const release: Release = {
  pluginId,
  version,
  sourceSha: 'a'.repeat(40),
  channel: 'stable',
  platform: 'universal',
  engines: extension.engines,
  capabilityDigest: capabilityDigest(archive),
  assetUrl: assetUrl(archive.manifest),
  integrity: archive.integrity,
  tarballLength: archive.bytes.length
}
const current: Catalog = {
  sequence: 5,
  expiresAt: Math.floor(Date.now() / 1000) + 600,
  releases: [release],
  minimumSafeVersions: { [pluginId]: version },
  revocations: []
}
const request = {
  pluginId,
  version,
  channel: 'stable',
  platform: 'linux-x64',
  sdk: '1.0.0',
  cherry: '2.3.0'
} as const
async function sign(text: string, key = catalog.privateKey) {
  const result = await new FlattenedSign(Buffer.from(text)).setProtectedHeader(catalogHeader).sign(key)
  return Buffer.from(JSON.stringify(result))
}
function signed(changes: Partial<Catalog> = {}) {
  return sign(JSON.stringify({ ...current, ...changes }))
}
async function candidate() {
  return { key, request, bytes: archive.bytes, catalog: await signed() }
}

it('derives the registry target from the manifest alone', () => {
  expect(npmPackage(release)).toBe('@cherrystudio/official-github')
  expect(release.assetUrl).toBe(
    `https://registry.npmjs.org/@cherrystudio/official-github/-/official-github-${version}.tgz`
  )
})

it('binds the package to its signed catalog and host engines before execution', async () => {
  const input = await candidate()
  expect((await verifyOfficialRelease(input)).integrity).toBe(release.integrity)
  const bytes = Buffer.from(input.bytes)
  bytes[42] ^= 1
  await expect(verifyOfficialRelease({ ...input, bytes })).rejects.toThrow('integrity')
  await expect(verifyOfficialRelease({ ...input, bytes: bytes.subarray(1) })).rejects.toThrow('length')
  for (const sdk of ['0.9.0', '2.0.0'])
    await expect(verifyOfficialRelease({ ...input, request: { ...request, sdk } })).rejects.toThrow('compatibility')
  for (const change of [
    { channel: 'preview' as const },
    { platform: 'darwin-x64' as const },
    { integrity: 'sha512-invalid' },
    { tarballLength: 100_000_000 },
    { capabilityDigest: '0'.repeat(64) },
    { engines: { ...release.engines, sdk: '*' } },
    { assetUrl: release.assetUrl.replace(version, '9.9.9') }
  ]) {
    const catalog = await signed({ releases: [{ ...release, ...change }] })
    await expect(verifyOfficialRelease({ ...input, catalog })).rejects.toThrow()
  }
})

it('rejects unpinned development keys and duplicate JSON fields', async () => {
  const input = await candidate()
  await expect(verifyCatalog(await sign(JSON.stringify(current), development.privateKey), key)).rejects.toThrow(
    'signature'
  )
  const duplicate = await sign('{"sequence":1,' + JSON.stringify(current).slice(1))
  await expect(verifyCatalog(duplicate, key)).rejects.toThrow('Duplicate key')
  await expect(verifyCatalog(Buffer.from('{"payload":"x",' + input.catalog.toString().slice(1)), key)).rejects.toThrow(
    'Duplicate key'
  )
})

it('retains immutable releases, monotonic floors and revocations regardless of expiresAt', async () => {
  const latest = await signed()
  expect(await verifyCatalog(latest, key, latest)).toEqual(current)
  const past = await signed({ expiresAt: 1 })
  expect(await verifyCatalog(past, key)).toMatchObject({ sequence: 5, expiresAt: 1 })
  await expect(verifyCatalog(latest, key, past)).rejects.toThrow('conflict')
  await expect(verifyCatalog(latest, key, await signed({ sequence: 6 }))).rejects.toThrow('rollback')
  for (const releases of [
    [],
    [{ ...release, integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64') }],
    [{ ...release, sourceSha: 'b'.repeat(40) }],
    [{ ...release, tarballLength: release.tarballLength + 1 }]
  ]) {
    await expect(verifyCatalog(await signed({ sequence: 6, releases }), key, past)).rejects.toThrow('replaced')
  }
  for (const policy of [
    { minimumSafeVersions: { [pluginId]: '2.0.0' } },
    { revocations: [{ pluginId, integrity: archive.integrity }] }
  ]) {
    const restricted = await signed({ ...policy, sequence: 4 })
    await expect(verifyCatalog(latest, key, restricted)).rejects.toThrow('rollback')
    await expect(verifyOfficialRelease({ ...(await candidate()), catalog: restricted })).rejects.toThrow('unavailable')
  }
})

it('rejects numeric preview identifiers that can compare equal across different security floors', async () => {
  const version = '1.0.0-rc.9007199254740992'
  const preview = { ...release, channel: 'preview' as const, version, assetUrl: assetUrl({ pluginId, version }) }
  await expect(verifyCatalog(await signed({ releases: [preview] }), key)).rejects.toThrow('release target')
  await expect(
    verifyCatalog(await signed({ minimumSafeVersions: { [pluginId]: '1.0.0-rc.9007199254740993' } }), key)
  ).rejects.toThrow('security floor')
  const safe = { [pluginId]: '1.0.0-rc.9007199254740991' }
  expect((await verifyCatalog(await signed({ minimumSafeVersions: safe }), key)).minimumSafeVersions).toEqual(safe)
})

it('verifies workers.protocol = 2 releases with sorted viewId digests and rejects tampered or community packages', async () => {
  const baseManifest = JSON.parse(readFileSync('scripts/official-plugins/github.example.json', 'utf8'))
  const workerSource = Buffer.from('self.onmessage = () => {}')
  const buildV2 = (views: Array<{ id: string; entry: string }>) => {
    const m = {
      ...baseManifest,
      extensions: {
        ...baseManifest.extensions,
        'com.cherryai.studio': {
          ...baseManifest.extensions['com.cherryai.studio'],
          hostAccess: ['agent.context.provide', 'ui.worker'],
          workers: { protocol: 2, views }
        }
      }
    }
    return packFixture(
      new Map<string, Buffer>([
        ['plugin.json', Buffer.from(JSON.stringify(m))],
        ['com.cherryai.studio/server/index.mjs', Buffer.from('throw new Error("never import")')],
        ...views.map((view) => [view.entry.slice(2), workerSource] as const)
      ])
    )
  }
  const v2a = buildV2([
    { id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' },
    { id: 'settings-panel', entry: './com.cherryai.studio/workers/settings-panel.mjs' }
  ])
  const v2b = buildV2([
    { id: 'settings-panel', entry: './com.cherryai.studio/workers/settings-panel.mjs' },
    { id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' }
  ])
  expect(capabilityDigest(v2a)).toBe(capabilityDigest(v2b))
  const v2Release: Release = {
    ...release,
    capabilityDigest: capabilityDigest(v2a),
    integrity: v2a.integrity,
    tarballLength: v2a.bytes.length
  }
  const v2Catalog = await signed({ releases: [v2Release] })
  const verified = await verifyOfficialRelease({ key, request, bytes: v2a.bytes, catalog: v2Catalog })
  expect(verified.manifest.extension.workers).toEqual({
    protocol: 2,
    views: [
      { id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' },
      { id: 'settings-panel', entry: './com.cherryai.studio/workers/settings-panel.mjs' }
    ]
  })
  // Tampered capabilityDigest (e.g. missing view) fails closed.
  const singleView = buildV2([{ id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' }])
  const wrongDigestCatalog = await signed({
    releases: [{ ...v2Release, capabilityDigest: capabilityDigest(singleView) }]
  })
  await expect(verifyOfficialRelease({ key, request, bytes: v2a.bytes, catalog: wrongDigestCatalog })).rejects.toThrow(
    'Release metadata mismatch'
  )
})
