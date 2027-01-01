import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService, DEFAULT_MAX_INACTIVE_MEMORY_ENTRIES } from '@data/CacheService'
import { useCache } from '@data/hooks/useCache'
import { useBundledCatalog } from '@renderer/hooks/useBundledCatalog'
import { useAppPathSnapshot } from '@renderer/hooks/useWindowRuntime'

vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')

const ipcRequestMock = vi.fn()

beforeEach(() => {
  ipcRequestMock.mockReset()
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      cache: {
        broadcastSync: vi.fn(),
        onSync: vi.fn(),
        getAllShared: vi.fn(async () => ({}))
      },
      ipcApi: {
        request: ipcRequestMock
      }
    }
  })
})

afterEach(() => {
  cacheService.cleanup()
})

describe('useAppPathSnapshot window-lifetime retention (F2)', () => {
  it('preserves app.path.resources across inactive memory cache churn until a catalog consumer mounts', async () => {
    const resourcesPath = '/Applications/Cherry.app/Contents/Resources'
    ipcRequestMock.mockResolvedValue({
      ok: true,
      data: { homePath: '/Users/tester', resourcesPath }
    })

    const runtime = renderHook(() => useAppPathSnapshot())

    await waitFor(() => {
      expect(cacheService.get('app.path.resources')).toBe(resourcesPath)
    })

    // Simulate heavy inactive cache churn while catalog-consuming pages are hidden or never opened.
    for (let i = 0; i < DEFAULT_MAX_INACTIVE_MEMORY_ENTRIES + 64; i += 1) {
      cacheService.set(`chat.scroll_anchor.nav-${i}`, { key: `nav-${i}`, offset: i })
    }

    const pathReader = renderHook(() => useCache('app.path.resources'))
    expect(pathReader.result.current[0]).toBe(resourcesPath)

    const loadCatalog = vi.fn(async (resPath: string) => [`catalog:${resPath}`])
    const catalog = renderHook(() => useBundledCatalog({ catalog: 'skills', load: loadCatalog }))

    await waitFor(() => {
      expect(catalog.result.current.isLoading).toBe(false)
      expect(catalog.result.current.items).toEqual([`catalog:${resourcesPath}`])
    })
    expect(loadCatalog).toHaveBeenCalledWith(resourcesPath, expect.any(String))

    catalog.unmount()
    pathReader.unmount()
    runtime.unmount()
  })
})
