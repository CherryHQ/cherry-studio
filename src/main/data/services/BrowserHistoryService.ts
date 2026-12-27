import { and, eq, gte, inArray, lte, or, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { browserVisitTable } from '@data/db/schemas/browserVisit'
import type { BrowserVisit, ListBrowserVisitsQuery } from '@shared/data/api/schemas/browserVisits'
import { sanitizeBrowserVisitUrl } from '@shared/utils/browserUrl'

import { asNumericKey, decodeListCursor, encodeCursor, keysetOrdering } from './utils/keysetCursor'

export interface BrowserVisitInput {
  url: string
  title: string
  visitedAt: number
  source?: string
  sourceKey?: string
}

function normalizeVisit(input: BrowserVisitInput) {
  const url = sanitizeBrowserVisitUrl(input.url)
  if (url === undefined || !Number.isSafeInteger(input.visitedAt) || input.visitedAt < 0) return undefined
  return {
    ...input,
    url,
    title: (input.title === input.url ? url : input.title).slice(0, 1_000),
    source: input.source ?? 'local'
  }
}

export class BrowserHistoryService {
  record(input: BrowserVisitInput): string | undefined {
    let value
    try {
      value = normalizeVisit(input)
    } catch {
      return undefined
    }
    if (!value) return undefined
    const id = application
      .get('DbService')
      .getDb()
      .insert(browserVisitTable)
      .values(value)
      .onConflictDoNothing()
      .returning({ id: browserVisitTable.id })
      .get()?.id
    if (id) {
      this.markHistoryMigrationPending()
      notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership' }])
    }
    return id
  }

  private markHistoryMigrationPending(): void {
    try {
      application.get('CacheService').setPersist('browser.history_migrated', false)
    } catch {
      // CacheService may be absent in isolated DbService unit tests.
    }
  }

  importVisits(inputs: BrowserVisitInput[]): number {
    const values = inputs.flatMap((input) => {
      try {
        const value = normalizeVisit(input)
        return value ? [value] : []
      } catch {
        return []
      }
    })
    const service = application.get('DbService')
    const count = service.withWriteTx(() => {
      let inserted = 0
      for (const value of values)
        inserted += service.getDb().insert(browserVisitTable).values(value).onConflictDoNothing().run().changes
      return inserted
    })
    if (count) {
      this.markHistoryMigrationPending()
      notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership' }])
    }
    return count
  }

  updateTitle(id: string, title: string, url: string): void {
    const value = normalizeVisit({ url, title, visitedAt: 0 })
    if (value)
      application
        .get('DbService')
        .getDb()
        .update(browserVisitTable)
        .set({ title: value.title })
        .where(eq(browserVisitTable.id, id))
        .run()
    notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership', dimension: 'search' }])
  }

  list(
    query: ListBrowserVisitsQuery,
    range?: { startTime?: number; endTime?: number }
  ): { items: BrowserVisit[]; hasMore: boolean; nextCursor?: string } {
    const needle = query.search?.trim().toLowerCase()
    const ordering = keysetOrdering(browserVisitTable.visitedAt, browserVisitTable.id, { major: 'desc', tie: 'desc' })
    const cursor = decodeListCursor(query.cursor, asNumericKey, 'browser-history')
    const rows = application
      .get('DbService')
      .getDb()
      .select({
        id: browserVisitTable.id,
        url: browserVisitTable.url,
        title: browserVisitTable.title,
        visitedAt: browserVisitTable.visitedAt,
        source: browserVisitTable.source
      })
      .from(browserVisitTable)
      .where(
        and(
          cursor ? ordering.where(cursor) : undefined,
          range?.startTime !== undefined ? gte(browserVisitTable.visitedAt, range.startTime) : undefined,
          range?.endTime !== undefined ? lte(browserVisitTable.visitedAt, range.endTime) : undefined,
          needle
            ? or(
                sql`instr(lower(${browserVisitTable.url}), ${needle}) > 0`,
                sql`instr(unicode_lower(${browserVisitTable.title}), ${needle}) > 0`,
                sql`instr(browser_url_search_text(${browserVisitTable.url}), ${needle}) > 0`
              )
            : undefined
        )
      )
      .orderBy(...ordering.orderBy)
      .limit(query.limit + 1)
      .offset(cursor ? 0 : query.offset)
      .all()
    const icons = application.get('CacheService').getPersist('browser.favicons')
    const items = rows.slice(0, query.limit).map((row) => ({ ...row, favicon: icons[new URL(row.url).origin] }))
    const last = items.at(-1)
    const hasMore = rows.length > query.limit
    return { items, hasMore, nextCursor: hasMore && last ? encodeCursor(last.visitedAt, last.id) : undefined }
  }

  /** Keyset-paginated ascending read used to backfill SQLite visits without deleting rows. */
  listAfterCursor(
    cursor: { visitedAt: number; id: string } | null,
    limit = 500
  ): { items: Array<{ id: string; url: string; title: string; visitedAt: number }>; hasMore: boolean } {
    const ordering = keysetOrdering(browserVisitTable.visitedAt, browserVisitTable.id, { major: 'asc', tie: 'asc' })
    const rows = application
      .get('DbService')
      .getDb()
      .select({
        id: browserVisitTable.id,
        url: browserVisitTable.url,
        title: browserVisitTable.title,
        visitedAt: browserVisitTable.visitedAt
      })
      .from(browserVisitTable)
      .where(cursor ? ordering.where({ key: cursor.visitedAt, id: cursor.id }) : undefined)
      .orderBy(...ordering.orderBy)
      .limit(limit + 1)
      .all()
    return {
      items: rows.slice(0, limit),
      hasMore: rows.length > limit
    }
  }

  delete(id: string): void {
    application.get('DbService').getDb().delete(browserVisitTable).where(eq(browserVisitTable.id, id)).run()
    notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership' }])
  }
  deleteByUrl(url: string): number {
    let sanitized: string | undefined
    try {
      sanitized = sanitizeBrowserVisitUrl(url)
    } catch {
      sanitized = undefined
    }
    const targets = [...new Set([url, sanitized].filter((value): value is string => Boolean(value)))]
    if (!targets.length) return 0
    const deleted = application
      .get('DbService')
      .getDb()
      .delete(browserVisitTable)
      .where(inArray(browserVisitTable.url, targets))
      .run().changes
    if (deleted) notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership' }])
    return deleted
  }
  deleteByIds(ids: string[]): number {
    if (!ids.length) return 0
    const service = application.get('DbService')
    const deleted = service.withWriteTx(() => {
      let total = 0
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500)
        total += service.getDb().delete(browserVisitTable).where(inArray(browserVisitTable.id, chunk)).run().changes
      }
      return total
    })
    if (deleted) notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership' }])
    return deleted
  }
  clear(): void {
    application.get('DbService').getDb().delete(browserVisitTable).run()
    notifyDataApiDataChange([{ endpoint: '/browser-visits', kind: 'membership' }])
  }
}

export const browserHistoryService = new BrowserHistoryService()
