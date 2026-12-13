import { beforeEach, describe, expect, it, vi } from 'vitest'

const CACHE_KEY = 'region.egressCountry'

// Hoisted shared state so the vi.mock factories can close over it: the proxy
// key is mutated per-test to exercise cache invalidation, and net.fetch is the
// single geolocation transport under test.
const { netFetchMock, proxyState } = vi.hoisted(() => ({
  netFetchMock: vi.fn(),
  proxyState: { appliedProxyKey: 'direct||' }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() })
  }
}))

vi.mock('electron', () => ({
  net: { fetch: netFetchMock }
}))

// Unified application mock provides a real Map-backed CacheService; ProxyService
// is not a default service, so wrap `get` to return our controllable stub.
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'ProxyService') {
      return {
        get appliedProxyKey() {
          return proxyState.appliedProxyKey
        }
      }
    }
    return originalGet(name)
  })
  return result
})

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'

import { regionService } from '../RegionService'

const fetchResponse = (body: unknown, init: { ok?: boolean; status?: number } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => body
})

const createDeferred = <T>() => {
  let resolve: (value: T | PromiseLike<T>) => void = () => {}
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('RegionService', () => {
  beforeEach(() => {
    MockMainCacheServiceUtils.resetMocks()
    netFetchMock.mockReset()
    proxyState.appliedProxyKey = 'direct||'
  })

  it('fetches the egress country and caches it for subsequent calls', async () => {
    netFetchMock.mockResolvedValue(fetchResponse({ country_code: 'US' }))

    await expect(regionService.getCountry()).resolves.toBe('US')
    // Second call is served from cache — no second network request.
    await expect(regionService.getCountry()).resolves.toBe('US')
    expect(netFetchMock).toHaveBeenCalledTimes(1)
  })

  it('reports isInChina based on the detected country', async () => {
    netFetchMock.mockResolvedValue(fetchResponse({ country_code: 'cn' }))
    await expect(regionService.isInChina()).resolves.toBe(true)

    MockMainCacheServiceUtils.resetMocks()
    netFetchMock.mockResolvedValue(fetchResponse({ country_code: 'JP' }))
    await expect(regionService.isInChina()).resolves.toBe(false)
  })

  it('propagates failures when callers require a confirmed region', async () => {
    netFetchMock.mockRejectedValueOnce(new Error('network down'))

    await expect(regionService.detectIsInChina()).rejects.toThrow('network down')
  })

  it.each([
    ['network failure', () => netFetchMock.mockRejectedValueOnce(new Error('network down'))],
    [
      'HTTP failure',
      () => netFetchMock.mockResolvedValueOnce(fetchResponse({ country_code: 'US' }, { ok: false, status: 500 }))
    ],
    ['missing country_code', () => netFetchMock.mockResolvedValueOnce(fetchResponse({}))]
  ])('does not treat %s as confirmed China', async (_name, arrangeFailure) => {
    arrangeFailure()

    await expect(regionService.isInChina()).resolves.toBe(false)
  })

  it('treats HTTP non-ok responses as retryable failures', async () => {
    netFetchMock
      .mockResolvedValueOnce(fetchResponse({ country_code: 'US' }, { ok: false, status: 500 }))
      .mockResolvedValueOnce(fetchResponse({}, { ok: false, status: 500 }))
      .mockResolvedValueOnce(fetchResponse({ country_code: 'JP' }))

    await regionService.getCountry()
    await expect(regionService.getCountry()).resolves.toBe('JP')
    expect(netFetchMock).toHaveBeenCalledTimes(3)
  })

  it('asks InternetData when ipinfo fails, before defaulting to CN', async () => {
    netFetchMock
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(fetchResponse({ ip: '203.0.113.7', location: { country: 'JP', country_name: 'Japan' } }))

    await expect(regionService.getCountry()).resolves.toBe('JP')
    expect(netFetchMock).toHaveBeenLastCalledWith('https://api.internetdata.io/myip', expect.anything())
  })

  it('asks IP2Location.io when the earlier sources fail, before defaulting to CN', async () => {
    netFetchMock
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(fetchResponse({}, { ok: false, status: 503 }))
      .mockResolvedValueOnce(fetchResponse({ ip: '203.0.113.7', country_code: 'JP', country_name: 'Japan' }))

    await expect(regionService.getCountry()).resolves.toBe('JP')
    expect(netFetchMock).toHaveBeenCalledTimes(3)
    expect(netFetchMock).toHaveBeenLastCalledWith('https://api.ip2location.io/', expect.anything())
  })

  it('re-detects when the applied proxy key changes (egress may have moved)', async () => {
    proxyState.appliedProxyKey = 'fixed_servers|http://proxy-us|'
    netFetchMock.mockResolvedValue(fetchResponse({ country_code: 'US' }))
    await expect(regionService.getCountry()).resolves.toBe('US')

    // Proxy changed → egress IP may differ → cached value is no longer trusted.
    proxyState.appliedProxyKey = 'direct||'
    netFetchMock.mockResolvedValue(fetchResponse({ country_code: 'CN' }))
    await expect(regionService.getCountry()).resolves.toBe('CN')
    expect(netFetchMock).toHaveBeenCalledTimes(2)
  })

  it('re-detects after the cached entry expires (TTL backstop)', async () => {
    netFetchMock.mockResolvedValue(fetchResponse({ country_code: 'US' }))
    await expect(regionService.getCountry()).resolves.toBe('US')

    MockMainCacheServiceUtils.simulateCacheExpiration(CACHE_KEY)
    netFetchMock.mockResolvedValue(fetchResponse({ country_code: 'CN' }))
    await expect(regionService.getCountry()).resolves.toBe('CN')
    expect(netFetchMock).toHaveBeenCalledTimes(2)
  })

  it('single-flights concurrent detections into one request', async () => {
    let resolveFetch: (value: unknown) => void = () => {}
    netFetchMock.mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve
      })
    )

    const first = regionService.getCountry()
    const second = regionService.getCountry()
    resolveFetch(fetchResponse({ country_code: 'JP' }))

    await expect(Promise.all([first, second])).resolves.toEqual(['JP', 'JP'])
    expect(netFetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not share an in-flight detection across proxy changes', async () => {
    const proxyA = createDeferred<ReturnType<typeof fetchResponse>>()
    const proxyB = createDeferred<ReturnType<typeof fetchResponse>>()
    netFetchMock.mockReturnValueOnce(proxyA.promise).mockReturnValueOnce(proxyB.promise)

    proxyState.appliedProxyKey = 'proxy-a'
    const first = regionService.getCountry()
    proxyState.appliedProxyKey = 'proxy-b'
    const second = regionService.getCountry()

    proxyA.resolve(fetchResponse({ country_code: 'US' }))
    proxyB.resolve(fetchResponse({ country_code: 'JP' }))
    await expect(Promise.all([first, second])).resolves.toEqual(['US', 'JP'])
    expect(netFetchMock).toHaveBeenCalledTimes(2)
  })

  it('reuses a pending lookup when switching from proxy A to B and back to A', async () => {
    const proxyA = createDeferred<ReturnType<typeof fetchResponse>>()
    const proxyB = createDeferred<ReturnType<typeof fetchResponse>>()
    netFetchMock
      .mockReturnValueOnce(proxyA.promise)
      .mockReturnValueOnce(proxyB.promise)
      .mockResolvedValueOnce(fetchResponse({ country_code: 'DE' }))

    proxyState.appliedProxyKey = 'proxy-a'
    const firstA = regionService.getCountry()
    proxyState.appliedProxyKey = 'proxy-b'
    const firstB = regionService.getCountry()
    proxyState.appliedProxyKey = 'proxy-a'
    const secondA = regionService.getCountry()

    proxyA.resolve(fetchResponse({ country_code: 'US' }))
    proxyB.resolve(fetchResponse({ country_code: 'JP' }))

    await expect(Promise.all([firstA, firstB, secondA])).resolves.toEqual(['US', 'JP', 'US'])
    expect(netFetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not let a stale proxy completion overwrite the active proxy cache', async () => {
    const proxyA = createDeferred<ReturnType<typeof fetchResponse>>()
    const proxyB = createDeferred<ReturnType<typeof fetchResponse>>()
    netFetchMock
      .mockReturnValueOnce(proxyA.promise)
      .mockReturnValueOnce(proxyB.promise)
      .mockResolvedValueOnce(fetchResponse({ country_code: 'DE' }))

    proxyState.appliedProxyKey = 'proxy-a'
    const firstA = regionService.getCountry()
    proxyState.appliedProxyKey = 'proxy-b'
    const firstB = regionService.getCountry()

    proxyB.resolve(fetchResponse({ country_code: 'JP' }))
    await expect(firstB).resolves.toBe('JP')

    proxyA.resolve(fetchResponse({ country_code: 'US' }))
    await expect(firstA).resolves.toBe('US')

    await expect(regionService.getCountry()).resolves.toBe('JP')
    expect(netFetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not let stale completion clear a newer in-flight detection', async () => {
    const proxyA = createDeferred<ReturnType<typeof fetchResponse>>()
    const proxyB = createDeferred<ReturnType<typeof fetchResponse>>()
    netFetchMock
      .mockReturnValueOnce(proxyA.promise)
      .mockReturnValueOnce(proxyB.promise)
      .mockResolvedValueOnce(fetchResponse({ country_code: 'DE' }))

    proxyState.appliedProxyKey = 'proxy-a'
    const firstA = regionService.getCountry()
    proxyState.appliedProxyKey = 'proxy-b'
    const firstB = regionService.getCountry()

    proxyA.resolve(fetchResponse({ country_code: 'US' }))
    await expect(firstA).resolves.toBe('US')

    const secondB = regionService.getCountry()
    proxyB.resolve(fetchResponse({ country_code: 'JP' }))

    await expect(Promise.all([firstB, secondB])).resolves.toEqual(['JP', 'JP'])
    expect(netFetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not cache the fallback when the request fails', async () => {
    netFetchMock
      .mockRejectedValueOnce(new Error('network down'))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(fetchResponse({ country_code: 'US' }))

    await regionService.getCountry()
    await expect(regionService.getCountry()).resolves.toBe('US')
    expect(netFetchMock).toHaveBeenCalledTimes(3)
  })

  it('does not cache the fallback when the response has no country_code', async () => {
    netFetchMock
      .mockResolvedValueOnce(fetchResponse({}))
      .mockResolvedValueOnce(fetchResponse({}))
      .mockResolvedValueOnce(fetchResponse({ country_code: 'US' }))

    await regionService.getCountry()
    await expect(regionService.getCountry()).resolves.toBe('US')
    expect(netFetchMock).toHaveBeenCalledTimes(3)
  })
})
