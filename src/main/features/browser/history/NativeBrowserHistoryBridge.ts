import { createHash } from 'node:crypto'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { browserHistoryService, type BrowserVisitInput } from '@data/services/BrowserHistoryService'
import { loggerService } from '@logger'
import type { BrowserVisit, ListBrowserVisitsQuery } from '@shared/data/api/schemas/browserVisits'
import type { BrowserHistoryItem } from '@shared/ipc/schemas/browser'

import {
  addNativeSessionHistoryUrl,
  autocompleteNativeSessionHistory,
  clearNativeSessionHistory,
  deleteNativeSessionHistoryUrl,
  enableNativeSessionHistory,
  getNativeSessionHistoryVisits,
  queryNativeSessionHistory,
  subscribeNativeSessionHistory
} from '../native/nativeHistoryAdapter'

const logger = loggerService.withContext('NativeBrowserHistoryBridge')

export function nativeHistoryVisitId(url: string): string {
  const hash = createHash('sha256').update(url).digest()
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function isSupportedHistoryUrl(rawUrl: string): boolean {
  try {
    const { protocol } = new URL(rawUrl)
    return protocol === 'http:' || protocol === 'https:' || protocol === 'file:'
  } catch {
    return false
  }
}

function faviconForUrl(icons: Record<string, string>, rawUrl: string): string | undefined {
  try {
    return icons[new URL(rawUrl).origin]
  } catch {
    return undefined
  }
}

function enrichWithFavicons(items: Omit<BrowserHistoryItem, 'favicon'>[]): BrowserHistoryItem[] {
  const icons = application.get('CacheService').getPersist('browser.favicons')
  return items.map((item) => {
    const favicon = faviconForUrl(icons, item.url)
    return favicon ? { ...item, favicon } : { ...item }
  })
}

export class NativeBrowserHistoryBridge {
  private attachedSession?: Electron.Session
  private nativeActive = false
  private migrationPromise?: Promise<{ migrated: number; skipped: boolean }>
  private mutationEpoch = 0
  private readonly urlById = new Map<string, string>()

  get isNativeActive(): boolean {
    return this.nativeActive
  }

  attachSession(ses: Electron.Session): () => void {
    this.attachedSession = ses
    this.nativeActive = enableNativeSessionHistory(ses, { recordWebviews: true })
    if (!this.nativeActive) {
      return () => {
        this.attachedSession = undefined
      }
    }

    const unsubscribe = subscribeNativeSessionHistory(ses, {
      onVisited: () => {
        notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership' }])
      },
      onVisitRemoved: () => {
        notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership' }])
      }
    })

    void this.migrateLegacyHistoryIfNeeded().catch((error) => {
      logger.warn('Failed to migrate legacy browser history into native session.history', { error })
    })

    return () => {
      this.mutationEpoch++
      unsubscribe()
      this.attachedSession = undefined
      this.nativeActive = false
    }
  }

  migrateLegacyHistoryIfNeeded(): Promise<{ migrated: number; skipped: boolean }> {
    if (this.migrationPromise) return this.migrationPromise
    const promise = this.runLegacyMigration().finally(() => {
      if (this.migrationPromise === promise) {
        this.migrationPromise = undefined
      }
    })
    this.migrationPromise = promise
    return promise
  }

  private async runLegacyMigration(): Promise<{ migrated: number; skipped: boolean }> {
    const epoch = this.mutationEpoch
    if (!this.nativeActive || !this.attachedSession) {
      return { migrated: 0, skipped: true }
    }
    if (browserHistoryService.isNativeMigrationCompleted()) {
      return { migrated: 0, skipped: false }
    }

    let cursor: { visitedAt: number; id: string } | null = null
    let migrated = 0
    const remainingCountsByUrl = new Map<string, Map<number, number>>()

    while (true) {
      if (this.mutationEpoch !== epoch || !this.nativeActive || !this.attachedSession) {
        return { migrated, skipped: true }
      }
      const page = browserHistoryService.listAfterCursor(cursor, 500)
      if (!page.items.length) break

      for (const row of page.items) {
        if (this.mutationEpoch !== epoch || !this.nativeActive || !this.attachedSession) {
          return { migrated, skipped: true }
        }
        if (isSupportedHistoryUrl(row.url)) {
          let counts = remainingCountsByUrl.get(row.url)
          if (!counts) {
            const existing = await getNativeSessionHistoryVisits(this.attachedSession, row.url)
            if (this.mutationEpoch !== epoch || !this.nativeActive || !this.attachedSession) {
              return { migrated, skipped: true }
            }
            counts = new Map<number, number>()
            for (const visit of existing) {
              const visitMs = Math.round(visit.visitTime)
              counts.set(visitMs, (counts.get(visitMs) ?? 0) + 1)
            }
            remainingCountsByUrl.set(row.url, counts)
          }

          const visitMs = Math.round(row.visitedAt)
          const remaining = counts.get(visitMs) ?? 0
          if (remaining > 0) {
            counts.set(visitMs, remaining - 1)
          } else {
            await addNativeSessionHistoryUrl(this.attachedSession, {
              url: row.url,
              title: row.title,
              visitTime: row.visitedAt,
              transition: 'imported'
            })
            if (this.mutationEpoch !== epoch || !this.nativeActive || !this.attachedSession) {
              return { migrated, skipped: true }
            }
            migrated++
          }
        }
        cursor = { visitedAt: row.visitedAt, id: row.id }
      }

      if (!page.hasMore) break
    }

    if (this.mutationEpoch !== epoch || !this.nativeActive || !this.attachedSession) {
      return { migrated, skipped: true }
    }
    // Confirm on a clean second pass because HistoryBackend commits transactions periodically.
    if (migrated === 0) {
      browserHistoryService.setNativeMigrationCompleted(true)
    }
    return { migrated, skipped: false }
  }

  async listVisits(query: ListBrowserVisitsQuery): Promise<{
    items: BrowserVisit[]
    hasMore: boolean
    nextCursor?: string
  }> {
    if (!this.nativeActive || !this.attachedSession) {
      return browserHistoryService.list(query)
    }

    const parsedCursor = query.cursor ? Number(query.cursor) : undefined
    const endTime =
      parsedCursor !== undefined && Number.isFinite(parsedCursor) && parsedCursor > 0 ? parsedCursor : undefined
    const fetchLimit = Math.min(5000, query.offset + query.limit + 1)
    const rows = await queryNativeSessionHistory(this.attachedSession, {
      text: query.search?.trim() || undefined,
      ...(endTime !== undefined ? { endTime } : {}),
      maxResults: fetchLimit
    })

    const hasMore = rows.length > query.offset + query.limit
    const pageRows = rows.slice(query.offset, query.offset + query.limit)
    const enriched = enrichWithFavicons(pageRows)
    const items: BrowserVisit[] = enriched.map((row) => {
      const id = nativeHistoryVisitId(row.url)
      this.urlById.set(id, row.url)
      return {
        id,
        url: row.url,
        title: row.title || row.url,
        visitedAt: Math.round(row.lastVisitTime),
        source: 'native',
        ...(row.favicon ? { favicon: row.favicon } : {})
      }
    })
    const nextCursor =
      hasMore && pageRows.length > 0 ? String(Math.floor(pageRows[pageRows.length - 1].lastVisitTime) - 1) : undefined

    return {
      items,
      hasMore,
      ...(nextCursor ? { nextCursor } : {})
    }
  }

  async deleteVisitById(id: string): Promise<void> {
    this.mutationEpoch++
    await this.migrationPromise?.catch(() => {})

    if (!this.nativeActive || !this.attachedSession) {
      browserHistoryService.delete(id)
      return
    }

    let url = this.urlById.get(id)
    if (!url) {
      const rows = await queryNativeSessionHistory(this.attachedSession, { maxResults: 5000 })
      const matched = rows.find((row) => nativeHistoryVisitId(row.url) === id)
      url = matched?.url
    }
    if (!url) return

    await deleteNativeSessionHistoryUrl(this.attachedSession, url)
    this.urlById.delete(id)
    browserHistoryService.deleteByUrl(url)
  }

  async importVisits(visits: BrowserVisitInput[]): Promise<number> {
    if (!this.nativeActive || !this.attachedSession) {
      return browserHistoryService.importVisits(visits)
    }

    let imported = 0
    for (const visit of visits) {
      if (!isSupportedHistoryUrl(visit.url)) continue
      await addNativeSessionHistoryUrl(this.attachedSession, {
        url: visit.url,
        title: visit.title,
        visitTime: Number.isFinite(visit.visitedAt) ? visit.visitedAt : undefined,
        transition: 'imported'
      })
      imported++
    }
    return imported
  }

  async autocomplete(prefix: string, limit = 10): Promise<BrowserHistoryItem[]> {
    const bounded = Math.max(1, Math.min(50, limit))
    if (this.nativeActive && this.attachedSession) {
      const rows = await autocompleteNativeSessionHistory(this.attachedSession, prefix, bounded)
      return enrichWithFavicons(rows)
    }

    const fallback = browserHistoryService.list({ search: prefix, limit: bounded, offset: 0 })
    return fallback.items.map((item) => ({
      id: item.id,
      url: item.url,
      title: item.title,
      lastVisitTime: item.visitedAt,
      visitCount: 1,
      typedCount: 0,
      ...(item.favicon ? { favicon: item.favicon } : {})
    }))
  }

  async search(options: {
    query?: string
    limit?: number
    startTime?: number
    endTime?: number
  }): Promise<BrowserHistoryItem[]> {
    const bounded = Math.max(1, Math.min(100, options.limit ?? 20))
    if (this.nativeActive && this.attachedSession) {
      const rows = await queryNativeSessionHistory(this.attachedSession, {
        text: options.query,
        startTime: options.startTime,
        endTime: options.endTime,
        maxResults: bounded
      })
      return enrichWithFavicons(rows)
    }

    const fallback = browserHistoryService.list(
      { search: options.query, limit: bounded, offset: 0 },
      { startTime: options.startTime, endTime: options.endTime }
    )
    return fallback.items
      .filter((item) => {
        if (options.startTime !== undefined && item.visitedAt < options.startTime) return false
        if (options.endTime !== undefined && item.visitedAt > options.endTime) return false
        return true
      })
      .map((item) => ({
        id: item.id,
        url: item.url,
        title: item.title,
        lastVisitTime: item.visitedAt,
        visitCount: 1,
        typedCount: 0,
        ...(item.favicon ? { favicon: item.favicon } : {})
      }))
  }

  async clear(): Promise<void> {
    this.mutationEpoch++
    await this.migrationPromise?.catch(() => {})

    if (this.nativeActive && this.attachedSession) {
      await clearNativeSessionHistory(this.attachedSession)
    }
    this.urlById.clear()
    browserHistoryService.clear({ markNativeMigrated: Boolean(this.nativeActive && this.attachedSession) })
  }
}
