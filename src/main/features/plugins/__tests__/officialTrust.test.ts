import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { FlattenedSign } from 'jose'
import { expect, it } from 'vitest'

import { packOfficialArchive } from '../package/official/archive'
import type { Catalog, Release } from '../package/official/contracts'
import {
  assetUrl,
  capabilityDigest,
  headers,
  nativePayload,
  verifyCatalog,
  verifyOfficialRelease
} from '../package/official/trust'

const native = generateKeyPairSync('ed25519')
const catalog = generateKeyPairSync('ed25519')
const development = generateKeyPairSync('ed25519')
const keys = { native: native.publicKey, catalog: catalog.publicKey }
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
  const result = await new FlattenedSign(Buffer.from(text)).setProtectedHeader(headers.catalog).sign(key)
  return Buffer.from(JSON.stringify(result))
}
function signed(changes: Partial<Catalog> = {}) {
  return sign(JSON.stringify({ ...current, ...changes }))
}
async function candidate(key = native.privateKey) {
  const result = await new FlattenedSign(nativePayload(archive, release.sourceSha))
    .setProtectedHeader(headers.native)
    .sign(key)
  const signature = Buffer.from(JSON.stringify({ protected: result.protected, signature: result.signature }))
  return { keys, request, bytes: archive.bytes, catalog: await signed(), signature }
}

it('binds the package to its catalog, host engines and native signer before execution', async () => {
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
    { sourceSha: 'b'.repeat(40) },
    { capabilityDigest: '0'.repeat(64) },
    { engines: { ...release.engines, sdk: '*' } },
    { assetUrl: release.assetUrl.replace('v1.0.0', 'v1.0.1') }
  ]) {
    const catalog = await signed({ releases: [{ ...release, ...change }] })
    await expect(verifyOfficialRelease({ ...input, catalog })).rejects.toThrow()
  }
})

it('rejects role substitution, unpinned development keys and duplicate JSON fields', async () => {
  const input = await candidate()
  for (const key of [catalog.privateKey, development.privateKey]) {
    await expect(verifyOfficialRelease(await candidate(key))).rejects.toThrow('signature')
  }
  await expect(verifyCatalog(await sign(JSON.stringify(current), native.privateKey), keys)).rejects.toThrow('signature')
  await expect(verifyCatalog(input.catalog, { ...keys, native: keys.catalog })).rejects.toThrow('distinct')
  const duplicate = await sign('{"sequence":1,' + JSON.stringify(current).slice(1))
  await expect(verifyCatalog(duplicate, keys)).rejects.toThrow('Duplicate key')
  await expect(verifyCatalog(Buffer.from('{"payload":"x",' + input.catalog.toString().slice(1)), keys)).rejects.toThrow(
    'Duplicate key'
  )
})

it('retains immutable releases, monotonic floors and revocations beyond checkpoint expiry', async () => {
  const latest = await signed()
  expect(await verifyCatalog(latest, keys, latest)).toEqual(current)
  const expired = await signed({ expiresAt: 1 })
  await expect(verifyCatalog(expired, keys)).rejects.toThrow('Expired')
  await expect(verifyCatalog(latest, keys, expired)).rejects.toThrow('conflict')
  await expect(verifyCatalog(latest, keys, await signed({ sequence: 6 }))).rejects.toThrow('rollback')
  for (const releases of [[], [{ ...release, sha256: '0'.repeat(64) }]]) {
    await expect(verifyCatalog(await signed({ sequence: 6, releases }), keys, expired)).rejects.toThrow('replaced')
  }
  for (const policy of [
    { minimumSafeVersions: { [pluginId]: '2.0.0' } },
    { revocations: [{ pluginId, sha256: archive.sha256 }] }
  ]) {
    const restricted = await signed({ ...policy, sequence: 4 })
    await expect(verifyCatalog(latest, keys, restricted)).rejects.toThrow('rollback')
    await expect(verifyOfficialRelease({ ...(await candidate()), catalog: restricted })).rejects.toThrow('unavailable')
  }
})

it('rejects numeric preview identifiers that can compare equal across different security floors', async () => {
  const version = '1.0.0-rc.9007199254740992'
  const preview = { ...release, channel: 'preview' as const, version, assetUrl: assetUrl({ pluginId, version }) }
  await expect(verifyCatalog(await signed({ releases: [preview] }), keys)).rejects.toThrow('release target')
  await expect(
    verifyCatalog(await signed({ minimumSafeVersions: { [pluginId]: '1.0.0-rc.9007199254740993' } }), keys)
  ).rejects.toThrow('security floor')
  const safe = { [pluginId]: '1.0.0-rc.9007199254740991' }
  expect((await verifyCatalog(await signed({ minimumSafeVersions: safe }), keys)).minimumSafeVersions).toEqual(safe)
})

it('rejects a changed inventory even when the catalog authenticates the new archive', async () => {
  const input = await candidate()
  const changed = packOfficialArchive(
    new Map([
      ['plugin.json', readFileSync('plugins/github/plugin.json')],
      ['com.cherryai.studio/server/index.mjs', Buffer.from('export const changed = true')],
      ['com.cherryai.studio/ui/index.mjs', Buffer.from('throw new Error("never import")')]
    ])
  )
  const catalog = await signed({ releases: [{ ...release, length: changed.bytes.length, sha256: changed.sha256 }] })
  await expect(verifyOfficialRelease({ ...input, bytes: changed.bytes, catalog })).rejects.toThrow('signature')
})
