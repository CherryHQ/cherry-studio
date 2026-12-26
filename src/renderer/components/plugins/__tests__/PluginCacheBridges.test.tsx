import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PluginError } from '@cherrystudio/plugin-sdk'
import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { defineUiPlugin, usePersistCache, useSharedCache } from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import {
  clearPluginUiPersistCache,
  pluginUiPersistCacheEntryStorageKey,
  pluginUiPersistCacheStorageKey,
  readPluginUiPersistCacheValue,
  resetPluginUiPersistCacheForTests,
  setPluginUiPersistCacheValue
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

  it('converges concurrent multi-window writes to distinct keys in localStorage across restarts', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-concurrent'

    // Both windows start from the same initial snapshot persisted to localStorage.
    setPluginUiPersistCacheValue(pluginId, 'issue_query_preferences', 'v1-issue')
    setPluginUiPersistCacheValue(pluginId, 'pr_query_preferences', 'v1-pr')

    // Window B hydrates the initial snapshot into its in-memory Map.
    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, 'issue_query_preferences')).toBe('v1-issue')
    expect(readPluginUiPersistCacheValue(pluginId, 'pr_query_preferences')).toBe('v1-pr')

    // Window A concurrently persists `issue_query_preferences = 'v2-issue'` before Window B receives IPC.
    window.localStorage.setItem(
      pluginUiPersistCacheEntryStorageKey(pluginId, 'issue_query_preferences'),
      JSON.stringify('v2-issue')
    )

    // Window B updates `pr_query_preferences` while its RAM still holds `v1-issue`.
    setPluginUiPersistCacheValue(pluginId, 'pr_query_preferences', 'v2-pr')

    // Reopen the application from cold localStorage — neither preference may be lost.
    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, 'issue_query_preferences')).toBe('v2-issue')
    expect(readPluginUiPersistCacheValue(pluginId, 'pr_query_preferences')).toBe('v2-pr')
  })

  it('rolls back partial per-key writes on QuotaExceededError during multi-key legacy migration', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-rollback'
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { first: 'ok', second: 'too-big' }
    })

    const originalSetItem = Storage.prototype.setItem
    let attempts = 0
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      attempts += 1
      if (attempts === 2) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      return originalSetItem.call(this, key, value)
    })

    expect(readPluginUiPersistCacheValue(pluginId, 'first')).toBe('ok')
    // Partial write for `first` was rolled back and legacy bucket remains intact.
    expect(window.localStorage.getItem(pluginUiPersistCacheEntryStorageKey(pluginId, 'first'))).toBeNull()
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
      [pluginId]: { first: 'ok', second: 'too-big' }
    })
    spy.mockRestore()
  })

  it('recovers remaining legacy keys after a failed migration followed by a small new-format write', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-recover-after-partial-write'
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { query_pref: 'legacy-query', view_mode: 'legacy-view' }
    })

    // 1. Initial migration exceeds quota and rolls back, leaving legacy bucket intact.
    const originalSetItem = Storage.prototype.setItem
    const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (value.includes('legacy-query')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      return originalSetItem.call(this, key, value)
    })

    expect(readPluginUiPersistCacheValue(pluginId, 'view_mode')).toBe('legacy-view')
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
      [pluginId]: { query_pref: 'legacy-query', view_mode: 'legacy-view' }
    })

    // 2. User changes a small view setting that fits in storage before restarting.
    setPluginUiPersistCacheValue(pluginId, 'view_mode', 'compact')
    expect(window.localStorage.getItem(pluginUiPersistCacheEntryStorageKey(pluginId, 'view_mode'))).toBe(
      JSON.stringify({ v: 'compact' })
    )

    // 3. Space becomes available and the app restarts: remaining legacy keys MUST still migrate
    //    without clobbering the newer `view_mode = 'compact'` per-key entry.
    quotaSpy.mockRestore()
    resetPluginUiPersistCacheForTests()

    expect(readPluginUiPersistCacheValue(pluginId, 'view_mode')).toBe('compact')
    expect(readPluginUiPersistCacheValue(pluginId, 'query_pref')).toBe('legacy-query')
    expect(window.localStorage.getItem(pluginUiPersistCacheEntryStorageKey(pluginId, 'query_pref'))).toBe(
      JSON.stringify({ v: 'legacy-query' })
    )
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({})

    // 4. Explicit clear also retires any unmigrated legacy bucket so cleared data never resurrects.
    cacheService.setPersist('plugin.ui_persist_cache', { [pluginId]: { stale: 'should-stay-cleared' } })
    clearPluginUiPersistCache(pluginId, { broadcast: false })
    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, 'stale')).toBeUndefined()
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({})
  })

  it('does not resurrect a legacy key reset to undefined after failed migration', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-undefined-tombstone'
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { big_pref: 'legacy-big', other_pref: 'legacy-other' }
    })

    const originalSetItem = Storage.prototype.setItem
    const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (value.includes('legacy-big')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      return originalSetItem.call(this, key, value)
    })

    expect(readPluginUiPersistCacheValue(pluginId, 'big_pref')).toBe('legacy-big')

    // User resets `big_pref` to undefined and writes another small key before restarting.
    setPluginUiPersistCacheValue(pluginId, 'big_pref', undefined)
    setPluginUiPersistCacheValue(pluginId, 'small_pref', 'ok')
    expect(readPluginUiPersistCacheValue(pluginId, 'big_pref')).toBeUndefined()

    // Restart with space available: `big_pref` stays undefined while `other_pref` migrates cleanly.
    quotaSpy.mockRestore()
    resetPluginUiPersistCacheForTests()

    expect(readPluginUiPersistCacheValue(pluginId, 'big_pref')).toBeUndefined()
    expect(readPluginUiPersistCacheValue(pluginId, 'other_pref')).toBe('legacy-other')
    expect(readPluginUiPersistCacheValue(pluginId, 'small_pref')).toBe('ok')
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({})
    // Tombstone cleaned up once legacy bucket retired.
    expect(window.localStorage.getItem(pluginUiPersistCacheEntryStorageKey(pluginId, 'big_pref'))).toBeNull()
  })

  it('preserves BOM-prefixed keys distinctly from non-BOM legacy keys during migration', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-bom'
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { pref: 'plain-value' }
    })
    window.localStorage.setItem(
      pluginUiPersistCacheEntryStorageKey(pluginId, '\uFEFFpref'),
      JSON.stringify({ v: 'bom-value' })
    )

    expect(readPluginUiPersistCacheValue(pluginId, '\uFEFFpref')).toBe('bom-value')
    expect(readPluginUiPersistCacheValue(pluginId, 'pref')).toBe('plain-value')

    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, '\uFEFFpref')).toBe('bom-value')
    expect(readPluginUiPersistCacheValue(pluginId, 'pref')).toBe('plain-value')
  })

  it('rejects uncloneable or non-JSON usePersistCache values before mutating state or notifying', () => {
    const { broadcastSync } = installHostApiMocks()
    const pluginId = 'fixture.persist-validate'
    setPluginUiPersistCacheValue(pluginId, 'pref', 'initial')
    broadcastSync.mockClear()

    expect(() => setPluginUiPersistCacheValue(pluginId, 'pref', { fn: () => 1 })).toThrowError(PluginError)
    expect(() => setPluginUiPersistCacheValue(pluginId, 'pref', { count: 1n })).toThrowError(PluginError)
    expect(readPluginUiPersistCacheValue(pluginId, 'pref')).toBe('initial')
    expect(broadcastSync).not.toHaveBeenCalled()
  })
})
