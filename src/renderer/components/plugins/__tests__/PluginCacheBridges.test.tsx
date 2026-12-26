import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PluginError } from '@cherrystudio/plugin-sdk'
import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { defineUiPlugin, usePersistCache, useSharedCache } from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import {
  pluginUiPersistCacheStorageKey,
  resetPluginUiPersistCacheForTests
} from '@renderer/services/plugins/pluginUiPersistCache'
import { clearPluginUiSharedCache, pluginUiSharedCacheEntryKey } from '@renderer/services/plugins/pluginUiSharedCache'
import { clearPluginUiCaches, UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import type { CacheSyncMessage } from '@shared/data/cache/cacheTypes'

import { CherryPluginUiHostProvider } from '../CherryPluginUiHostProvider'

vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')
vi.mock('@renderer/services/plugins/registerBuiltinUiPlugins', () => ({
  getBuiltinUiPlugins: vi.fn(() => [])
}))

function installHostApiMocks(): {
  broadcastSync: ReturnType<typeof vi.fn>
  emitSync: (message: CacheSyncMessage) => void
} {
  let syncHandler: ((message: CacheSyncMessage) => void) | undefined
  const broadcastSync = installCacheApiMock()
  const originalCacheApi = (window.api as unknown as { cache: Record<string, unknown> }).cache
  Object.assign(originalCacheApi, {
    onSync: vi.fn((cb: (message: CacheSyncMessage) => void) => {
      syncHandler = cb
      return () => {
        if (syncHandler === cb) syncHandler = undefined
      }
    })
  })
  Object.assign(window.api as Record<string, unknown>, {
    ipcApi: {
      request: vi.fn(async () => []),
      on: vi.fn(() => () => {})
    }
  })
  return {
    broadcastSync,
    emitSync: (message) => syncHandler?.(message)
  }
}

describe('plugin UI cache bridges (per-key shared + isolated persist)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetPluginUiPersistCacheForTests()
    window.localStorage.clear()
  })

  it('keeps useSharedCache mounts read-only and converges concurrent writes to distinct keys', () => {
    const { broadcastSync } = installHostApiMocks()
    const registry = new UiPluginRegistry()
    const pluginId = 'fixture.shared-per-key'
    clearPluginUiSharedCache(pluginId, { broadcast: false })

    let setSelected!: (v: string) => void
    let setFilter!: (v: string) => void

    function Probe() {
      const [selected, updateSelected] = useSharedCache('selected', 'none')
      const [filter, updateFilter] = useSharedCache('filter', 'all')
      setSelected = updateSelected
      setFilter = updateFilter
      return (
        <div>
          <output data-testid="selected">{selected}</output>
          <output data-testid="filter">{filter}</output>
        </div>
      )
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Probe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Mounting must NOT write default values or broadcast to other windows.
    expect(broadcastSync).not.toHaveBeenCalled()
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'selected'))).toBeUndefined()
    expect(screen.getByTestId('selected').textContent).toBe('none')

    act(() => {
      setSelected('pr-1')
      setFilter('open')
    })

    expect(screen.getByTestId('selected').textContent).toBe('pr-1')
    expect(screen.getByTestId('filter').textContent).toBe('open')
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'selected'))).toEqual({ value: 'pr-1' })
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'filter'))).toEqual({ value: 'open' })

    // Window-local unmount must NOT clear cross-window shared cache.
    view.unmount()
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'selected'))).toEqual({ value: 'pr-1' })
    clearPluginUiSharedCache(pluginId, { broadcast: false })
  })

  it('rejects uncloneable useSharedCache writes before mutating state and fences stale setters across clear/disable', () => {
    installHostApiMocks()
    const registry = new UiPluginRegistry()
    const pluginId = 'fixture.shared-fence'
    clearPluginUiSharedCache(pluginId, { broadcast: false })
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        setup() {}
      }),
      { enabled: true }
    )

    let capturedSetter!: (v: unknown) => void
    function Probe() {
      const [val, setVal] = useSharedCache<unknown>('state', 'init')
      capturedSetter = setVal
      return <output data-testid="val">{String(val)}</output>
    }

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Probe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Uncloneable value throws synchronously BEFORE mutating local cache.
    expect(() => capturedSetter({ bad: () => 1 })).toThrowError(PluginError)
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'state'))).toBeUndefined()

    act(() => capturedSetter('valid'))
    expect(screen.getByTestId('val').textContent).toBe('valid')

    const staleSetter = capturedSetter
    act(() => clearPluginUiCaches(pluginId, 'cache', registry))
    expect(screen.getByTestId('val').textContent).toBe('init')

    // Old setter captured before Clear Cache cannot resurrect stale value.
    act(() => staleSetter('resurrected'))
    expect(screen.getByTestId('val').textContent).toBe('init')

    // Fresh setter after clear still works, then disabling fences it too.
    const postClearSetter = capturedSetter
    act(() => postClearSetter('after-clear'))
    expect(screen.getByTestId('val').textContent).toBe('after-clear')

    act(() => registry.disablePlugin(pluginId))
    act(() => postClearSetter('after-disable'))
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'state'))).toEqual({ value: 'after-clear' })
    clearPluginUiSharedCache(pluginId, { broadcast: false })
  })

  it('syncs usePersistCache per key, handles __proto__, short-circuits equal writes, and preserves legacy data on QuotaExceededError', () => {
    const { broadcastSync, emitSync } = installHostApiMocks()
    const registry = new UiPluginRegistry()
    const pluginId = 'fixture.persist-atomic'

    // 1. Failed migration under QuotaExceededError must preserve legacy bucket.
    cacheService.setPersist('plugin.ui_persist_cache', { [pluginId]: { draft: 'legacy-safe' } })
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })

    function PersistProbe({ keyName = 'draft' }: { readonly keyName?: string }) {
      const [val, setVal] = usePersistCache<string>(keyName, 'fallback')
      return (
        <div>
          <output data-testid="persist-val">{val}</output>
          <button type="button" onClick={() => setVal('next')}>
            write
          </button>
        </div>
      )
    }

    const first = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <PersistProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    expect(screen.getByTestId('persist-val').textContent).toBe('legacy-safe')
    // Legacy bucket MUST remain intact because destination save failed.
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({ [pluginId]: { draft: 'legacy-safe' } })
    first.unmount()

    // 2. Retry once storage space is available: legacy bucket retires only after verified save.
    setItemSpy.mockRestore()
    resetPluginUiPersistCacheForTests()

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <PersistProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    expect(screen.getByTestId('persist-val').textContent).toBe('legacy-safe')
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({})

    broadcastSync.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'write' }))
    expect(broadcastSync).toHaveBeenCalledTimes(1)
    expect(broadcastSync).toHaveBeenCalledWith({
      type: 'plugin-persist',
      key: pluginUiPersistCacheStorageKey(pluginId),
      entryKey: 'draft',
      value: 'next'
    })

    // Same-value write short-circuits without redundant broadcast.
    fireEvent.click(screen.getByRole('button', { name: 'write' }))
    expect(broadcastSync).toHaveBeenCalledTimes(1)

    // Key-level remote sync updates sibling key without erasing `draft`.
    act(() =>
      emitSync({
        type: 'plugin-persist',
        key: pluginUiPersistCacheStorageKey(pluginId),
        entryKey: '__proto__',
        value: 'proto-ok'
      })
    )
    expect(screen.getByTestId('persist-val').textContent).toBe('next')
  })
})
