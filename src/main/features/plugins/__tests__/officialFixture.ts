import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { FlattenedSign } from 'jose'
import { vi } from 'vitest'

import { workerEntries } from '@cherrystudio/agent-plugin-format/extension'

import { type Catalog, type ExecutionApprovals, type Release } from '../package/official/contracts'
import { OfficialPluginClient } from '../package/official/OfficialPluginClient'
import {
  approvalsHeader,
  approvalsUrl,
  assetUrl,
  capabilityDigest,
  catalogUrl,
  catalogHeader
} from '../package/official/trust'
import { packFixture } from './npmFixture'

export async function officialFixture(
  entries?: {
    server: string | ((version: string) => string)
    worker?: string | ((version: string) => string | undefined)
    page?: string
    access?: (version: string) => string[]
  },
  extraId?: string
) {
  const catalog = generateKeyPairSync('ed25519')
  const host = {
    platform: 'linux-x64',
    channel: 'stable',
    sdk: '1.0.0',
    cherry: '2.3.0'
  } as const
  const assets = new Map<string, Buffer>()
  const releases: Release[] = []
  const template = readFileSync('scripts/official-plugins/github.example.json', 'utf8')
  const id: string = JSON.parse(template).name
  const targets = ['1.0.0', '1.1.0', '1.2.0'].map((version) => ({ name: id, version }))
  if (extraId) targets.push({ name: extraId, version: '1.0.0' })
  for (const { name, version } of targets) {
    const server = typeof entries?.server === 'function' ? entries.server(version) : entries?.server
    const current = JSON.parse(template)
    const extension = current.extensions['com.cherryai.studio']
    if (entries?.access) extension.hostAccess = [...entries.access(version)]
    const extra = new Map<string, Buffer>()
    const worker = typeof entries?.worker === 'function' ? entries.worker(version) : entries?.worker
    if (worker) {
      extension.hostAccess.push('ui.worker')
      extension.workers = { protocol: 1, summary: { id: 'list', entry: workerEntries.summary } }
      extra.set(
        'com.cherryai.studio/assets/icon.svg',
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>')
      )
      extra.set(workerEntries.summary.slice(2), Buffer.from(worker))
    }
    if (entries?.page) extra.set('com.cherryai.studio/apps/index.html', Buffer.from(entries.page))
    const archive = packFixture(
      new Map([
        ...extra,
        ['plugin.json', Buffer.from(JSON.stringify({ ...current, name, version }))],
        ['com.cherryai.studio/server/index.mjs', Buffer.from(server ?? 'throw new Error("unexpected execution")')]
      ])
    )
    const sourceSha = 'b'.repeat(40)
    const url = assetUrl(archive.manifest)
    releases.push({
      integrity: archive.integrity,
      tarballLength: archive.bytes.length,
      pluginId: name,
      version,
      sourceSha,
      channel: 'stable',
      platform: 'universal',
      engines: archive.manifest.extension.engines,
      assetUrl: url,
      capabilityDigest: capabilityDigest(archive)
    })
    assets.set(url, archive.bytes)
  }
  async function publish(sequence: number, change: Partial<Catalog> = {}) {
    const value = {
      sequence,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      releases,
      revocations: [],
      minimumSafeVersions: Object.fromEntries(targets.map(({ name }) => [name, '1.0.0'])),
      ...change
    }
    const signed = await new FlattenedSign(Buffer.from(JSON.stringify(value)))
      .setProtectedHeader(catalogHeader)
      .sign(catalog.privateKey)
    assets.set(catalogUrl, Buffer.from(JSON.stringify(signed)))
  }
  async function approve(sequence: number, entries: (ExecutionApprovals['entries'][number] & { worker?: boolean })[]) {
    const signed = await new FlattenedSign(Buffer.from(JSON.stringify({ sequence, entries })))
      .setProtectedHeader(approvalsHeader)
      .sign(catalog.privateKey)
    assets.set(approvalsUrl, Buffer.from(JSON.stringify(signed)))
  }
  await publish(1)
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const raw = assets.get(String(url))
    if (!raw) throw new Error('Unexpected URL')
    return new Response(new Uint8Array(raw), { headers: { etag: '"revision"' } })
  })
  return {
    publicKey: catalog.publicKey,
    client: (request?: typeof globalThis.fetch) => new OfficialPluginClient(catalog.publicKey, host, request),
    approve,
    publish,
    releases,
    fetch,
    assets,
    id
  }
}
