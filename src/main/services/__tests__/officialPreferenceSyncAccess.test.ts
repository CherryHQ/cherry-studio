import { randomUUID } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createOfficialPreferenceSyncAccess } from '../officialPreferenceSyncAccess'

const token = Buffer.alloc(32, 7).toString('base64url')
const nextToken = Buffer.alloc(32, 8).toString('base64url')

function setup() {
  const target = { url: 'https://sync.example.test', space: randomUUID(), device: randomUUID() }
  const scope = new AbortController()
  const response = {
    grant: token,
    audience: target.url,
    space_id: target.space,
    device_id: target.device,
    expires_at: new Date(Date.now() + 120_000).toISOString()
  }
  const cloud = {
    getApiOrigin: () => 'https://cloud.example.test',
    isCurrentScope: vi.fn(() => true),
    authenticatedFetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () =>
      Response.json(response)
    )
  }
  const access = createOfficialPreferenceSyncAccess(cloud, target, 'scope-A', scope.signal)
  return { access, cloud, target, scope, response }
}

afterEach(() => vi.restoreAllMocks())

describe('official preference sync grants', () => {
  it.each(['audience', 'space_id', 'device_id'] as const)('rejects a credential with another %s', async (field) => {
    const { access, cloud, response, scope } = setup()
    cloud.authenticatedFetch.mockResolvedValueOnce(
      Response.json({ ...response, [field]: field === 'audience' ? 'https://other.example.test' : randomUUID() })
    )
    await expect(access.get(scope.signal)).rejects.toThrow('Preference sync official access is unavailable')
  })

  it('refreshes an invalidated grant for the same signed Cloud request', async () => {
    const { access, cloud, response, scope, target } = setup()
    cloud.authenticatedFetch.mockResolvedValueOnce(Response.json(response))
    cloud.authenticatedFetch.mockResolvedValueOnce(Response.json({ ...response, grant: nextToken }))
    await expect(Promise.all([access.get(scope.signal), access.get(scope.signal)])).resolves.toEqual([token, token])
    expect(cloud.authenticatedFetch).toHaveBeenCalledTimes(1)
    expect(cloud.authenticatedFetch).toHaveBeenCalledWith(
      'https://cloud.example.test/api/v1/sync/grants',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ space_id: target.space }), redirect: 'error' })
    )
    access.invalidate(token)
    await expect(access.get(scope.signal)).resolves.toBe(nextToken)
    access.invalidate(token)
    await expect(access.get(scope.signal)).resolves.toBe(nextToken)
    expect(cloud.authenticatedFetch).toHaveBeenCalledTimes(2)
  })

  it('discards an in-flight grant when the signed-in scope has changed', async () => {
    const { access, cloud, response, scope } = setup()
    const waiting = Promise.withResolvers<Response>()
    cloud.authenticatedFetch.mockReturnValueOnce(waiting.promise)
    const credential = access.get(scope.signal)
    cloud.isCurrentScope.mockReturnValue(false)
    waiting.resolve(Response.json(response))
    await expect(credential).rejects.toThrow('Preference sync official access is unavailable')
    await expect(access.get(scope.signal)).rejects.toThrow('Preference sync official access is unavailable')
    expect(cloud.authenticatedFetch).toHaveBeenCalledTimes(1)
  })

  it('backs off when subscription eligibility is denied, then requests a fresh grant', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const { access, cloud, scope } = setup()
    cloud.authenticatedFetch.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(access.get(scope.signal)).rejects.toThrow('Preference sync official access is unavailable')
    clock.mockReturnValue(now + 10_000)
    await expect(access.get(scope.signal)).rejects.toThrow('Preference sync official access is unavailable')
    expect(cloud.authenticatedFetch).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(now + 16_000)
    await expect(access.get(scope.signal)).resolves.toBe(token)
    expect(cloud.authenticatedFetch).toHaveBeenCalledTimes(2)
  })
})
