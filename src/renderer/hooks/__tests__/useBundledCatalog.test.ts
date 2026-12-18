import { act, renderHook, waitFor } from '@testing-library/react'
import { Activity, createElement, type PropsWithChildren } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const bundledCatalogMocks = vi.hoisted(() => ({
  error: vi.fn(),
  language: 'en-US',
  resourcesPath: '/resources',
  warn: vi.fn()
}))

vi.mock('@data/hooks/useCache', () => ({
  useCache: () => [bundledCatalogMocks.resourcesPath]
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: bundledCatalogMocks.error,
      warn: bundledCatalogMocks.warn
    })
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: {
      language: bundledCatalogMocks.language,
      resolvedLanguage: bundledCatalogMocks.language
    }
  })
}))

import { useBundledCatalog } from '../useBundledCatalog'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })

  return { promise, reject, resolve }
}

function createSwrWrapper() {
  const cache = new Map()
  return function SwrWrapper({ children }: PropsWithChildren) {
    return createElement(SWRConfig, { value: { provider: () => cache, dedupingInterval: 0 } }, children)
  }
}

describe('useBundledCatalog', () => {
  beforeEach(() => {
    bundledCatalogMocks.error.mockReset()
    bundledCatalogMocks.language = 'en-US'
    bundledCatalogMocks.resourcesPath = '/resources'
    bundledCatalogMocks.warn.mockReset()
  })

  it('honors enabled and reports loading until the catalog resolves', async () => {
    const deferred = createDeferred<string[]>()
    const load = vi.fn(() => deferred.promise)
    let enabled = false
    const { result, rerender } = renderHook(
      () =>
        useBundledCatalog({
          catalog: 'test catalog',
          enabled,
          load
        }),
      { wrapper: createSwrWrapper() }
    )

    expect(result.current).toEqual({
      error: null,
      retry: expect.any(Function),
      isLoading: false,
      isLoaded: false,
      items: []
    })
    expect(load).not.toHaveBeenCalled()

    enabled = true
    rerender()

    await waitFor(() => expect(result.current.isLoading).toBe(true))
    expect(result.current.isLoaded).toBe(false)
    expect(load).toHaveBeenCalledWith('/resources', 'en-US')

    await act(async () => {
      deferred.resolve(['preset'])
    })

    expect(result.current).toEqual({
      error: null,
      retry: expect.any(Function),
      isLoading: false,
      isLoaded: true,
      items: ['preset']
    })
  })

  it('retries a failed catalog on reactivation and reuses the recovered items', async () => {
    const error = new Error('catalog unavailable')
    const load = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(['preset'])
    const { result, rerender } = renderHook(
      (enabled) => useBundledCatalog({ catalog: 'test catalog', enabled, load }),
      { initialProps: true, wrapper: createSwrWrapper() }
    )

    await waitFor(() => expect(result.current.error).toBe(error))
    rerender(false)
    rerender(true)
    await waitFor(() => expect(result.current).toMatchObject({ items: ['preset'], isLoaded: true, error: null }))

    rerender(false)
    expect(result.current).toMatchObject({ items: ['preset'], isLoaded: true })
    rerender(true)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('keeps a background error until explicit retry when subscribed', async () => {
    const deferred = createDeferred<string[]>()
    const load = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue(['preset'])
    const { result, rerender } = renderHook(
      (enabled) => useBundledCatalog({ catalog: 'test catalog', enabled, keepSubscribed: true, load }),
      { initialProps: true, wrapper: createSwrWrapper() }
    )

    rerender(false)
    const error = new Error('catalog unavailable')
    await act(async () => deferred.reject(error))
    rerender(true)
    expect(result.current.error).toBe(error)
    expect(load).toHaveBeenCalledTimes(1)

    act(() => result.current.retry())
    await waitFor(() => expect(result.current).toMatchObject({ items: ['preset'], isLoaded: true, error: null }))
    expect(load).toHaveBeenCalledTimes(2)
  })

  it.each([{ items: ['preset'] }, { items: [] }])('receives $items when disabled during loading', async ({ items }) => {
    const deferred = createDeferred<string[]>()
    const load = vi.fn(() => deferred.promise)
    const { result, rerender } = renderHook(
      (enabled) => useBundledCatalog({ catalog: 'test catalog', enabled, keepSubscribed: true, load }),
      { initialProps: true, wrapper: createSwrWrapper() }
    )

    rerender(false)
    expect.soft(result.current.isLoading).toBe(true)
    expect(result.current.isLoaded).toBe(false)
    await act(async () => deferred.resolve(items))
    expect(result.current).toMatchObject({ items, isLoaded: true, isLoading: false, error: null })

    rerender(true)
    expect(result.current.items).toEqual(items)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('reports a background failure without retrying on disabled language changes', async () => {
    const deferred = createDeferred<string[]>()
    const load = vi.fn(() => deferred.promise)
    const { result, rerender } = renderHook(
      (enabled) => useBundledCatalog({ catalog: 'test catalog', enabled, keepSubscribed: true, load }),
      { initialProps: true, wrapper: createSwrWrapper() }
    )

    rerender(false)
    const error = new Error('broken catalog')
    await act(async () => deferred.reject(error))
    expect(result.current).toMatchObject({ error, isLoaded: false, isLoading: false })

    bundledCatalogMocks.language = 'zh-CN'
    rerender(false)
    bundledCatalogMocks.language = 'en-US'
    rerender(false)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale request after the catalog language changes', async () => {
    const english = createDeferred<string[]>()
    const chinese = createDeferred<string[]>()
    const load = vi.fn((_resourcesPath: string, language: string) =>
      language === 'zh-CN' ? chinese.promise : english.promise
    )
    const { result, rerender } = renderHook(
      () =>
        useBundledCatalog({
          catalog: 'test catalog',
          load
        }),
      { wrapper: createSwrWrapper() }
    )

    await waitFor(() => expect(load).toHaveBeenCalledWith('/resources', 'en-US'))

    bundledCatalogMocks.language = 'zh-CN'
    rerender()
    await waitFor(() => expect(load).toHaveBeenCalledWith('/resources', 'zh-CN'))

    await act(async () => {
      english.resolve(['stale'])
    })
    expect(result.current).toEqual({
      error: null,
      retry: expect.any(Function),
      isLoading: true,
      isLoaded: false,
      items: []
    })

    await act(async () => {
      chinese.resolve(['最新'])
    })
    expect(result.current).toEqual({
      error: null,
      retry: expect.any(Function),
      isLoading: false,
      isLoaded: true,
      items: ['最新']
    })
  })

  it('keeps a loaded catalog stable across an Activity hide and show cycle', async () => {
    const load = vi.fn().mockResolvedValue(['preset'])
    let mode: 'hidden' | 'visible' = 'visible'
    const cache = new Map()
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        SWRConfig,
        { value: { provider: () => cache, dedupingInterval: 0 } },
        createElement(Activity, { children, mode })
      )
    const { result, rerender } = renderHook(
      () =>
        useBundledCatalog({
          catalog: 'test catalog',
          load
        }),
      { wrapper }
    )

    await waitFor(() => expect(result.current.items).toEqual(['preset']))

    mode = 'hidden'
    rerender()
    mode = 'visible'
    rerender()

    expect(load).toHaveBeenCalledTimes(1)
    expect(result.current).toEqual({
      error: null,
      retry: expect.any(Function),
      isLoading: false,
      isLoaded: true,
      items: ['preset']
    })
  })

  it('exposes a failed reload and recovers on retry', async () => {
    const loadError = new Error('broken catalog')
    const load = vi
      .fn()
      .mockResolvedValueOnce(['preset'])
      .mockRejectedValueOnce(loadError)
      .mockResolvedValueOnce(['recovered'])
    const { result, rerender } = renderHook(
      () =>
        useBundledCatalog<string>({
          catalog: 'test catalog',
          load
        }),
      { wrapper: createSwrWrapper() }
    )

    await waitFor(() => expect(result.current.items).toEqual(['preset']))

    bundledCatalogMocks.language = 'fr-FR'
    rerender()

    await waitFor(() => expect(bundledCatalogMocks.error).toHaveBeenCalled())
    expect(bundledCatalogMocks.error).toHaveBeenCalledWith('Failed to load bundled catalog', {
      catalog: 'test catalog',
      error: loadError
    })
    expect(result.current).toEqual({
      error: loadError,
      retry: expect.any(Function),
      isLoading: false,
      isLoaded: false,
      items: []
    })

    act(() => result.current.retry())
    await waitFor(() => expect(result.current.items).toEqual(['recovered']))
    expect(result.current.error).toBeNull()
    expect(result.current.isLoading).toBe(false)
  })

  it('waits for the resources path and loads once it becomes available', async () => {
    bundledCatalogMocks.resourcesPath = ''
    const load = vi.fn().mockResolvedValue(['preset'])
    const { result, rerender } = renderHook(
      () =>
        useBundledCatalog({
          catalog: 'test catalog',
          load
        }),
      { wrapper: createSwrWrapper() }
    )

    expect(load).not.toHaveBeenCalled()
    expect(bundledCatalogMocks.warn).toHaveBeenCalledWith('Bundled catalog resources path is not ready', {
      catalog: 'test catalog'
    })
    expect(result.current).toEqual({
      error: null,
      retry: expect.any(Function),
      isLoading: true,
      isLoaded: false,
      items: []
    })

    bundledCatalogMocks.resourcesPath = '/resources'
    rerender()
    await waitFor(() => expect(result.current.items).toEqual(['preset']))
    expect(result.current.isLoading).toBe(false)
  })

  it.each([true, false])('reuses shared cached items when remounted with enabled=%s', async (enabled) => {
    const load = vi.fn().mockResolvedValue(['cached-preset'])
    const wrapper = createSwrWrapper()

    const first = renderHook(
      () =>
        useBundledCatalog({
          catalog: 'test catalog',
          load
        }),
      { wrapper }
    )
    await waitFor(() => expect(first.result.current.items).toEqual(['cached-preset']))
    first.unmount()

    const second = renderHook(
      () =>
        useBundledCatalog({
          catalog: 'test catalog',
          enabled,
          load
        }),
      { wrapper }
    )
    expect(second.result.current.items).toEqual(['cached-preset'])
    expect(second.result.current.isLoading).toBe(false)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('preserves cached items when enabled toggles from true to false', async () => {
    const load = vi.fn().mockResolvedValue(['cached-preset'])
    let enabled = true
    const { result, rerender } = renderHook(
      () =>
        useBundledCatalog({
          catalog: 'test catalog',
          enabled,
          load
        }),
      { wrapper: createSwrWrapper() }
    )

    await waitFor(() => expect(result.current.items).toEqual(['cached-preset']))

    enabled = false
    rerender()

    expect(result.current.items).toEqual(['cached-preset'])
    expect(result.current.isLoading).toBe(false)
    expect(result.current.isLoaded).toBe(true)
    expect(load).toHaveBeenCalledTimes(1)

    bundledCatalogMocks.language = 'zh-CN'
    rerender()

    expect(result.current.isLoaded).toBe(false)
    expect(result.current.items).toEqual([])
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('treats a resolved empty catalog as loaded even when disabled again', async () => {
    const load = vi.fn().mockResolvedValue([])
    const { result, rerender } = renderHook(
      (enabled) => useBundledCatalog({ catalog: 'empty catalog', enabled, load }),
      { initialProps: true, wrapper: createSwrWrapper() }
    )

    await waitFor(() => expect(result.current.isLoaded).toBe(true))
    expect(result.current.items).toEqual([])
    rerender(false)
    expect(result.current.isLoaded).toBe(true)
    expect(result.current.items).toEqual([])
  })
})
