import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defineEvent, PluginError } from '@cherrystudio/plugin-sdk'
import { cacheService } from '@data/CacheService'
import { installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import { PluginScopeProvider, usePersistCache, useSharedCache } from '@renderer/hooks/plugins/pluginScope'
import {
  clearPluginUiPersistCache,
  pluginUiPersistCacheEntryStorageKey,
  pluginUiPersistCacheStorageKey,
  readPluginUiPersistCacheEpoch,
  readPluginUiPersistCacheValue,
  resetPluginUiPersistCacheForTests,
  setPluginUiPersistCacheValue
} from '@renderer/services/plugins/pluginUiPersistCache'
import { clearPluginUiSharedCache, pluginUiSharedCacheEntryKey } from '@renderer/services/plugins/pluginUiSharedCache'
import { clearPluginUiCaches, UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { defineUiPlugin } from '@renderer/utils/pluginUi'
import type { CacheSyncMessage } from '@shared/data/cache/cacheTypes'

import { CherryPluginUiHostProvider } from '../CherryPluginUiHostProvider'
import { useVcsChanges } from '../versionControl/vcsChangesEvents'

vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')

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

  it('fences native control reads on clear, workspace change, disable and unmount', async () => {
    installHostApiMocks()
    const registry = new UiPluginRegistry()
    const pluginId = 'fixture.native'
    registry.registerPlugin(defineUiPlugin({ id: pluginId, setup() {} }), { enabled: true })
    const event = defineEvent<{ workspacePath: string }>(pluginId, 'changes')
    const pending: { resolve: (s: string) => void; signal: AbortSignal }[] = []
    function Probe({ path }: { path: string }) {
      const data = useVcsChanges(
        path,
        event,
        (_, signal) => new Promise<string>((resolve) => pending.push({ resolve, signal }))
      )
      return <output data-testid="current">{data}</output>
    }
    const app = (path: string) => (
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Probe path={path} />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    const view = render(app('/a'))
    expect(pending).toHaveLength(1)
    act(() => clearPluginUiCaches(pluginId, 'cache', registry, 1))
    expect(pending[0].signal.aborted).toBe(true)
    expect(pending).toHaveLength(2)
    view.rerender(app('/b'))
    expect(pending[1].signal.aborted).toBe(true)
    await act(async () => pending[2].resolve('current'))
    await act(async () => {
      pending[1].resolve('previous path')
      pending[0].resolve('before clear')
    })
    expect(screen.getByTestId('current')).toHaveTextContent('current')
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    act(() => registry.disablePlugin(pluginId))
    expect(pending[3].signal.aborted).toBe(true)
    await act(async () => pending[3].resolve('after disable'))
    expect(screen.getByTestId('current')).toBeEmptyDOMElement()
    view.unmount()
    expect(pending.at(-1)?.signal.aborted).toBe(true)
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
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'selected'))).toEqual({
      value: 'pr-1',
      cacheEpoch: 0
    })
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'filter'))).toEqual({
      value: 'open',
      cacheEpoch: 0
    })

    // Window-local unmount must NOT clear cross-window shared cache.
    view.unmount()
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'selected'))).toEqual({
      value: 'pr-1',
      cacheEpoch: 0
    })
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
    act(() => clearPluginUiCaches(pluginId, 'cache', registry, 1))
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
    expect(cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'state'))).toEqual({
      value: 'after-clear',
      cacheEpoch: 1
    })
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
      value: 'next',
      logicEpoch: 0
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

  it('rejects uncloneable or non-JSON usePersistCache values (including Date) before mutating state or notifying', () => {
    const { broadcastSync } = installHostApiMocks()
    const pluginId = 'fixture.persist-validate'
    setPluginUiPersistCacheValue(pluginId, 'pref', 'initial')
    broadcastSync.mockClear()

    expect(() => setPluginUiPersistCacheValue(pluginId, 'pref', { fn: () => 1 })).toThrowError(PluginError)
    expect(() => setPluginUiPersistCacheValue(pluginId, 'pref', { count: 1n })).toThrowError(PluginError)
    expect(() => setPluginUiPersistCacheValue(pluginId, 'pref', new Date('2026-12-27T00:00:00Z'))).toThrowError(
      PluginError
    )
    expect(() => setPluginUiPersistCacheValue(pluginId, 'pref', Number.NaN)).toThrowError(PluginError)
    expect(readPluginUiPersistCacheValue(pluginId, 'pref')).toBe('initial')
    expect(broadcastSync).not.toHaveBeenCalled()
  })

  it('preserves newer-epoch persistent writes when a delayed clear arrives in another window', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-logic-epoch'
    setPluginUiPersistCacheValue(pluginId, 'view', 'old-epoch-val')

    // Window A processes Clear Cache (boot-1, cacheEpoch 1), advances logicEpoch, and writes a new preference.
    clearPluginUiPersistCache(pluginId, {
      broadcast: false,
      clearToken: { bootId: 'boot-1', cacheEpoch: 1 }
    })
    setPluginUiPersistCacheValue(pluginId, 'view', 'new-epoch-val')
    expect(readPluginUiPersistCacheValue(pluginId, 'view')).toBe('new-epoch-val')

    // Window B processes the SAME Clear Cache (boot-1, cacheEpoch 1) late -> MUST NOT delete Window A's write.
    clearPluginUiPersistCache(pluginId, {
      broadcast: false,
      clearToken: { bootId: 'boot-1', cacheEpoch: 1 }
    })
    expect(readPluginUiPersistCacheValue(pluginId, 'view')).toBe('new-epoch-val')

    // Application restart still loads Window A's new-epoch write cleanly.
    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, 'view')).toBe('new-epoch-val')
  })

  it('keeps undefined reset retryable when tombstone write hits QuotaExceededError', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-tombstone-retry'
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { big_pref: 'legacy-val' }
    })

    const originalSetItem = Storage.prototype.setItem
    let failAllWrites = true
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (failAllWrites) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      return originalSetItem.call(this, key, value)
    })

    // Initial migration fails under quota -> legacy value remains in memory and legacy bucket.
    expect(readPluginUiPersistCacheValue(pluginId, 'big_pref')).toBe('legacy-val')

    // Resetting to undefined while quota is still full MUST NOT suppress a subsequent retry.
    setPluginUiPersistCacheValue(pluginId, 'big_pref', undefined)
    expect(readPluginUiPersistCacheValue(pluginId, 'big_pref')).toBe('legacy-val')

    // Space frees up -> retrying undefined succeeds and persists durable tombstone.
    failAllWrites = false
    setPluginUiPersistCacheValue(pluginId, 'big_pref', undefined)
    expect(readPluginUiPersistCacheValue(pluginId, 'big_pref')).toBeUndefined()

    // Restart migrates cleanly without resurrecting `big_pref`.
    spy.mockRestore()
    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, 'big_pref')).toBeUndefined()
  })

  it('prevents legacy resurrection after migration even if debounced CacheService has not flushed', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-sync-retire'
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { deleted_pref: 'legacy-deleted', kept_pref: 'legacy-kept' }
    })

    // First attempt hits quota on `kept_pref`, leaving legacy bucket active.
    const originalSetItem = Storage.prototype.setItem
    const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (value.includes('legacy-kept')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      return originalSetItem.call(this, key, value)
    })

    expect(readPluginUiPersistCacheValue(pluginId, 'deleted_pref')).toBe('legacy-deleted')
    setPluginUiPersistCacheValue(pluginId, 'deleted_pref', undefined)
    quotaSpy.mockRestore()

    // Simulate migration completing while a second window / crash still sees stale `plugin.ui_persist_cache`
    // because CacheService's debounced localStorage save has not flushed yet.
    const setPersistSpy = vi.spyOn(cacheService, 'setPersist').mockImplementation(() => {})
    try {
      resetPluginUiPersistCacheForTests()
      expect(readPluginUiPersistCacheValue(pluginId, 'kept_pref')).toBe('legacy-kept')
      expect(readPluginUiPersistCacheValue(pluginId, 'deleted_pref')).toBeUndefined()

      // Even though legacy `plugin.ui_persist_cache` was never flushed, durable `meta.r = 1` prevents resurrection.
      resetPluginUiPersistCacheForTests()
      expect(readPluginUiPersistCacheValue(pluginId, 'deleted_pref')).toBeUndefined()
      expect(readPluginUiPersistCacheValue(pluginId, 'kept_pref')).toBe('legacy-kept')
    } finally {
      setPersistSpy.mockRestore()
    }
  })

  it('rejects Electron-unsafe Blob, File, URL, and Error values in useSharedCache before mutating state', () => {
    installHostApiMocks()
    const registry = new UiPluginRegistry()
    const pluginId = 'fixture.shared-electron-unsafe'
    let setVal!: (next: unknown) => void

    function SharedProbe() {
      const [val, set] = useSharedCache<unknown>('upload', 'ok')
      setVal = set
      return <output data-testid="shared-unsafe">{String(val)}</output>
    }

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <SharedProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    expect(() => setVal(new Error('boom', { cause: 'details' }))).toThrowError(PluginError)
    if (typeof Blob === 'function') {
      expect(() => setVal(new Blob(['abc']))).toThrowError(PluginError)
    }
    if (typeof File === 'function') {
      expect(() => setVal(new File(['abc'], 'demo.txt'))).toThrowError(PluginError)
    }
    expect(() => setVal(new URL('https://example.com'))).toThrowError(PluginError)
    expect(screen.getByTestId('shared-unsafe').textContent).toBe('ok')
  })

  it('fences stale async usePersistCache setters captured before another window advances logicEpoch', () => {
    installHostApiMocks()
    const registryB = new UiPluginRegistry()
    const pluginId = 'fixture.persist-stale-setter'
    let capturedSetterB!: (next: string) => void

    function WindowBProbe() {
      const [val, set] = usePersistCache<string>('pref', 'init')
      capturedSetterB = set
      return <output data-testid="win-b-val">{val}</output>
    }

    render(
      <CherryPluginUiHostProvider registry={registryB}>
        <PluginScopeProvider pluginId={pluginId}>
          <WindowBProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Window A commits Clear Cache in shared localStorage before Window B receives IPC.
    clearPluginUiPersistCache(pluginId, {
      broadcast: false,
      clearToken: { bootId: 'boot-a', cacheEpoch: 1 }
    })

    // Window B's pre-clear async callback invokes its captured setter -> MUST be dropped, never written into e1.
    act(() => capturedSetterB('stale-pre-clear-value'))
    expect(readPluginUiPersistCacheValue(pluginId, 'pref')).toBeUndefined()

    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, 'pref')).toBeUndefined()
  })

  it('deduplicates full clearPluginUiCaches on duplicate (bootId, cacheEpoch) tokens and flushes persisted legacy bucket synchronously', () => {
    installHostApiMocks()
    const registry = new UiPluginRegistry()
    const pluginId = 'fixture.persist-settings-idempotent'
    let setShared!: (next: string) => void

    function SharedProbe() {
      const [val, set] = useSharedCache<string>('tab', 'init')
      setShared = set
      return <output data-testid="shared-dedup">{val}</output>
    }

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <SharedProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Seed legacy bucket AND flush it to localStorage first so synchronous removal is genuinely exercised.
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { legacyPref: 'old-legacy' }
    })
    expect(cacheService.flushPersistNow()).toBe(true)
    const seededRaw = JSON.parse(window.localStorage.getItem('cs_cache_persist') ?? '{}') as Record<string, unknown>
    expect((seededRaw['plugin.ui_persist_cache'] as Record<string, unknown> | undefined)?.[pluginId]).toEqual({
      legacyPref: 'old-legacy'
    })

    // 1. Provider handles Main broadcast with (boot-1, cacheEpoch 1).
    act(() => {
      clearPluginUiCaches(pluginId, 'cache', registry, 1, {
        broadcast: false,
        clearToken: { bootId: 'boot-1', cacheEpoch: 1 }
      })
    })
    expect(registry.getBarrier(pluginId).cacheEpoch).toBe(1)
    const rawPersist = JSON.parse(window.localStorage.getItem('cs_cache_persist') ?? '{}') as Record<string, unknown>
    expect((rawPersist['plugin.ui_persist_cache'] as Record<string, unknown> | undefined)?.[pluginId]).toBeUndefined()

    // 2. Write fresh shared + persist values right after the first clear delivery.
    act(() => setShared('fresh-tab'))
    setPluginUiPersistCacheValue(pluginId, 'pref', 'fresh-after-clear')
    expect(screen.getByTestId('shared-dedup').textContent).toBe('fresh-tab')

    // 3. Settings completion handler applies the SAME (boot-1, cacheEpoch 1) token -> MUST be a complete no-op
    // (does not advance barrier to 2 and does not wipe fresh shared/persist writes).
    act(() => {
      clearPluginUiCaches(pluginId, 'cache', registry, 1, {
        broadcast: false,
        clearToken: { bootId: 'boot-1', cacheEpoch: 1 }
      })
    })
    expect(registry.getBarrier(pluginId).cacheEpoch).toBe(1)
    expect(screen.getByTestId('shared-dedup').textContent).toBe('fresh-tab')
    expect(readPluginUiPersistCacheValue(pluginId, 'pref')).toBe('fresh-after-clear')

    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, 'pref')).toBe('fresh-after-clear')
    expect(readPluginUiPersistCacheValue(pluginId, 'legacyPref')).toBeUndefined()
  })

  it('shrinks legacy cs_cache_persist directly on disk and preserves CacheService dirty retry when unrelated pending writes exceed quota', () => {
    vi.useFakeTimers()
    try {
      installHostApiMocks()
      const pluginId = 'fixture.persist-quota-shrink'

      // 1. Seed a tiny legacy bucket on disk first.
      cacheService.setPersist('plugin.ui_persist_cache', {
        [pluginId]: { prMergeMethod: 'rebase' }
      })
      expect(cacheService.flushPersistNow()).toBe(true)

      // 2. Stage an unrelated pending large CacheService write (not yet flushed).
      cacheService.setPersist('plugin.ui_persist_cache', (prev) => ({
        ...prev,
        'fixture.unrelated': { huge: 'x'.repeat(2048) }
      }))

      // 3. Simulate tight quota: only strictly smaller cs_cache_persist writes fit; large snapshot & meta fail.
      const originalSetItem = Storage.prototype.setItem
      const initialDiskSize = (window.localStorage.getItem('cs_cache_persist') ?? '').length
      let quotaTight = true
      const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key: string,
        value: string
      ) {
        if (quotaTight && (key !== 'cs_cache_persist' || value.length >= initialDiskSize)) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError')
        }
        return originalSetItem.call(this, key, value)
      })

      try {
        clearPluginUiPersistCache(pluginId, {
          broadcast: false,
          clearToken: { bootId: 'boot-q', cacheEpoch: 1 }
        })

        // Surgical disk shrink removed `pluginId` from `cs_cache_persist` even though full flush & meta failed.
        const diskAfterClear = JSON.parse(window.localStorage.getItem('cs_cache_persist') ?? '{}') as Record<
          string,
          unknown
        >
        expect(
          (diskAfterClear['plugin.ui_persist_cache'] as Record<string, unknown> | undefined)?.[pluginId]
        ).toBeUndefined()

        // Restart under same quota -> legacy entry MUST NOT resurrect.
        resetPluginUiPersistCacheForTests()
        expect(readPluginUiPersistCacheValue(pluginId, 'prMergeMethod')).toBeUndefined()

        // Once quota frees up, CacheService's rescheduled debounced timer still saves the unrelated pending write!
        quotaTight = false
        vi.advanceTimersByTime(500)
        const diskAfterRetry = JSON.parse(window.localStorage.getItem('cs_cache_persist') ?? '{}') as Record<
          string,
          unknown
        >
        expect(
          (diskAfterRetry['plugin.ui_persist_cache'] as Record<string, unknown> | undefined)?.['fixture.unrelated']
        ).toEqual({ huge: 'x'.repeat(2048) })
      } finally {
        spy.mockRestore()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('reserves quota for clear metadata instead of flushing unrelated pending writes and keeps overlapping data/cache clear scopes distinct', () => {
    installHostApiMocks()
    const registry = new UiPluginRegistry()
    const pluginId = 'fixture.persist-reserve-meta'
    const clearedScopes: Array<'cache' | 'data'> = []
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        setup(ctx) {
          ctx.onCacheCleared((scope) => clearedScopes.push(scope))
        }
      })
    )

    // 1. Seed a legacy bucket on disk, then stage an unrelated pending write that WOULD fit on disk
    //    if flushed, leaving insufficient quota for the new epoch metadata.
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { legacyPref: 'x'.repeat(200) }
    })
    expect(cacheService.flushPersistNow()).toBe(true)

    cacheService.setPersist('plugin.ui_persist_cache', (prev) => ({
      ...prev,
      'fixture.unrelated': { filler: 'y'.repeat(180) }
    }))

    // Cap total localStorage bytes right above initialDiskSize so shrinking frees room for meta,
    // whereas flushing the unrelated pending write first would eat the freed space and block meta!
    const originalSetItem = Storage.prototype.setItem
    const currentTotalBytes = () => {
      let sum = 0
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i)!
        sum += k.length + (window.localStorage.getItem(k)?.length ?? 0)
      }
      return sum
    }
    const maxBytes = currentTotalBytes() + 20
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      const existing = this.getItem(key)
      const delta = value.length - (existing ? existing.length : -key.length)
      if (currentTotalBytes() + delta > maxBytes) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      return originalSetItem.call(this, key, value)
    })

    try {
      // Clear Cache (epoch 6) runs first: directly shrinks cs_cache_persist WITHOUT flushing unrelated write -> meta fits!
      clearPluginUiCaches(pluginId, 'cache', registry, 6, {
        broadcast: false,
        clearToken: { bootId: 'boot-overlap', cacheEpoch: 6 }
      })
      expect(registry.getBarrier(pluginId).cacheEpoch).toBe(6)
      expect(readPluginUiPersistCacheEpoch(pluginId)).toBe(1)

      // Release tight quota before testing post-clear write survival across overlapping Clear Data.
      spy.mockRestore()

      // Fresh write arrives after Clear Cache (epoch 6).
      setPluginUiPersistCacheValue(pluginId, 'afterCache', 'keep-me')
      expect(readPluginUiPersistCacheValue(pluginId, 'afterCache')).toBe('keep-me')

      // Overlapping Clear Data (captured earlier at epoch 5) finishes after Clear Cache (epoch 6):
      // MUST still notify 'data' listeners without wiping post-epoch-6 writes or bumping cacheEpoch to 7!
      clearPluginUiCaches(pluginId, 'data', registry, 5, {
        broadcast: false,
        clearToken: { bootId: 'boot-overlap', cacheEpoch: 5 }
      })
      expect(registry.getBarrier(pluginId).cacheEpoch).toBe(6)
      expect(readPluginUiPersistCacheValue(pluginId, 'afterCache')).toBe('keep-me')
      expect(clearedScopes).toEqual(['cache', 'data'])

      // Duplicate delivery of Clear Data (epoch 5) is skipped.
      clearPluginUiCaches(pluginId, 'data', registry, 5, {
        broadcast: false,
        clearToken: { bootId: 'boot-overlap', cacheEpoch: 5 }
      })
      expect(clearedScopes).toEqual(['cache', 'data'])
    } finally {
      spy.mockRestore()
    }
  })

  it('removes legacy unsuffixed single-bucket storage before meta write under quota and preserves last known epoch under blocked storage', () => {
    const { emitSync } = installHostApiMocks()
    const pluginId = 'fixture.persist-single-bucket-and-blocked'
    const singleBucketKey = pluginUiPersistCacheStorageKey(pluginId)
    window.localStorage.setItem(singleBucketKey, JSON.stringify({ draft: 'stale-single-bucket' }))

    // Simulate quota failure on every setItem (so meta cannot fit), while removeItem still works.
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    try {
      clearPluginUiPersistCache(pluginId, {
        broadcast: false,
        clearToken: { bootId: 'boot-sb', cacheEpoch: 1 }
      })
      // Single-bucket entry was removed even though meta write failed -> cannot resurrect on restart.
      expect(window.localStorage.getItem(singleBucketKey)).toBeNull()
    } finally {
      setItemSpy.mockRestore()
    }

    resetPluginUiPersistCacheForTests()
    expect(readPluginUiPersistCacheValue(pluginId, 'draft')).toBeUndefined()

    // Simulate blocked storage (SecurityError on accessing window.localStorage) AFTER a prior successful clear
    // already established logical epoch 1.
    const blockedPlugin = 'fixture.persist-security-error'
    setPluginUiPersistCacheValue(blockedPlugin, 'k', 'epoch-0-val')
    clearPluginUiPersistCache(blockedPlugin, {
      broadcast: false,
      clearToken: { bootId: 'boot-sec', cacheEpoch: 1 }
    })
    expect(readPluginUiPersistCacheEpoch(blockedPlugin)).toBe(1)
    setPluginUiPersistCacheValue(blockedPlugin, 'k', 'epoch-1-val')
    expect(readPluginUiPersistCacheValue(blockedPlugin, 'k')).toBe('epoch-1-val')

    const originalDesc = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Storage blocked', 'SecurityError')
      }
    })
    try {
      clearPluginUiPersistCache(blockedPlugin, {
        broadcast: false,
        clearToken: { bootId: 'boot-sec', cacheEpoch: 2 }
      })
      // In-memory entries are cleared best-effort, and logical epoch MUST stay at 1 (neither faked to 2 nor downgraded to 0).
      expect(readPluginUiPersistCacheValue(blockedPlugin, 'k')).toBeUndefined()
      expect(readPluginUiPersistCacheEpoch(blockedPlugin)).toBe(1)

      // A delayed cross-window epoch-0 sync message arriving while storage remains blocked MUST be dropped.
      emitSync({
        type: 'plugin-persist',
        key: pluginUiPersistCacheStorageKey(blockedPlugin),
        entryKey: 'k',
        value: 'delayed-epoch-0-ghost',
        logicEpoch: 0
      })
      expect(readPluginUiPersistCacheValue(blockedPlugin, 'k')).toBeUndefined()
    } finally {
      if (originalDesc) {
        Object.defineProperty(window, 'localStorage', originalDesc)
      }
    }
  })

  it('keeps authoritative mainCacheEpoch aligned across disable and re-enable so Main rejects delayed writes across Clear Cache', async () => {
    installHostApiMocks()
    const registry = new UiPluginRegistry()
    const pluginId = 'fixture.shared-epoch-drift'
    registry.registerPlugin(defineUiPlugin({ id: pluginId, setup() {} }), { enabled: false })

    // 1. Initial sync from Main: enabled at generation 1, mainCacheEpoch 0.
    await registry.sync(
      { id: pluginId, installState: 'installed-enabled', generation: 1, cacheEpoch: 0, revision: 1 },
      true
    )

    let capturedSetter!: (next: string) => void
    function SharedDriftProbe() {
      const [val, set] = useSharedCache<string>('tab', 'init')
      capturedSetter = set
      return <output data-testid="drift-val">{val}</output>
    }

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <SharedDriftProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // 2. Main disables plugin (bumping Main epoch 0 -> 1) and broadcasts state_changed(cacheEpoch: 1).
    await act(async () => {
      await registry.sync({
        id: pluginId,
        installState: 'installed-disabled',
        generation: 1,
        cacheEpoch: 1,
        revision: 2
      })
    })
    // Local renderer barrier advanced on disposal, while mainCacheEpoch MUST stay pinned to Main's 1.
    expect(registry.getBarrier(pluginId).mainCacheEpoch).toBe(1)

    // 3. Main re-enables plugin (generation 2, Main epoch STILL 1).
    await act(async () => {
      await registry.sync({
        id: pluginId,
        installState: 'installed-enabled',
        generation: 2,
        cacheEpoch: 1,
        revision: 3
      })
    })
    expect(registry.getBarrier(pluginId).mainCacheEpoch).toBe(1)

    // 4. Write captured before the next Clear Cache MUST carry cacheEpoch: 1 (NOT drifted 2),
    //    so when Main clears cache and advances to 2, Main's exact-match guard (1 === 2 -> false) rejects it.
    act(() => capturedSetter('before-clear-2'))
    const written = cacheService.getShared(pluginUiSharedCacheEntryKey(pluginId, 'tab')) as {
      readonly value: string
      readonly cacheEpoch: number
    }
    expect(written).toEqual({ value: 'before-clear-2', cacheEpoch: 1 })
    clearPluginUiSharedCache(pluginId, { broadcast: false })
  })
})
