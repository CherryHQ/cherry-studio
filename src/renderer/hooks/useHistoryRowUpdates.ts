import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'

import { loggerService } from '@logger'
import { DataApiError, isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type { Message } from '@shared/data/types/message'
import { CoalescingTask } from '@shared/utils/async'

import { historyPageLayout, keepHistoryPageLayout } from './historyPageLayout'
import { useLatest } from './useLatest'

const logger = loggerService.withContext('historyRows')

type Row = Pick<Message, 'id' | 'status'>
export type HistorySlot = { page: number; item: number; sibling?: number }
type HistoryRead = 'written' | 'pending' | 'not-found'
type Read = { newer?: Promise<HistoryRead> }
const pageReads = new WeakMap<object, Map<string, Read>>()
const rowRetryDelays = [1000, 2000, 4000]

type RowRefreshStatus = 'idle' | 'recovering' | 'stopped'
type RowRetry = {
  task: CoalescingTask
  failure?: { attempts: number; stopped: boolean }
  timer?: ReturnType<typeof setTimeout>
}

type PrependPages<Page> = (
  ids: ReadonlySet<string>,
  canCommit: (pages: Page[]) => boolean
) => Promise<Page[] | undefined>

type Membership = { kind: 'row'; row: Row } | { kind: 'excluded' | 'unknown' }

export interface ReplyHistory {
  /** Changes on a new branch page, while addressed writes retain their layout. */
  layout?: object
  /** Changes when membership is invalidated, including when revalidation keeps the same pages. */
  membershipChange?: object
  lookup(id: string): Membership
  refreshRow(id: string): Promise<HistoryRead>
}

export interface PageRows<Item, Entity extends Row> {
  get(items: Item[], slot: HistorySlot): Entity | undefined
  replace(items: Item[], slot: HistorySlot, row: Entity): Item[]
}

function useProjectionRowRetry(
  scope: string | undefined,
  has: (id: string) => boolean,
  refreshRow: ReplyHistory['refreshRow']
) {
  const retry = useMemo(
    (): { rows: Map<string, RowRetry>; status: RowRefreshStatus; active: boolean } | undefined =>
      scope === undefined ? undefined : { rows: new Map(), status: 'idle', active: true },
    [scope]
  )
  const latest = useLatest({ has, refreshRow })
  const [visible, setVisible] = useState<{ owner: typeof retry; status: RowRefreshStatus }>()
  const status = visible?.owner === retry ? visible?.status : undefined

  const publishStatus = useCallback(() => {
    if (!retry) return
    let status: RowRefreshStatus = 'idle'
    for (const { failure } of retry.rows.values()) {
      if (!failure) continue
      status = failure.stopped ? 'stopped' : 'recovering'
      if (failure.stopped) break
    }
    if (retry.status !== status) {
      retry.status = status
      setVisible({ owner: retry, status })
    }
  }, [retry])

  useLayoutEffect(() => {
    if (!retry) return
    retry.active = true
    return () => {
      retry.active = false
      for (const { timer } of retry.rows.values()) clearTimeout(timer)
      retry.rows.clear()
    }
  }, [retry])

  useLayoutEffect(() => {
    if (!retry) return
    for (const [id, entry] of retry.rows) {
      if (has(id)) continue
      clearTimeout(entry.timer)
      retry.rows.delete(id)
    }
    publishStatus()
  }, [retry, has, publishStatus])

  const run = useCallback(
    function runRow(id: string, entry: RowRetry) {
      if (!retry?.active || entry.timer !== undefined || entry.failure?.stopped) return
      const alreadyRunning = entry.task.isRunning
      const task = entry.task.run(async () => {
        if (retry.rows.get(id) !== entry || !latest.current.has(id)) return
        const result = await latest.current.refreshRow(id)
        if (retry.rows.get(id) !== entry) return
        if (result === 'not-found') retry.rows.delete(id)
        if (entry.failure) {
          entry.failure = undefined
          publishStatus()
        }
      })
      if (alreadyRunning) return

      // Observe the drain once, even when several notifications join it.
      void task.then(
        () => {
          if (retry.rows.get(id) === entry && !entry.task.isRunning) retry.rows.delete(id)
        },
        (error: unknown) => {
          logger.warn('Could not update changed history row', { id, error })
          if (retry.rows.get(id) !== entry) return
          if (latest.current.has(id)) {
            const attempts = (entry.failure?.attempts ?? 0) + 1
            const delay = error instanceof DataApiError && error.isRetryable ? rowRetryDelays[attempts - 1] : undefined
            entry.failure = { attempts, stopped: delay === undefined }
            if (delay !== undefined) {
              entry.timer = setTimeout(() => {
                entry.timer = undefined
                runRow(id, entry)
              }, delay)
            }
          } else {
            retry.rows.delete(id)
          }
          publishStatus()
        }
      )
    },
    [latest, publishStatus, retry]
  )

  const retryHistoryRows = useCallback(() => {
    if (!retry) return
    for (const [id, entry] of retry.rows) {
      if (!entry.failure?.stopped || !latest.current.has(id)) continue
      entry.failure = { attempts: 0, stopped: false }
      run(id, entry)
    }
    publishStatus()
  }, [latest, publishStatus, retry, run])

  return {
    refreshProjectionRow(id: string) {
      if (!retry?.active) return
      let entry = retry.rows.get(id)
      if (!entry) {
        entry = { task: new CoalescingTask() }
        retry.rows.set(id, entry)
      }
      run(id, entry)
    },
    historyRefreshFailed: status === 'recovering' || status === 'stopped',
    canRetryHistoryRows: status === 'stopped',
    retryHistoryRows
  }
}

export function useHistoryRowUpdates<
  Item,
  Entity extends Row,
  Page extends { items: Item[]; nextCursor?: string | null }
>(
  pages: Page[],
  positions: ReadonlyMap<string, HistorySlot>,
  rows: PageRows<Item, Entity>,
  read: (id: string) => Promise<Entity>,
  write: (pageIndex: number, update: (page: Page) => Item[]) => Promise<void>,
  scope: string,
  refresh: (options: { throwOnError: true }) => Promise<Page[] | undefined>,
  excludedSiblings: ReadonlySet<string>,
  prependPages?: PrependPages<Page>,
  retryProjectionRows = false
) {
  const request = useMemo(
    (): {
      scope: string
      pending?: { ids: Set<string>; promise: Promise<void>; append: boolean }
      failed: boolean
    } => ({ scope, failed: false }),
    [scope]
  )
  useEffect(
    () => () => {
      request.pending = undefined
    },
    [request]
  )
  const [coverage, setCoverage] = useState<{ owner: typeof request; ids: Set<string>; first: object; last: object }>()
  const [membershipChange, setMembershipChange] = useState<object>()
  const verifyMembership = useCallback(
    (ids: readonly string[], { invalidate = false, append = false } = {}) => {
      const current = request.pending
      const tryAppend = !!prependPages && append && (!current || current.append)
      if (current && (!invalidate || tryAppend) && ids.every((id) => current.ids.has(id))) return current.promise
      const expected = new Set([...(current?.ids ?? []), ...ids])
      setCoverage(undefined)
      const isCurrent = () => request.pending?.promise === promise
      const load = async () => {
        if (!isCurrent()) return
        if (tryAppend) {
          const updated = await prependPages(
            expected,
            (pages) => isCurrent() && !pages.some(({ items }) => pageReads.get(historyPageLayout(items))?.size)
          )
          if (updated || !isCurrent()) return updated
        }
        return refresh({ throwOnError: true })
      }
      const promise: Promise<void> = Promise.resolve()
        .then(load)
        .then((pages) => {
          if (request.pending?.promise !== promise || !pages?.length) return
          request.failed = false
          setCoverage({
            owner: request,
            ids: expected,
            first: historyPageLayout(pages[0].items),
            last: historyPageLayout(pages[pages.length - 1].items)
          })
        })
        .catch((error) => {
          if (request.pending?.promise === promise) request.failed = true
          throw error
        })
        .finally(() => {
          if (request.pending?.promise === promise) request.pending = undefined
        })
      request.pending = { ids: expected, promise, append: tryAppend }
      return promise
    },
    [request, refresh, prependPages]
  )
  const covered =
    coverage?.owner === request &&
    pages.length > 0 &&
    historyPageLayout(pages[0].items) === coverage.first &&
    historyPageLayout(pages[pages.length - 1].items) === coverage.last
  const complete = covered && !pages[pages.length - 1].nextCursor
  const has = useMemo(() => (id: string) => positions.has(id), [positions])
  const updates = useMemo(() => {
    const readAvailable = (id: string) =>
      read(id).catch((error) => {
        if (!isDataApiResourceNotFoundError(error, 'Message')) throw error
      })
    const get = (id: string) => {
      const position = positions.get(id)
      return position && pages[position.page] && rows.get(pages[position.page].items, position)
    }
    const refreshRow = (id: string): Promise<HistoryRead> => {
      const position = positions.get(id)
      if (!position || !pages[position.page]) return Promise.resolve('pending')
      const { page } = position
      const before = rows.get(pages[page].items, position)
      if (before?.id !== id) return Promise.resolve('pending')
      const layout = historyPageLayout(pages[page].items)
      let requests = pageReads.get(layout)
      if (!requests) {
        requests = new Map()
        pageReads.set(layout, requests)
      }
      const ticket: Read = {}
      const previous = requests.get(id)
      requests.set(id, ticket)
      const request = readAvailable(id)
        .then(async (row) => {
          if (ticket.newer) return ticket.newer
          if (!row) return 'not-found' as const
          if (row.id !== id) throw new Error('History row identity changed')
          let applied = false
          await write(page, ({ items }) => {
            if (ticket.newer) return items
            if (historyPageLayout(items) !== layout && rows.get(items, position) !== before) return items
            const updated = rows.replace(items, position, row)
            applied = true
            keepHistoryPageLayout(items, updated)
            return updated
          })
          return ticket.newer ?? (applied && row.status !== 'pending' ? ('written' as const) : ('pending' as const))
        })
        .finally(() => {
          if (requests.get(id) === ticket) requests.delete(id)
        })
      if (previous) previous.newer = request
      return request
    }
    return { get, readAvailable, refreshRow }
  }, [positions, pages, read, rows, write])
  const { refreshProjectionRow, ...rowRefresh } = useProjectionRowRetry(
    retryProjectionRows ? scope : undefined,
    has,
    updates.refreshRow
  )
  const replyHistory = useMemo<ReplyHistory>(
    () => ({
      layout: pages.length ? positions : undefined,
      membershipChange,
      lookup(id) {
        const row = updates.get(id)
        if (row && !excludedSiblings.has(id)) return { kind: 'row', row }
        if (covered && coverage?.ids.has(id) && (complete || excludedSiblings.has(id))) return { kind: 'excluded' }
        return { kind: 'unknown' }
      },
      async refreshRow(id) {
        if (has(id) && !excludedSiblings.has(id)) return updates.refreshRow(id)
        const membership = verifyMembership([id]).catch((error) =>
          logger.warn('Could not refresh history membership', { error })
        )
        // The detail response can confirm deletion even when a partial branch refresh fails.
        if (!(await updates.readAvailable(id))) return 'not-found'
        await membership
        return 'pending'
      }
    }),
    [
      updates,
      pages.length,
      positions,
      membershipChange,
      covered,
      coverage,
      excludedSiblings,
      complete,
      has,
      verifyMembership
    ]
  )
  const onChange = (effects: readonly DataApiDataChangeEffect[]) => {
    if (effects.some((effect) => effect.kind !== 'projection' || !effect.entityIds)) {
      if (effects.some((effect) => effect.kind === 'membership')) setMembershipChange({})
      void verifyMembership(
        effects.flatMap((effect) => effect.entityIds ?? []),
        {
          invalidate: true,
          append: effects.every((effect) => effect.kind === 'membership' && !!effect.entityIds?.length)
        }
      ).catch((error) => logger.warn('Could not refresh history membership', { error }))
      return
    }
    const missing: string[] = []
    for (const id of new Set(effects.flatMap((effect) => effect.entityIds ?? []))) {
      if (!has(id)) {
        missing.push(id)
        continue
      }
      if (retryProjectionRows) refreshProjectionRow(id)
      else
        void updates.refreshRow(id).catch((error) => logger.warn('Could not update changed history row', { id, error }))
    }
    if (missing.length && request.failed)
      void verifyMembership(missing).catch((error) => logger.warn('Could not refresh history membership', { error }))
  }
  return { replyHistory, onChange, refreshMembership: verifyMembership, ...rowRefresh }
}
