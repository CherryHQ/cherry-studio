import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { FlattenedSign } from 'jose'
import { vi } from 'vitest'

import { packOfficialArchive } from '../package/official/archive'
import type { Catalog, Release } from '../package/official/contracts'
import { OfficialPluginClient } from '../package/official/OfficialPluginClient'
import { assetUrl, capabilityDigest, catalogUrl, headers, nativePayload } from '../package/official/trust'

export async function officialFixture(entries?: { server: string; ui?: string }) {
  const native = generateKeyPairSync('ed25519')
  const catalog = generateKeyPairSync('ed25519')
  const keys = { native: native.publicKey, catalog: catalog.publicKey }
  const host = {
    platform: 'linux-x64',
    channel: 'stable',
    sdk: '1.0.0',
    cherry: '2.3.0',
    contracts: new Map([['vcs.git', '1.0.0']])
  } as const
  const assets = new Map<string, Buffer>()
  const releases: Release[] = []
  const manifest = JSON.parse(readFileSync('plugins/github/plugin.json', 'utf8'))
  if (entries && !entries.ui) delete manifest.extensions['com.cherryai.studio'].native.ui
  for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
    const archive = packOfficialArchive(
      new Map([
        ['plugin.json', Buffer.from(JSON.stringify({ ...manifest, version }))],
        ...Object.keys(manifest.extensions['com.cherryai.studio'].native).map(
          (side) =>
            [
              `com.cherryai.studio/${side}/index.mjs`,
              Buffer.from(entries?.[side as keyof typeof entries] ?? 'throw new Error("unexpected execution")')
            ] as const
        )
      ])
    )
    const sourceSha = 'b'.repeat(40)
    const url = assetUrl(archive.manifest)
    releases.push({
      pluginId: manifest.name,
      version,
      sourceSha,
      channel: 'stable',
      platform: 'universal',
      engines: archive.manifest.extension.engines,
      assetUrl: url,
      capabilityDigest: capabilityDigest(archive),
      sha256: archive.sha256,
      length: archive.bytes.length
    })
    const signed = await new FlattenedSign(nativePayload(archive, sourceSha))
      .setProtectedHeader(headers.native)
      .sign(native.privateKey)
    assets.set(url, Buffer.from(archive.bytes))
    assets.set(url + '.jws', Buffer.from(JSON.stringify({ protected: signed.protected, signature: signed.signature })))
  }
  async function publish(sequence: number, change: Partial<Catalog> = {}) {
    const value = {
      sequence,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      releases,
      revocations: [],
      minimumSafeVersions: { [manifest.name]: '1.0.0' },
      ...change
    }
    const signed = await new FlattenedSign(Buffer.from(JSON.stringify(value)))
      .setProtectedHeader(headers.catalog)
      .sign(catalog.privateKey)
    assets.set(catalogUrl, Buffer.from(JSON.stringify(signed)))
  }
  await publish(1)
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const raw = assets.get(String(url))
    if (!raw) throw new Error('Unexpected URL')
    return new Response(new Uint8Array(raw), { headers: { etag: '"revision"' } })
  })
  return {
    host,
    client: () => new OfficialPluginClient(host, keys),
    publish,
    releases,
    fetch,
    assets,
    id: manifest.name as string
  }
}
