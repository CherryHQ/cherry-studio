import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { FlattenedSign } from 'jose'
import { expect, it } from 'vitest'

import { packOfficialArchive } from '../package/official/archive'
import type { Catalog, Release } from '../package/official/contracts'
import {
  assetUrl,
  capabilityDigest,
  catalogHeader,
  npmPackage,
  verifyCatalog,
  verifyOfficialRelease
} from '../package/official/trust'

const catalog = generateKeyPairSync('ed25519')
const development = generateKeyPairSync('ed25519')
const key = catalog.publicKey
const archive = packOfficialArchive(
  new Map([
    ['plugin.json', readFileSync('plugins/github/plugin.json')],
    ...['server', 'ui'].map(
      (side) => [`com.cherryai.studio/${side}/index.mjs`, Buffer.from('throw new Error("never import")')] as const
    )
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
  integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
  tarballLength: 1024,
  length: archive.bytes.length,
  sha256: archive.sha256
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
  expect(release.assetUrl).toBe('https://registry.npmjs.org/@cherrystudio/official-github/-/official-github-1.0.0.tgz')
})

it('binds the package to its signed catalog and host engines before execution', async () => {
  const input = await candidate()
  expect((await verifyOfficialRelease(input)).sha256).toBe(release.sha256)
  const bytes = Buffer.from(input.bytes)
  bytes[42] ^= 1
  await expect(verifyOfficialRelease({ ...input, bytes })).rejects.toThrow('SHA-256')
  await expect(verifyOfficialRelease({ ...input, bytes: bytes.subarray(1) })).rejects.toThrow('length')
  await expect(verifyOfficialRelease({ ...input, request: { ...request, sdk: '2.0.0' } })).rejects.toThrow(
    'compatibility'
  )
  for (const change of [
    { channel: 'preview' as const },
    { platform: 'darwin-x64' as const },
    { integrity: 'sha512-invalid' },
    { tarballLength: 100_000_000 },
    { capabilityDigest: '0'.repeat(64) },
    { engines: { ...release.engines, sdk: '*' } },
    { assetUrl: release.assetUrl.replace('1.0.0', '1.0.1') }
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

it('retains immutable releases, monotonic floors and revocations beyond checkpoint expiry', async () => {
  const latest = await signed()
  expect(await verifyCatalog(latest, key, latest)).toEqual(current)
  const expired = await signed({ expiresAt: 1 })
  await expect(verifyCatalog(expired, key)).rejects.toThrow('Expired')
  await expect(verifyCatalog(latest, key, expired)).rejects.toThrow('conflict')
  await expect(verifyCatalog(latest, key, await signed({ sequence: 6 }))).rejects.toThrow('rollback')
  for (const releases of [
    [],
    [{ ...release, integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64') }],
    [{ ...release, sourceSha: 'b'.repeat(40) }],
    [{ ...release, sha256: '0'.repeat(64) }]
  ]) {
    await expect(verifyCatalog(await signed({ sequence: 6, releases }), key, expired)).rejects.toThrow('replaced')
  }
  for (const policy of [
    { minimumSafeVersions: { [pluginId]: '2.0.0' } },
    { revocations: [{ pluginId, sha256: archive.sha256 }] }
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
