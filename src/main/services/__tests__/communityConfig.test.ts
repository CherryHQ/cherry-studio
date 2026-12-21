import { afterEach, expect, it, vi } from 'vitest'

import { getCommunityConfigs } from '../communityConfig'

vi.mock('electron', () => ({ app: { isPackaged: true } }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('shares only in-flight reads and always uses the public Ops origin in packaged builds', async () => {
  vi.stubEnv('MAIN_VITE_LOGIN_EXPERIMENT_LAB', 'true')
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ configs: { theme: 'auto' } }))
    .mockResolvedValueOnce(Response.json({ configs: {} }))
  vi.stubGlobal('fetch', request)
  const first = getCommunityConfigs()
  expect(getCommunityConfigs()).toBe(first)
  expect(await first).toEqual({ theme: 'auto' })
  expect(request).toHaveBeenCalledExactlyOnceWith(
    'https://api.cherry-ai.com/api/configs?product=community',
    expect.objectContaining({ credentials: 'omit', redirect: 'error', cache: 'no-store' })
  )
  expect(await getCommunityConfigs()).toEqual({})
  expect(request).toHaveBeenCalledTimes(2)
})

it('clears failed reads so later callers can retry', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ configs: { enabled: false } }))
  vi.stubGlobal('fetch', request)
  await expect(getCommunityConfigs()).rejects.toThrow('Community configuration unavailable')
  expect(await getCommunityConfigs()).toEqual({ enabled: false })
})
