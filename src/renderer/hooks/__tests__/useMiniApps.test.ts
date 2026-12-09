import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApi, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import i18n from '@renderer/i18n/resolver'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'
import type { MiniApp } from '@shared/data/types/miniApp'

const mockTabs = vi.hoisted(() => ({
  tabs: [] as Array<{ id: string; url: string }>,
  hasContext: true,
  closeTabs: vi.fn(),
  updateTab: vi.fn()
}))

const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request } }))

vi.mock('@renderer/hooks/tab', () => ({
  useOptionalTabsContext: () =>
    mockTabs.hasContext
      ? {
          tabs: mockTabs.tabs,
          closeTabs: mockTabs.closeTabs,
          updateTab: mockTabs.updateTab
        }
      : null
}))

import { __resetRegionDetectionForTesting, useMiniApps } from '../useMiniApps'
import { appFixtures, createCnOnlyApp, createGlobalApp, createMiniApp } from './fixtures/miniApp'

/** Helper: return the array directly since list() now returns a bare MiniApp[] */
const paginated = (items: MiniApp[]) => items

const sidebarShortcut = (providerId: string, resourceId: string) => {
  const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId, resourceId } }
  return { type: 'shortcut' as const, id: createSidebarShortcutId(target), target }
}

/** Control the `system.get_ip_country` route on the ipcApi facade for region-detection tests. */
const mockIpCountry = (result: string | Error) => {
  mocks.request.mockImplementation((route: string) => {
    if (route === 'system.get_ip_country') {
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
    }
    return Promise.resolve(undefined)
  })
}

