import { EventEmitter } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

const {
  cacheGetPersist,
  cacheSetPersist,
  historyList,
  historyListAfterCursor,
  historyClear,
  historyDelete,
  historyDeleteByIds,
  historyDeleteByUrl,
  historyImportVisits,
  isNativeMigrationCompleted,
  setNativeMigrationCompleted,
  notifyChange
} = vi.hoisted(() => ({
  cacheGetPersist: vi.fn(),
  cacheSetPersist: vi.fn(),
  historyList: vi.fn(),
  historyListAfterCursor: vi.fn(),
  historyClear: vi.fn(),
  historyDelete: vi.fn(),
  historyDeleteByIds: vi.fn((ids: string[]) => ids.length),
  historyDeleteByUrl: vi.fn(() => 1),
  historyImportVisits: vi.fn(),
  isNativeMigrationCompleted: vi.fn(() => false),
  setNativeMigrationCompleted: vi.fn(),
  notifyChange: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((token: string) => {
      if (token === 'CacheService') {
        return {
          getPersist: cacheGetPersist,
          setPersist: cacheSetPersist
        }
      }
      throw new Error(`Unexpected token: ${token}`)
    })
  }
}))

vi.mock('@data/services/BrowserHistoryService', () => ({
  browserHistoryService: {
    list: historyList,
    listAfterCursor: historyListAfterCursor,
    clear: historyClear,
    delete: historyDelete,
    deleteByIds: historyDeleteByIds,
    deleteByUrl: historyDeleteByUrl,
    importVisits: historyImportVisits,
    isNativeMigrationCompleted,
    setNativeMigrationCompleted
  }
}))

vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: notifyChange
}))

import { NativeBrowserHistoryBridge } from '../NativeBrowserHistoryBridge'

const ORIGINAL_VERSIONS_DESCRIPTOR = Object.getOwnPropertyDescriptor(process, 'versions')

function stubProcessVersions(extra: Record<string, string | undefined>) {
  const base = { ...(ORIGINAL_VERSIONS_DESCRIPTOR?.value ?? process.versions) }
  delete (base as Record<string, string | undefined>)['cherry-browser-api']
  Object.defineProperty(process, 'versions', {
    value: { ...base, ...extra },
    configurable: true
  })
}

describe('NativeBrowserHistoryBridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    let migratedState = false
    isNativeMigrationCompleted.mockImplementation(() => migratedState)
    setNativeMigrationCompleted.mockImplementation((value: boolean) => {
      migratedState = Boolean(value)
    })
    historyClear.mockImplementation((options?: { markNativeMigrated?: boolean }) => {
      if (options?.markNativeMigrated !== undefined) {
        migratedState = Boolean(options.markNativeMigrated)
      }
    })
    cacheGetPersist.mockImplementation((key: string) => {
      if (key === 'browser.favicons') return { 'https://example.com': 'data:image/png;base64,fav' }
      return undefined
    })
    historyList.mockReturnValue({ items: [], hasMore: false, nextCursor: null })
    historyListAfterCursor.mockReturnValue({ items: [], hasMore: false })
  })

  afterEach(() => {
    if (ORIGINAL_VERSIONS_DESCRIPTOR) {
      Object.defineProperty(process, 'versions', ORIGINAL_VERSIONS_DESCRIPTOR)
    }
  })

  it('enables native session.history, forwards events, migrates legacy rows once, and enriches favicons', async () => {
    stubProcessVersions({ 'cherry-browser-api': '1.1.0' })
    const historyApi = Object.assign(new EventEmitter(), {
      enable: vi.fn(),
      query: vi.fn(async () => [
        {
          id: '10',
          url: 'https://example.com/docs',
          title: 'Example Docs',
          lastVisitTime: 1_700_000_000_000,
          visitCount: 5,
          typedCount: 2
        }
      ]),
      autocomplete: vi.fn(async () => [
        {
          id: '10',
          url: 'https://example.com/docs',
          title: 'Example Docs',
          lastVisitTime: 1_700_000_000_000,
          visitCount: 5,
          typedCount: 2
        }
      ]),
      getVisits: vi.fn(async (): Promise<Array<{ visitId: string; visitTime: number; transition: string }>> => []),
      addUrl: vi.fn(async () => {}),
      deleteUrl: vi.fn(async () => {}),
      deleteRange: vi.fn(async () => {}),
      deleteAll: vi.fn(async () => {})
    })
    const ses = { history: historyApi } as unknown as Electron.Session

    historyListAfterCursor.mockReturnValue({
      items: [{ id: 'legacy-1', url: 'https://legacy.test/', title: 'Legacy', visitedAt: 1_699_000_000_000 }],
      hasMore: false
    })

    const bridge = new NativeBrowserHistoryBridge()
    const detach = bridge.attachSession(ses)

    expect(bridge.isNativeActive).toBe(true)
    expect(historyApi.enable).toHaveBeenCalledWith({ recordWebviews: true })

    // Pass 1 inserts missing rows; pass 2 confirms durability before marking migrated=true.
    await expect(bridge.migrateLegacyHistoryIfNeeded()).resolves.toEqual({ migrated: 1, skipped: false })
    expect(setNativeMigrationCompleted).not.toHaveBeenCalledWith(true)

    historyApi.getVisits.mockResolvedValueOnce([
      { visitId: 'v-legacy-1', visitTime: 1_699_000_000_000, transition: 'imported' }
    ])
    await expect(bridge.migrateLegacyHistoryIfNeeded()).resolves.toEqual({ migrated: 0, skipped: false })
    expect(setNativeMigrationCompleted).toHaveBeenCalledWith(true)

    // Pass 3 short-circuits once confirmed.
    historyListAfterCursor.mockClear()
    await expect(bridge.migrateLegacyHistoryIfNeeded()).resolves.toEqual({ migrated: 0, skipped: false })
    expect(historyListAfterCursor).not.toHaveBeenCalled()

    expect(historyApi.addUrl).toHaveBeenCalledTimes(1)
    expect(historyApi.addUrl).toHaveBeenCalledWith({
      url: 'https://legacy.test/',
      title: 'Legacy',
      visitTime: 1_699_000_000_000,
      transition: 'imported'
    })
    expect(historyDeleteByIds).not.toHaveBeenCalled()
    expect(historyDelete).not.toHaveBeenCalled()

    historyApi.emit('visited', { url: 'https://example.com/docs' })
    historyApi.emit('visit-removed', { urls: ['https://example.com/docs'], allHistory: false })
    expect(notifyChange).toHaveBeenCalledTimes(2)
    expect(notifyChange).toHaveBeenCalledWith([{ endpoint: '/browser-visits', kind: 'membership' }])

    const suggested = await bridge.autocomplete('exam', 5)
    expect(historyApi.autocomplete).toHaveBeenCalledWith('exam', 5)
    expect(suggested[0]?.favicon).toBe('data:image/png;base64,fav')

    const searched = await bridge.search({ query: 'docs', limit: 15, startTime: 100, endTime: 200 })
    expect(historyApi.query).toHaveBeenCalledWith({
      text: 'docs',
      maxResults: 15,
      startTime: 100,
      endTime: 200
    })
    expect(searched[0]?.favicon).toBe('data:image/png;base64,fav')

    historyApi.query.mockResolvedValueOnce([
      {
        id: '10',
        url: 'https://example.com/docs',
        title: 'Example Docs',
        lastVisitTime: 1_700_000_000_000,
        visitCount: 5,
        typedCount: 2
      },
      {
        id: '11',
        url: 'https://example.com/second',
        title: 'Second',
        lastVisitTime: 1_699_000_000_000,
        visitCount: 1,
        typedCount: 0
      }
    ])
    const listed = await bridge.listVisits({ offset: 0, limit: 1 })
    expect(listed.hasMore).toBe(true)
    expect(listed.nextCursor).toBe('1699999999999')
    expect(listed.items).toHaveLength(1)
    expect(z.uuid().safeParse(listed.items[0].id).success).toBe(true)
    expect(listed.items[0]).toMatchObject({
      url: 'https://example.com/docs',
      title: 'Example Docs',
      source: 'native',
      favicon: 'data:image/png;base64,fav'
    })

    await bridge.deleteVisitById(listed.items[0].id)
    expect(historyApi.deleteUrl).toHaveBeenCalledWith('https://example.com/docs')
    expect(historyDeleteByUrl).toHaveBeenCalledWith('https://example.com/docs')

    const importedCount = await bridge.importVisits([
      { url: 'https://imported.example/', title: 'Imported', visitedAt: 1_698_000_000_000, source: 'chrome' },
      { url: 'javascript:alert(1)', title: 'Bad', visitedAt: 1_698_000_000_000, source: 'chrome' }
    ])
    expect(importedCount).toBe(1)
    expect(historyImportVisits).not.toHaveBeenCalled()
    expect(historyApi.addUrl).toHaveBeenCalledWith({
      url: 'https://imported.example/',
      title: 'Imported',
      visitTime: 1_698_000_000_000,
      transition: 'imported'
    })

    await bridge.clear()
    expect(historyApi.deleteAll).toHaveBeenCalledTimes(1)
    expect(historyClear).toHaveBeenCalledTimes(1)

    detach()
    expect(bridge.isNativeActive).toBe(false)
    historyApi.emit('visited', { url: 'https://example.com/after-detach' })
    expect(notifyChange).toHaveBeenCalledTimes(2)
  })

  it('falls back cleanly to SQLite BrowserHistoryService on upstream Electron without session.history', async () => {
    stubProcessVersions({})
    const ses = {} as Electron.Session

    historyList.mockReturnValue({
      items: [
        {
          id: 'row-1',
          url: 'https://older.example/',
          title: 'Older',
          visitedAt: 500,
          favicon: 'data:image/png;base64,old'
        },
        {
          id: 'row-2',
          url: 'https://in-range.example/',
          title: 'In Range',
          visitedAt: 1500
        }
      ],
      hasMore: false,
      nextCursor: null
    })

    const bridge = new NativeBrowserHistoryBridge()
    const detach = bridge.attachSession(ses)

    expect(bridge.isNativeActive).toBe(false)

    const ac = await bridge.autocomplete('range', 5)
    expect(historyList).toHaveBeenCalledWith({ search: 'range', limit: 5, offset: 0 })
    expect(ac).toHaveLength(2)

    const searched = await bridge.search({ query: 'example', limit: 10, startTime: 1000, endTime: 2000 })
    expect(historyList).toHaveBeenCalledWith(
      { search: 'example', limit: 10, offset: 0 },
      { startTime: 1000, endTime: 2000 }
    )
    expect(searched).toEqual([
      {
        id: 'row-2',
        url: 'https://in-range.example/',
        title: 'In Range',
        lastVisitTime: 1500,
        visitCount: 1,
        typedCount: 0
      }
    ])

    await bridge.clear()
    expect(historyClear).toHaveBeenCalledTimes(1)
    detach()
  })

  it('reconciles crashes, exact-ms multiplicity, and older degraded imports with two-pass confirmation', async () => {
    stubProcessVersions({ 'cherry-browser-api': '1.1.0' })
    const rows = [
      { id: 'r1', url: 'https://one.example/', title: 'One', visitedAt: 100 },
      { id: 'r2', url: 'https://two.example/', title: 'Two-A', visitedAt: 1000 },
      { id: 'r2b', url: 'https://two.example/', title: 'Two-B', visitedAt: 1200 },
      { id: 'r3', url: 'https://already.example/', title: 'Already', visitedAt: 300 }
    ]
    const nativeVisits = new Map<string, Array<{ visitId: string; visitTime: number; transition: string }>>([
      ['https://already.example/', [{ visitId: 'v1', visitTime: 300, transition: 'link' }]]
    ])
    const added: Array<{ url: string; visitTime: number }> = []
    let failSecond = true

    historyListAfterCursor.mockImplementation((cursor: { visitedAt: number; id: string } | null) => ({
      items: rows
        .slice()
        .sort((a, b) => a.visitedAt - b.visitedAt || a.id.localeCompare(b.id))
        .filter(
          (row) =>
            !cursor || row.visitedAt > cursor.visitedAt || (row.visitedAt === cursor.visitedAt && row.id > cursor.id)
        ),
      hasMore: false
    }))

    const historyApi = Object.assign(new EventEmitter(), {
      enable: vi.fn(),
      query: vi.fn(async () => []),
      autocomplete: vi.fn(async () => []),
      getVisits: vi.fn(async (url: string) => nativeVisits.get(url) ?? []),
      addUrl: vi.fn(async (entry: { url: string; visitTime?: number }) => {
        if (failSecond && entry.url === 'https://two.example/') {
          failSecond = false
          throw new Error('DB write failed')
        }
        const visitTime = entry.visitTime ?? 0
        added.push({ url: entry.url, visitTime })
        const listForUrl = nativeVisits.get(entry.url) ?? []
        listForUrl.push({ visitId: `v-${added.length}`, visitTime, transition: 'imported' })
        nativeVisits.set(entry.url, listForUrl)
      }),
      deleteUrl: vi.fn(async () => {}),
      deleteRange: vi.fn(async () => {}),
      deleteAll: vi.fn(async () => {})
    })

    const bridge = new NativeBrowserHistoryBridge()
    bridge.attachSession({ history: historyApi } as unknown as Electron.Session)

    // Pass 1 crashes partway: r1 persisted in native, flag stays false.
    await expect(bridge.migrateLegacyHistoryIfNeeded()).rejects.toThrow('DB write failed')
    expect(added).toEqual([{ url: 'https://one.example/', visitTime: 100 }])
    expect(historyDeleteByIds).not.toHaveBeenCalled()
    expect(setNativeMigrationCompleted).not.toHaveBeenCalledWith(true)

    // Retry migrates both r2 (1000ms) and r2b (1200ms) without collapsing within +-1000ms.
    await expect(bridge.migrateLegacyHistoryIfNeeded()).resolves.toEqual({ migrated: 2, skipped: false })
    expect(added).toEqual([
      { url: 'https://one.example/', visitTime: 100 },
      { url: 'https://two.example/', visitTime: 1000 },
      { url: 'https://two.example/', visitTime: 1200 }
    ])
    expect(setNativeMigrationCompleted).not.toHaveBeenCalledWith(true)

    // Crash simulation: native DB lost uncheckpointed r2b (1200ms) before periodic flush.
    nativeVisits.set('https://two.example/', [{ visitId: 'v-2', visitTime: 1000, transition: 'imported' }])
    await expect(bridge.migrateLegacyHistoryIfNeeded()).resolves.toEqual({ migrated: 1, skipped: false })
    expect(setNativeMigrationCompleted).not.toHaveBeenCalledWith(true)

    // Clean second confirmation pass finds zero gaps and persists app_state migrated=true.
    await expect(bridge.migrateLegacyHistoryIfNeeded()).resolves.toEqual({ migrated: 0, skipped: false })
    expect(setNativeMigrationCompleted).toHaveBeenCalledWith(true)

    // Degraded historical import resets migrated=false even when visitedAt is older than prior rows.
    setNativeMigrationCompleted(false)
    rows.push({ id: 'r0', url: 'https://old-degraded-import.example/', title: 'Old Import', visitedAt: 50 })
    await expect(bridge.migrateLegacyHistoryIfNeeded()).resolves.toEqual({ migrated: 1, skipped: false })
    expect(added.at(-1)).toEqual({ url: 'https://old-degraded-import.example/', visitTime: 50 })
  })

  it('cancels and awaits an in-flight legacy migration when clear() is called', async () => {
    stubProcessVersions({ 'cherry-browser-api': '1.1.0' })
    let resolveVisits!: (value: Array<{ visitId: string; visitTime: number; transition: string }>) => void
    const pendingVisits = new Promise<Array<{ visitId: string; visitTime: number; transition: string }>>((resolve) => {
      resolveVisits = resolve
    })
    const addUrl = vi.fn(async () => {})
    const deleteAll = vi.fn(async () => {})
    const historyApi = Object.assign(new EventEmitter(), {
      enable: vi.fn(),
      query: vi.fn(async () => []),
      autocomplete: vi.fn(async () => []),
      getVisits: vi.fn(() => pendingVisits),
      addUrl,
      deleteUrl: vi.fn(async () => {}),
      deleteRange: vi.fn(async () => {}),
      deleteAll
    })

    historyListAfterCursor.mockReturnValue({
      items: [
        { id: 'r1', url: 'https://one.example/', title: 'One', visitedAt: 100 },
        { id: 'r2', url: 'https://two.example/', title: 'Two', visitedAt: 200 }
      ],
      hasMore: false
    })

    const bridge = new NativeBrowserHistoryBridge()
    bridge.attachSession({ history: historyApi } as unknown as Electron.Session)

    const clearPromise = bridge.clear()
    await Promise.resolve()
    expect(deleteAll).not.toHaveBeenCalled()

    resolveVisits([])
    await clearPromise

    expect(addUrl).not.toHaveBeenCalled()
    expect(deleteAll).toHaveBeenCalledTimes(1)
    expect(historyClear).toHaveBeenCalledWith({ markNativeMigrated: true })
  })
})
