import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app } from 'electron'
import { expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'

import { OfficialPluginClient } from '../package/official/OfficialPluginClient'
import { officialHost } from '../package/official/runtime'
import { catalogUrl } from '../package/official/trust'
import { officialFixture } from './officialFixture'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'official-download-'))
  onTestFinished(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })
  vi.spyOn(application, 'getPath').mockImplementation((key, filename) => join(dir, key, filename ?? ''))
  return officialFixture()
}

async function desktopFixture(version: string) {
  const { publicKey, releases, id } = await fixture()
  vi.mocked(app.getVersion).mockReturnValueOnce(version)
  return { client: new OfficialPluginClient(publicKey, officialHost()!), release: releases[0], id }
}

it.each(['2.2.12', '2.2.12-preview-72357f3', '2.2.13-preview-abcdef0'])(
  'lists and verifies a signed package on compatible desktop %s',
  async (version) => {
    const { client, release, id } = await desktopFixture(version)
    expect(await client.refresh()).toContainEqual(release)
    expect((await client.download(id, release.version)).archive.integrity).toBe(release.integrity)
  }
)

it.each(['2.2.11-preview-72357f3', '3.0.0-preview-72357f3', '2.2.13-beta.1', '2.2.13-preview-local'])(
  'keeps incompatible desktop %s out of the official catalog and download path',
  async (version) => {
    const { client, release, id } = await desktopFixture(version)
    expect(await client.refresh()).toEqual([])
    await expect(client.download(id, release.version)).rejects.toThrow('Incompatible release')
  }
)

it('shares refresh, revalidates a 304 after restart and retains the last signed checkpoint across rollback', async () => {
  const { client, fetch, publish, id, releases } = await fixture()
  const first = client()
  await Promise.all([first.refresh(), first.refresh()])
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([catalogUrl])
  const restarted = client()
  fetch.mockResolvedValueOnce(new Response(null, { status: 304 }))
  expect(await restarted.refresh()).toEqual(releases)
  expect(fetch.mock.calls[1][1]?.headers).toEqual({ 'If-None-Match': '"revision"' })
  await publish(2, { revocations: [{ pluginId: id, integrity: releases[0].integrity }] })
  await restarted.refresh()
  await publish(1)
  await expect(restarted.refresh()).rejects.toThrow('rollback')
  await expect(client().download(id, '1.0.0')).rejects.toThrow('unavailable')
  expect(fetch.mock.calls.filter(([url]) => url === catalogUrl)).toHaveLength(4)
})

it('keeps a pending refresh cancelled across reopen without clearing the new refresh', async () => {
  const { client, fetch, releases } = await fixture()
  const c = client()
  const previous = c.refresh()
  c.close()
  c.reopen()
  const current = c.refresh()
  await expect(previous).rejects.toMatchObject({ name: 'AbortError' })
  expect(c.refresh()).toBe(current)
  await expect(current).resolves.toEqual(releases)
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([catalogUrl])
})

it('rejects redirects, oversized responses and altered registry bytes before unpacking', async () => {
  const { client, fetch, id, releases, assets } = await fixture()
  const c = client()
  await c.refresh()
  const [release] = releases
  fetch.mockResolvedValueOnce(Response.redirect('https://example.org/asset'))
  await expect(c.download(id, '1.0.0')).rejects.toThrow('HTTP 302')
  expect(fetch).toHaveBeenCalledWith(release.assetUrl, expect.objectContaining({ redirect: 'manual' }))
  fetch.mockResolvedValueOnce(new Response(new Uint8Array(release.tarballLength + 1)))
  await expect(c.download(id, '1.0.0')).rejects.toThrow('limit')
  const changed = new Uint8Array(assets.get(release.assetUrl)!)
  changed[0] ^= 1
  fetch.mockResolvedValueOnce(new Response(changed))
  await expect(c.download(id, '1.0.0')).rejects.toThrow('integrity')
})

it('reports npm bytes, cancels transfers and retries a transient error only once', async () => {
  const { client, fetch, id, releases } = await fixture()
  const c = client()
  await c.refresh()
  const abort = new AbortController()
  await expect(c.download(id, '1.0.0', { signal: abort.signal, progress: () => abort.abort() })).rejects.toThrow()
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
  const progress = vi.fn()
  expect((await c.download(id, '1.0.0', { progress })).archive.integrity).toBe(releases[0].integrity)
  expect(progress).toHaveBeenLastCalledWith(releases[0].tarballLength, releases[0].tarballLength)
  fetch
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
  await expect(c.download(id, '1.0.0')).rejects.toThrow('503')
  c.close()
  await expect(c.download(id, '1.0.0')).rejects.toThrow()
})

it('cancels a waiter without waiting for or disrupting the active transfer', async () => {
  const { client, fetch, assets, id, releases } = await fixture()
  const c = client()
  await c.refresh()
  const started = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Response>()
  fetch.mockImplementationOnce(() => {
    started.resolve()
    return response.promise
  })
  const first = c.download(id, '1.0.0')
  await started.promise
  const abort = new AbortController()
  const second = c.download(id, '1.1.0', { signal: abort.signal }).catch((error) => error)
  abort.abort()
  const result = await Promise.race([second, new Promise((resolve) => setImmediate(resolve))])
  response.resolve(new Response(new Uint8Array(assets.get(releases[0].assetUrl)!)))
  await first
  await second
  expect(result).toBe(abort.signal.reason)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('keeps serving an authenticated checkpoint on 304 without a 30-day expiry cliff', async () => {
  const { client, fetch, releases } = await fixture()
  await client().refresh()
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 3601_000)
  fetch.mockResolvedValueOnce(new Response(null, { status: 304 }))
  expect(await client().refresh()).toEqual(releases)
})

it('uses the host transport exclusively for both the signed catalog and the selected tarball', async () => {
  const { client, fetch, assets, id, releases } = await fixture()
  const local = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const raw = assets.get(String(url))
    if (!raw || init?.redirect !== 'manual' || init.credentials !== 'omit') throw new Error('Unexpected trial request')
    return new Response(new Uint8Array(raw))
  })
  const host = client(local)
  await host.refresh()
  const pkg = await host.download(id, '1.0.0')
  expect(pkg.archive.integrity).toBe(releases[0].integrity)
  expect(local.mock.calls.map(([url]) => url)).toEqual([catalogUrl, releases[0].assetUrl])
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  { platform: 'win32-arm64' as const },
  { channel: 'preview' as const },
  { engines: { cherry: '>=4', sdk: '^1.0.0' } },
  { engines: { cherry: '>=2', sdk: '^3.0.0' } }
])('hides incompatible releases before downloading %o', async (patch) => {
  const { client, publish, releases, fetch, id } = await fixture()
  await publish(2, { releases: releases.map((release) => ({ ...release, ...patch })) })
  const service = client()
  expect(await service.refresh()).toEqual([])
  await expect(service.download(id, '1.0.0')).rejects.toThrow()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([catalogUrl])
})