describe('useMiniApps', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([]))

    mocks.request.mockReset()
    mockIpCountry('CN')
    vi.stubGlobal('__APP_EDITION__', 'global')

    // Each test starts with a fresh region detection result.
    __resetRegionDetectionForTesting()
    mockTabs.tabs = []
    mockTabs.hasContext = true
    mockTabs.closeTabs.mockClear()
    mockTabs.updateTab.mockClear()
  })

  describe('display name', () => {
    it('re-resolves a local app name when the UI language changes', async () => {
      // Main resolves `name` for the language at query time and the query is cached, so
      // a language switch left every installed app under its old name until some
      // unrelated write refreshed the list.
      const app = {
        kind: 'app',
        appId: 'com.example.a',
        name: 'Alpha',
        nameI18n: { en: 'Alpha', zh: '阿尔法' },
        url: 'cherry-miniapp://com.example.a/index.html',
        presetMiniAppId: null,
        status: 'enabled',
        orderKey: 'a0',
        version: '1.0.0',
        aiModelId: null,
        aiQuickModelId: null
      } as MiniApp
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([app]))
      const { result } = renderHook(() => useMiniApps())
      try {
        await act(() => i18n.changeLanguage('zh-CN'))
        expect(result.current.allApps[0].name).toBe('阿尔法')
        await act(() => i18n.changeLanguage('en-US'))
        expect(result.current.allApps[0].name).toBe('Alpha')
      } finally {
        await act(() => i18n.changeLanguage('en-US'))
      }
    })
  })

  // === Data Loading ===

  describe('data loading', () => {
    it('keeps the catalog and region detection inactive when no consumer needs mini apps', () => {
      renderHook(() => useMiniApps({ enabled: false }))

      expect(MockUseDataApi.useQuery).toHaveBeenCalledWith('/mini-apps', { enabled: false })
      expect(mocks.request).not.toHaveBeenCalled()
    })

    it('should return empty arrays when no data', () => {
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([]))
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.allApps).toEqual([])
      expect(result.current.miniApps).toEqual([])
      expect(result.current.disabled).toEqual([])
      expect(result.current.pinned).toEqual([])
    })

    it('should return all apps merged with presets', () => {
      const apps = [
        appFixtures.mixedStatus.enabled1,
        appFixtures.mixedStatus.disabled1,
        appFixtures.mixedStatus.pinned1
      ]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.allApps).toHaveLength(3)
      expect(result.current.allApps.map((a: MiniApp) => a.appId)).toEqual(['enabled1', 'disabled1', 'pinned1'])
    })

    it('should split apps by status correctly', () => {
      const { mixedStatus } = appFixtures
      const apps = [mixedStatus.enabled1, mixedStatus.enabled2, mixedStatus.disabled1, mixedStatus.pinned1]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      const { result } = renderHook(() => useMiniApps())
      // miniApps includes enabled + pinned apps (pinned apps remain visible in the grid)
      expect(result.current.miniApps).toHaveLength(3)
      expect(result.current.disabled).toHaveLength(1)
      expect(result.current.pinned).toHaveLength(1)
    })

    it('should expose isLoading state', () => {
      MockUseDataApiUtils.mockQueryLoading('/mini-apps')
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.isLoading).toBe(true)
    })
  })

  // === Region Filtering ===

  describe('region filtering', () => {
    it.each(['CN', 'Global'] as const)('shows the matching Coze entry for %s without hiding custom sites', (region) => {
      const apps = [
        createGlobalApp('coze'),
        createCnOnlyApp('coze-cn'),
        createMiniApp('custom-coze', { presetMiniAppId: null })
      ]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', region)

      const { result } = renderHook(() => useMiniApps())

      expect(result.current.miniApps.map(({ appId }) => appId)).toEqual([
        region === 'CN' ? 'coze-cn' : 'coze',
        'custom-coze'
      ])
    })

    it('honors the Global region preference in the CN edition', () => {
      vi.stubGlobal('__APP_EDITION__', 'cn')
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')
      const apps = [createGlobalApp('g', { status: 'enabled' }), createCnOnlyApp('c', { status: 'enabled' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))

      const { result } = renderHook(() => useMiniApps())

      expect(result.current.miniApps.map((app) => app.appId)).toEqual(['g'])
      expect(result.current.allApps.map((app) => app.appId)).toEqual(['g', 'c'])
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.mini_app.region')).toBe('Global')
    })

    it('keeps pinned apps from both regions in the CN edition', () => {
      vi.stubGlobal('__APP_EDITION__', 'cn')
      const apps = [createGlobalApp('g', { status: 'pinned' }), createCnOnlyApp('c', { status: 'pinned' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))

      const { result } = renderHook(() => useMiniApps())

      expect(result.current.pinned.map((app) => app.appId)).toEqual(['g', 'c'])
      expect(result.current.allApps.map((app) => app.appId)).toEqual(['g', 'c'])
    })

    it('uses the detected IP region in the CN edition', async () => {
      vi.stubGlobal('__APP_EDITION__', 'cn')
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'auto')
      MockUseCacheUtils.setCacheValue('mini_app.detected_region', null)

      mockIpCountry('US')
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([createGlobalApp('coze'), createCnOnlyApp('coze-cn')]))
      const { result, rerender } = renderHook(() => useMiniApps())

      await waitFor(() => expect(MockUseCacheUtils.getCacheValue('mini_app.detected_region')).toBe('Global'))
      rerender()
      expect(result.current.miniApps.map((app) => app.appId)).toEqual(['coze'])
    })

    it('should only show Global apps when region is Global', () => {
      const { mixedRegion } = appFixtures
      const apps = Object.values(mixedRegion).map((a) => ({ ...a, status: 'enabled' as const }))
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.miniApps).toHaveLength(1)
      expect(result.current.miniApps[0].appId).toBe('global-app')
    })

    it('should not filter pinned apps by region', () => {
      const apps = [
        createGlobalApp('g-pinned', { status: 'pinned' }),
        createCnOnlyApp('cn-pinned', { status: 'pinned' }),
        createMiniApp('nr-pinned', { status: 'pinned' })
      ]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.pinned).toHaveLength(3)
    })

    it('should filter disabled apps by region', () => {
      const apps = [
        createGlobalApp('global-disabled', { status: 'disabled' }),
        createCnOnlyApp('cn-disabled', { status: 'disabled' })
      ]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.disabled).toHaveLength(1)
      expect(result.current.disabled[0].appId).toBe('global-disabled')
    })
  })

  // === Effective Region Calculation ===

  describe('effective region calculation', () => {
    it('should use preference CN when explicitly set', () => {
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'CN')
      const apps = [createGlobalApp('g', { status: 'enabled' }), createCnOnlyApp('c', { status: 'enabled' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.miniApps).toHaveLength(2)
    })

    it('should use preference Global when explicitly set', () => {
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')
      const apps = [createGlobalApp('g', { status: 'enabled' }), createCnOnlyApp('c', { status: 'enabled' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.miniApps).toHaveLength(1)
      expect(result.current.miniApps[0].appId).toBe('g')
    })

    it('should use detected region when preference is auto and detected region exists', () => {
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'auto')
      MockUseCacheUtils.setCacheValue('mini_app.detected_region', 'Global')
      const apps = [createGlobalApp('g', { status: 'enabled' }), createCnOnlyApp('c', { status: 'enabled' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.miniApps).toHaveLength(1)
    })
  })

  // === Mutations ===

  describe('mutations', () => {
    it('updates matching tab metadata after editing a custom miniapp', async () => {
      const existing = createMiniApp('custom-app', {
        name: 'Old App',
        url: 'https://old.example.com',
        logo: 'old-logo',
        presetMiniAppId: null
      })
      const updated = {
        ...existing,
        name: 'New App',
        url: 'https://new.example.com',
        logo: 'new-logo'
      }
      const trigger = vi.fn().mockResolvedValue(updated)
      MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/mini-apps/:appId', trigger)
      mockTabs.tabs = [
        { id: 'tab-1', url: '/app/mini-app/custom-app' },
        { id: 'tab-2', url: '/app/mini-app/custom-app-extra' }
      ]

      const { result } = renderHook(() => useMiniApps())

      await act(async () => {
        await result.current.updateCustomMiniApp('custom-app', {
          name: 'New App',
          url: 'https://new.example.com'
        })
      })

      // Logo edits go through the `mini_app.settings.set_logo` command, not this PATCH;
      // the tab icon still resolves from the service's returned `logo`.
      expect(trigger).toHaveBeenCalledWith({
        params: { appId: 'custom-app' },
        body: {
          name: 'New App',
          url: 'https://new.example.com'
        }
      })
      expect(mockTabs.updateTab).toHaveBeenCalledWith('tab-1', { title: 'New App', icon: 'new-logo' })
      expect(mockTabs.updateTab).not.toHaveBeenCalledWith('tab-2', expect.anything())
    })

    it('uses the service-resolved logoSrc as the file:// tab icon when syncing', async () => {
      const storedId = '0190f3c4-1a2b-7c3d-8e4f-5a6b7c8d9e0f'
      const existing = createMiniApp('custom-app', { presetMiniAppId: null })
      // The service returns an uploaded logo pre-resolved onto `logoSrc`.
      const updated = { ...existing, name: 'New App', logoSrc: `file:///files/${storedId}.webp` }
      const trigger = vi.fn().mockResolvedValue(updated)
      MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/mini-apps/:appId', trigger)
      mockTabs.tabs = [{ id: 'tab-1', url: '/app/mini-app/custom-app' }]

      const { result } = renderHook(() => useMiniApps())

      await act(async () => {
        await result.current.updateCustomMiniApp('custom-app', {
          name: 'New App'
        })
      })

      expect(trigger).toHaveBeenCalledWith({
        params: { appId: 'custom-app' },
        body: { name: 'New App' }
      })
      expect(mockTabs.updateTab).toHaveBeenCalledWith('tab-1', {
        title: 'New App',
        icon: `file:///files/${storedId}.webp`
      })
    })

    it('updates tabs opened while the edit is pending', async () => {
      const existing = createMiniApp('custom-app', { url: 'https://old.example.com', presetMiniAppId: null })
      const updated = { ...existing, name: 'Updated App', url: 'https://new.example.com', logo: 'new-logo' }
      let resolveUpdate: (value: MiniApp) => void = () => undefined
      const trigger = vi.fn(
        () =>
          new Promise<MiniApp>((resolve) => {
            resolveUpdate = resolve
          })
      )
      MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/mini-apps/:appId', trigger)
      const { result, rerender } = renderHook(() => useMiniApps())

      let pendingUpdate: Promise<MiniApp>
      act(() => {
        pendingUpdate = result.current.updateCustomMiniApp('custom-app', { name: 'Updated App' })
      })
      mockTabs.tabs = [{ id: 'late-tab', url: '/app/mini-app/custom-app' }]
      rerender()

      await act(async () => {
        resolveUpdate(updated)
        await pendingUpdate
      })

      expect(mockTabs.updateTab).toHaveBeenCalledWith('late-tab', { title: 'Updated App', icon: 'new-logo' })
    })

    it('closes only matching tabs after removing a custom miniapp', async () => {
      const trigger = vi.fn().mockResolvedValue(undefined)
      MockUseDataApiUtils.mockMutationWithTrigger('DELETE', '/mini-apps/:appId', trigger)
      mockTabs.tabs = [
        { id: 'tab-1', url: '/app/mini-app/custom-app' },
        { id: 'tab-2', url: '/app/mini-app/custom-app-extra' }
      ]

      const { result } = renderHook(() => useMiniApps())

      await act(async () => {
        await result.current.removeCustomMiniApp('custom-app')
      })

      expect(trigger).toHaveBeenCalledWith({ params: { appId: 'custom-app' } })
      expect(mockTabs.closeTabs).toHaveBeenCalledWith(['tab-1'])
      expect(mockTabs.closeTabs).not.toHaveBeenCalledWith(expect.arrayContaining(['tab-2']))
    })

    it('should remove deleted custom miniapps from sidebar favorites', async () => {
      const trigger = vi.fn().mockResolvedValue(undefined)
      MockUseDataApiUtils.mockMutationWithTrigger('DELETE', '/mini-apps/:appId', trigger)
      MockUsePreferenceUtils.setPreferenceValue('ui.sidebar_shortcut', [
        sidebarShortcut('core.app', 'assistants'),
        sidebarShortcut('core.mini-app', 'custom-app'),
        sidebarShortcut('core.mini-app', 'other-app')
      ])

      const { result } = renderHook(() => useMiniApps())

      await act(async () => {
        await result.current.removeCustomMiniApp('custom-app')
      })

      expect(trigger).toHaveBeenCalledWith({ params: { appId: 'custom-app' } })
      expect(MockUsePreferenceUtils.getPreferenceValue('ui.sidebar_shortcut')).toEqual([
        sidebarShortcut('core.app', 'assistants'),
        sidebarShortcut('core.mini-app', 'other-app')
      ])
    })
  })

  // === setAppStatusBulk ===

  describe('setAppStatusBulk', () => {
    it('issues exactly one PATCH per requested update', async () => {
      const apps = [createMiniApp('a', { status: 'enabled' }), createMiniApp('b', { status: 'disabled' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      const { result } = renderHook(() => useMiniApps())
      MockDataApiUtils.resetMocks()

      await act(async () => {
        await result.current.setAppStatusBulk([
          { appId: 'a', status: 'disabled' },
          { appId: 'b', status: 'enabled' }
        ])
      })

      const patchCalls = MockDataApiUtils.getCalls('patch')
      expect(patchCalls).toContainEqual(['/mini-apps/a', { body: { status: 'disabled' } }])
      expect(patchCalls).toContainEqual(['/mini-apps/b', { body: { status: 'enabled' } }])
      expect(patchCalls).toHaveLength(2)
    })

    it('does not touch rows the caller never names — region-hidden apps stay put', async () => {
      // Replaces the legacy "updateMiniApps under Global mode disables CN apps"
      // bug. With the command-style API the caller only PATCHes what it names.
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')
      const globalApp = createGlobalApp('globalA', { status: 'enabled' })
      const cnOnly = createCnOnlyApp('cnOnly', { status: 'enabled' })
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([globalApp, cnOnly]))

      const { result } = renderHook(() => useMiniApps())
      MockDataApiUtils.resetMocks()

      // Hide the only visible Global app — should produce one PATCH for it,
      // never sweep the region-hidden CN app into disabled.
      await act(async () => {
        await result.current.setAppStatusBulk([{ appId: 'globalA', status: 'disabled' }])
      })

      const patchCalls = MockDataApiUtils.getCalls('patch')
      expect(patchCalls).toContainEqual(['/mini-apps/globalA', { body: { status: 'disabled' } }])
      expect(patchCalls.find(([path]) => path === '/mini-apps/cnOnly')).toBeUndefined()
    })

    it('returns immediately for an empty update list (no PATCH calls)', async () => {
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([]))
      const { result } = renderHook(() => useMiniApps())
      MockDataApiUtils.resetMocks()

      await act(async () => {
        await result.current.setAppStatusBulk([])
      })

      expect(MockDataApiUtils.getCalls('patch')).toHaveLength(0)
    })
  })

  // === updateAppStatus ===

  describe('updateAppStatus', () => {
    it('should call the patch mutation trigger with the new status', async () => {
      const mockTrigger = vi.fn().mockResolvedValue({ success: true })
      const { mockUseMutation } = await import('@test-mocks/renderer/useDataApi')
      mockUseMutation.mockImplementation((method: string, path: string) => {
        if (method === 'PATCH' && path === '/mini-apps/:appId') {
          return { trigger: mockTrigger, isLoading: false, error: undefined }
        }
        return { trigger: vi.fn().mockResolvedValue({ success: true }), isLoading: false, error: undefined }
      })

      const apps = [createMiniApp('app1', { status: 'enabled' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      const { result } = renderHook(() => useMiniApps())

      await act(async () => {
        await result.current.updateAppStatus('app1', 'disabled')
      })

      expect(mockTrigger).toHaveBeenCalledWith({ params: { appId: 'app1' }, body: { status: 'disabled' } })
    })
  })

  // === reorderMiniApps ===
  /**
   * NOTE: `sortOrder` changes MUST use the `reorderMiniApps` mutation (PATCH /mini-apps),
   * not individual `updateAppStatus` or `patchApp` calls. The reorder endpoint accepts
   * an ordered list of { appId, sortOrder } items and atomically updates all positions.
   * Directly mutating `sortOrder` via individual PATCH calls can cause race conditions
   * and inconsistent ordering.
   */

  describe('reorderMiniApps', () => {
    const patchOrderTrigger = vi.fn().mockResolvedValue(undefined)
    const patchBatchTrigger = vi.fn().mockResolvedValue(undefined)

    beforeEach(() => {
      patchOrderTrigger.mockClear()
      patchBatchTrigger.mockClear()
      MockUseDataApi.useMutation.mockImplementation((method, path) => {
        if (method === 'PATCH' && path === '/mini-apps/:id/order') {
          return { trigger: patchOrderTrigger, isLoading: false, error: undefined }
        }
        if (method === 'PATCH' && path === '/mini-apps/order:batch') {
          return { trigger: patchBatchTrigger, isLoading: false, error: undefined }
        }
        return { trigger: vi.fn().mockResolvedValue({ success: true }), isLoading: false, error: undefined }
      })
    })

    it('should reorder visible apps against the displayed subset orderKey baseline', async () => {
      const enabled = createGlobalApp('enabled', { status: 'enabled', orderKey: 'a0' })
      const regionHidden = createCnOnlyApp('region-hidden', { status: 'enabled', orderKey: 'a1' })
      const pinned = createGlobalApp('pinned', { status: 'pinned', orderKey: 'b0' })
      const hidden = createMiniApp('hidden', { status: 'disabled', orderKey: 'a0' })
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([pinned, enabled, regionHidden, hidden]))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')

      const { result } = renderHook(() => useMiniApps())

      expect(result.current.miniApps.map((app) => app.appId)).toEqual(['enabled', 'pinned'])

      await act(async () => {
        await result.current.reorderMiniAppsByStatus('visible', [pinned, enabled])
      })

      expect(patchOrderTrigger).toHaveBeenCalledWith({ params: { id: 'pinned' }, body: { position: 'first' } })
      expect(patchBatchTrigger).not.toHaveBeenCalled()
    })

    it.each([
      { placement: 'first', inMiddle: false, anchor: { position: 'first' } },
      { placement: 'middle', inMiddle: true, anchor: { after: 'before' } }
    ])(
      'emits an order move when swapping adjacent enabled and pinned apps that share an orderKey ($placement)',
      async ({ inMiddle, anchor }) => {
        const enabled = createGlobalApp('enabled', { status: 'enabled', orderKey: 'a0' })
        const pinned = createGlobalApp('pinned', { status: 'pinned', orderKey: 'a0' })
        const hidden = createMiniApp('hidden', { status: 'disabled', orderKey: 'a0' })
        const before = createGlobalApp('before', { status: 'enabled', orderKey: 'Z0' })
        const after = createGlobalApp('after', { status: 'enabled', orderKey: 'a1' })
        MockUseDataApiUtils.mockQueryData(
          '/mini-apps',
          paginated(inMiddle ? [before, pinned, enabled, after] : [pinned, enabled, hidden])
        )
        MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')

        const { result } = renderHook(() => useMiniApps())

        expect(result.current.miniApps.map((app) => app.appId)).toEqual(
          inMiddle ? ['before', 'enabled', 'pinned', 'after'] : ['enabled', 'pinned']
        )
        await act(async () => {
          await result.current.reorderMiniAppsByStatus(
            'visible',
            inMiddle ? [before, pinned, enabled, after] : [pinned, enabled]
          )
        })

        expect(patchOrderTrigger).toHaveBeenCalledExactlyOnceWith({ params: { id: 'pinned' }, body: anchor })
        expect(patchBatchTrigger).not.toHaveBeenCalled()
      }
    )

    function getEmittedMoves(): Array<{ id: string; anchor: OrderRequest }> {
      expect(patchOrderTrigger.mock.calls.length + patchBatchTrigger.mock.calls.length).toBe(1)
      const [single] = patchOrderTrigger.mock.calls
      return single
        ? [{ id: single[0].params.id, anchor: single[0].body }]
        : patchBatchTrigger.mock.calls[0][0].body.moves
    }

    it('persists a drop splitting adjacent tied enabled and pinned rows', async () => {
      const enabled = createGlobalApp('enabled', { status: 'enabled', orderKey: 'a3' })
      const pinned = createGlobalApp('pinned', { status: 'pinned', orderKey: 'a3' })
      const extra = createGlobalApp('extra', { status: 'enabled', orderKey: 'a4' })
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([pinned, enabled, extra]))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')

      const { result } = renderHook(() => useMiniApps())

      expect(result.current.miniApps.map((app) => app.appId)).toEqual(['enabled', 'pinned', 'extra'])
      await act(() => result.current.reorderMiniAppsByStatus('visible', [enabled, extra, pinned]))

      expect(getEmittedMoves()).toContainEqual({ id: 'pinned', anchor: { after: 'extra' } })
    })

    it('emits a two-move batch when a drop from before a tie splits tied enabled and pinned rows', async () => {
      const first = createGlobalApp('a', { status: 'enabled', orderKey: 'a1' })
      const extra = createGlobalApp('extra', { status: 'enabled', orderKey: 'a2' })
      const middle = createGlobalApp('y', { status: 'enabled', orderKey: 'a2V' })
      const enabled = createGlobalApp('enabled', { status: 'enabled', orderKey: 'a3' })
      const pinned = createGlobalApp('pinned', { status: 'pinned', orderKey: 'a3' })
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([pinned, first, extra, middle, enabled]))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')

      const { result } = renderHook(() => useMiniApps())

      expect(result.current.miniApps.map((app) => app.appId)).toEqual(['a', 'extra', 'y', 'enabled', 'pinned'])
      await act(() => result.current.reorderMiniAppsByStatus('visible', [first, middle, enabled, extra, pinned]))

      expect(patchOrderTrigger).not.toHaveBeenCalled()
      expect(patchBatchTrigger).toHaveBeenCalledExactlyOnceWith({
        body: {
          moves: [
            { id: 'extra', anchor: { after: 'enabled' } },
            { id: 'pinned', anchor: { after: 'extra' } }
          ]
        }
      })
    })

    it('moves every trailing tied row when a drop splits a three-way equal-key tie', async () => {
      const firstEnabled = createGlobalApp('enabled-1', { status: 'enabled', orderKey: 'a3' })
      const secondEnabled = createGlobalApp('enabled-2', { status: 'enabled', orderKey: 'a3' })
      const pinned = createGlobalApp('pinned-1', { status: 'pinned', orderKey: 'a3' })
      const extra = createGlobalApp('extra', { status: 'enabled', orderKey: 'a4' })
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([pinned, firstEnabled, secondEnabled, extra]))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')

      const { result } = renderHook(() => useMiniApps())

      expect(result.current.miniApps.map((app) => app.appId)).toEqual(['enabled-1', 'enabled-2', 'pinned-1', 'extra'])
      await act(() => result.current.reorderMiniAppsByStatus('visible', [firstEnabled, extra, secondEnabled, pinned]))

      const emittedMoves = getEmittedMoves()
      const secondEnabledMove = { id: 'enabled-2', anchor: { after: 'extra' } }
      expect(emittedMoves).toContainEqual(secondEnabledMove)
      const secondEnabledMoveIndex = emittedMoves.findIndex((move) => move.id === 'enabled-2')
      expect(emittedMoves.slice(secondEnabledMoveIndex + 1)).toContainEqual({
        id: 'pinned-1',
        anchor: { after: 'enabled-2' }
      })
    })

    it('detects equal-key ties from the live query cache even when caller items carry stale orderKeys', async () => {
      const enabled = createGlobalApp('enabled', { status: 'enabled', orderKey: 'a3' })
      const pinned = createGlobalApp('pinned', { status: 'pinned', orderKey: 'a3' })
      const extra = createGlobalApp('extra', { status: 'enabled', orderKey: 'a4' })
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([pinned, enabled, extra]))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')

      const { result } = renderHook(() => useMiniApps())

      await act(() =>
        result.current.reorderMiniAppsByStatus('visible', [
          { ...enabled, orderKey: 'a0' },
          { ...extra, orderKey: 'a5' },
          { ...pinned, orderKey: 'a9' }
        ])
      )

      expect(getEmittedMoves()).toContainEqual({ id: 'pinned', anchor: { after: 'extra' } })
    })
  })

  // === Edge Cases ===

  describe('edge cases', () => {
    it('should treat custom apps without supportedRegions as visible everywhere', () => {
      // Custom rows (presetMiniAppId === null) without region info come from
      // migrated v1 data or hand-added apps. Defaulting them to CN-only would
      // hide a user's own app under Global.
      const apps = [createMiniApp('mine', { presetMiniAppId: null, status: 'enabled' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')
      const { result } = renderHook(() => useMiniApps())
      expect(result.current.miniApps).toHaveLength(1)
    })
  })

  // === Region Auto-Detection ===

  describe('region auto-detection', () => {
    it('should call setDetectedRegion with CN when IP resolves to CN', async () => {
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'auto')
      MockUseCacheUtils.setCacheValue('mini_app.detected_region', null)
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([]))

      const detection = Promise.withResolvers<string>()
      mocks.request.mockReturnValueOnce(detection.promise)
      renderHook(() => useMiniApps())

      await act(async () => {
        detection.resolve('CN')
        await detection.promise
      })

      expect(MockUseCacheUtils.getCacheValue('mini_app.detected_region')).toBe('CN')
    })

    it('caches the CN fallback after IP detection rejects', async () => {
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'auto')
      MockUseCacheUtils.setCacheValue('mini_app.detected_region', null)
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([]))

      mockIpCountry(new Error('Network error'))

      const first = renderHook(() => useMiniApps())

      await waitFor(() => expect(MockUseCacheUtils.getCacheValue('mini_app.detected_region')).toBe('CN'))
      first.unmount()
      MockUseCacheUtils.setCacheValue('mini_app.detected_region', null)
      mockIpCountry('US')

      renderHook(() => useMiniApps())

      await waitFor(() => expect(MockUseCacheUtils.getCacheValue('mini_app.detected_region')).toBe('CN'))
      expect(mocks.request.mock.calls.filter(([route]) => route === 'system.get_ip_country')).toHaveLength(1)
    })

    it('shares detection across mounts and starts a new lookup after the test reset', async () => {
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'auto')
      MockUseCacheUtils.setCacheValue('mini_app.detected_region', null)
      const detection = Promise.withResolvers<string>()
      mocks.request.mockImplementation((route: string) =>
        route === 'system.get_ip_country' ? detection.promise : Promise.resolve(undefined)
      )
      const first = renderHook(() => useMiniApps())
      const concurrent = renderHook(() => useMiniApps())
      expect(mocks.request.mock.calls.filter(([route]) => route === 'system.get_ip_country')).toHaveLength(1)

      await act(async () => {
        detection.resolve('US')
        await detection.promise
      })
      expect(MockUseCacheUtils.getCacheValue('mini_app.detected_region')).toBe('Global')
      first.unmount()
      concurrent.unmount()

      MockUseCacheUtils.setCacheValue('mini_app.detected_region', null)
      mockIpCountry('CN')
      const repeated = renderHook(() => useMiniApps())
      await waitFor(() => expect(MockUseCacheUtils.getCacheValue('mini_app.detected_region')).toBe('Global'))
      expect(mocks.request.mock.calls.filter(([route]) => route === 'system.get_ip_country')).toHaveLength(1)
      repeated.unmount()

      __resetRegionDetectionForTesting()
      MockUseCacheUtils.setCacheValue('mini_app.detected_region', null)
      renderHook(() => useMiniApps())
      await waitFor(() => expect(MockUseCacheUtils.getCacheValue('mini_app.detected_region')).toBe('CN'))
      expect(mocks.request.mock.calls.filter(([route]) => route === 'system.get_ip_country')).toHaveLength(2)
    })

    it('should not call detectUserRegion when region is explicitly set', () => {
      MockUsePreferenceUtils.setPreferenceValue('feature.mini_app.region', 'Global')
      MockUseCacheUtils.setCacheValue('mini_app.detected_region', null)
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated([]))

      mockIpCountry('US')

      renderHook(() => useMiniApps())

      // IP detection should not be called when region is explicitly set
      expect(mocks.request).not.toHaveBeenCalledWith('system.get_ip_country')
    })
  })

  // === setAppStatusBulk partial-failure ===

  describe('setAppStatusBulk partial-failure', () => {
    it('throws when one of the PATCHes fails and invalidates the cache', async () => {
      const apps = [createMiniApp('app1', { status: 'disabled' }), createMiniApp('app2', { status: 'disabled' })]
      MockUseDataApiUtils.mockQueryData('/mini-apps', paginated(apps))

      vi.mocked(dataApiService.patch).mockImplementation(async (path: string) => {
        if (path === '/mini-apps/app1') return { success: true } as never
        if (path === '/mini-apps/app2') throw new Error('Server error')
        return undefined as never
      })

      const { result } = renderHook(() => useMiniApps())

      await act(async () => {
        await expect(
          result.current.setAppStatusBulk([
            { appId: 'app1', status: 'enabled' },
            { appId: 'app2', status: 'enabled' }
          ])
        ).rejects.toThrow()
      })
    })
  })
})
