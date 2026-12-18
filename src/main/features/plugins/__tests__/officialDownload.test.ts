import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'

import { OfficialPluginClient } from '../package/official/OfficialPluginClient'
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

it('refuses a development catalog even when a fixture client already cached it', async () => {
  const { client, host, id } = await fixture()
  await client().refresh()
  const production = new OfficialPluginClient(host)
  await expect(production.refresh()).rejects.toThrow('signature')
  await expect(production.download(id, '1.0.0')).rejects.toThrow('signature')
})

it('shares refresh, revalidates a 304 after restart and retains the last signed checkpoint across rollback', async () => {
  const { client, fetch, publish, id, releases } = await fixture()
  const first = client()
  await Promise.all([first.refresh(), first.refresh()])
  expect(fetch).toHaveBeenCalledTimes(1)
  const restarted = client()
  fetch.mockResolvedValueOnce(new Response(null, { status: 304 }))
  expect(await restarted.refresh()).toEqual(releases)
  expect(fetch.mock.calls[1][1]?.headers).toEqual({ 'If-None-Match': '"revision"' })
  await publish(2, { revocations: [{ pluginId: id, sha256: releases[0].sha256 }] })
  await restarted.refresh()
  await publish(1)
  await expect(restarted.refresh()).rejects.toThrow('rollback')
  await expect(client().download(id, '1.0.0')).rejects.toThrow('unavailable')
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('limits redirects, streamed bytes and cancellation while accepting verified redirected assets', async () => {
  const { client, fetch, assets, id, releases } = await fixture()
  const c = client()
  await c.refresh()
  const url = releases[0].assetUrl
  fetch.mockResolvedValueOnce(Response.redirect('https://example.org/asset'))
  await expect(c.download(id, '1.0.0')).rejects.toThrow('redirect')
  fetch.mockResolvedValueOnce(new Response(new Uint8Array(releases[0].length + 1)))
  await expect(c.download(id, '1.0.0')).rejects.toThrow('limit')
  const abort = new AbortController()
  await expect(c.download(id, '1.0.0', { signal: abort.signal, progress: () => abort.abort() })).rejects.toThrow()
  const target = 'https://release-assets.githubusercontent.com/release'
  assets.set(target, assets.get(url)!)
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.redirect(target))
  const progress = vi.fn()
  expect((await c.download(id, '1.0.0', { progress })).archive.sha256).toBe(releases[0].sha256)
  expect(progress).toHaveBeenLastCalledWith(releases[0].length, releases[0].length)
  c.close()
  await expect(c.download(id, '1.0.0')).rejects.toThrow()
})
