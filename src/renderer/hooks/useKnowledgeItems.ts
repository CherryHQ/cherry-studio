import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Revalidator, RevalidatorOptions } from 'swr'

import { useInfiniteFlatItems, useInfiniteQuery, useInvalidateCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { DataApiError } from '@shared/data/api/errors'
import type { KnowledgeItemListResponse, KnowledgeItemSort } from '@shared/data/api/schemas/knowledges'
import {
  KNOWLEDGE_RUNTIME_ITEMS_MAX,
  type KnowledgeAddConflictStrategy,
  type KnowledgeAddItemInput,
  type KnowledgeAddItemsResult,
  type KnowledgeItem,
  type KnowledgeItemStatus
} from '@shared/data/types/knowledge'

export const KNOWLEDGE_ITEMS_PAGE_SIZE = 50

const KNOWLEDGE_ITEMS_POLLING_INTERVAL = 2000
const KNOWLEDGE_ITEMS_ERROR_RETRY_BASE_MS = 2000
const KNOWLEDGE_ITEMS_ERROR_RETRY_MAX_MS = 15_000
const KNOWLEDGE_ITEMS_TERMINAL_ERROR_MAX_RETRIES = 3
const TERMINAL_STATUSES = new Set<KnowledgeItemStatus>(['completed', 'failed'])

const chunkKnowledgeItemIds = (itemIds: string[]) => {
  const batches: string[][] = []
  for (let index = 0; index < itemIds.length; index += KNOWLEDGE_RUNTIME_ITEMS_MAX) {
    batches.push(itemIds.slice(index, index + KNOWLEDGE_RUNTIME_ITEMS_MAX))
  }
  return batches
}

const hasNonTerminalItem = (pages?: KnowledgeItemListResponse[]) =>
  pages?.some((page) => page.items.some((item) => !TERMINAL_STATUSES.has(item.status))) ?? false

const normalizeKnowledgeError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error
  }

  return new Error(String(error))
}

const addLogger = loggerService.withContext('useAddKnowledgeItems')
const deleteLogger = loggerService.withContext('useDeleteKnowledgeItem')
const reindexLogger = loggerService.withContext('useReindexKnowledgeItem')

type KnowledgeItemsLogger = typeof addLogger

const refreshKnowledgeItemsCaches = async (
  invalidateCache: ReturnType<typeof useInvalidateCache>,
  baseId: string,
  logger: KnowledgeItemsLogger,
  message: string,
  context: Record<string, unknown>
) => {
  try {
    await invalidateCache([`/knowledge-bases/${baseId}/items`, '/knowledge-bases'])
  } catch (invalidateError) {
    logger.error(message, normalizeKnowledgeError(invalidateError), context)
  }
}

export const useKnowledgeItems = (
  baseId: string,
  groupId: string | null = null,
  sort: KnowledgeItemSort | null = null
) => {
  // Without this, polling revalidates only page 0 (SWR's `revalidateFirstPage` default), and a
  // pure status flip never changes the keyset cursors, so later pages keep their key — a
  // non-terminal row on page ≥2 would stay stale forever AND keep `hasNonTerminalItem` true,
  // spinning the 2s interval with no end. While anything is processing, revalidate every loaded
  // page so later-page rows reach a terminal status and polling can stop; otherwise keep it off
  // so a scroll-to-bottom stays a single fetch. Driven off the previous render's pages because
  // the value feeds the config that produces those pages.
  const [revalidateAllPages, setRevalidateAllPages] = useState(false)
  const pagesRef = useRef<KnowledgeItemListResponse[]>([])
  const isMountedRef = useRef(true)
  const retryTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())

  const clearRetryTimers = useCallback(() => {
    for (const timer of retryTimersRef.current) {
      clearTimeout(timer)
    }
    retryTimersRef.current.clear()
  }, [])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      clearRetryTimers()
    }
  }, [clearRetryTimers])

  // `null` lists the base's top-level items; a directory item's id lists that directory's
  // direct children (drill-down). Memoized so a stable object re-keys the query only on change.
  const sortBy = sort?.sortBy
  const sortOrder = sort?.sortOrder
  const query = useMemo(
    () => ({ groupId, ...(sortBy && sortOrder ? { sortBy, sortOrder } : {}) }),
    [groupId, sortBy, sortOrder]
  )

  const onErrorRetry = useCallback(
    (
      err: unknown,
      _key: string,
      _config: unknown,
      revalidate: Revalidator,
      revalidateOpts: Required<RevalidatorOptions>
    ) => {
      const { retryCount } = revalidateOpts
      if (err instanceof DataApiError && !err.isRetryable) {
        return
      }
      if (
        pagesRef.current.length > 0 &&
        !hasNonTerminalItem(pagesRef.current) &&
        retryCount > KNOWLEDGE_ITEMS_TERMINAL_ERROR_MAX_RETRIES
      ) {
        return
      }
      const delayMs = Math.min(
        KNOWLEDGE_ITEMS_ERROR_RETRY_BASE_MS * 2 ** Math.max(0, retryCount - 1),
        KNOWLEDGE_ITEMS_ERROR_RETRY_MAX_MS
      )
      const timer = setTimeout(() => {
        retryTimersRef.current.delete(timer)
        if (!isMountedRef.current) return
        void revalidate(revalidateOpts)
      }, delayMs)
      retryTimersRef.current.add(timer)
    },
    []
  )

  const { pages, isLoading, error, hasNext, loadNext, refresh } = useInfiniteQuery('/knowledge-bases/:id/items', {
    params: { id: baseId },
    query,
    limit: KNOWLEDGE_ITEMS_PAGE_SIZE,
    enabled: Boolean(baseId),
    swrOptions: {
      refreshInterval: (pages?: KnowledgeItemListResponse[]) =>
        hasNonTerminalItem(pages) ? KNOWLEDGE_ITEMS_POLLING_INTERVAL : 0,
      keepPreviousData: false,
      revalidateAll: revalidateAllPages,
      shouldRetryOnError: true,
      onErrorRetry
    }
  })

  useEffect(() => {
    pagesRef.current = pages
    setRevalidateAllPages(hasNonTerminalItem(pages))
  }, [pages])

  const items = useInfiniteFlatItems(pages)
  // Server-side total across all pages, read off page 0 (every page carries the same `total`).
  // Consumers use it only to detect that unloaded rows remain (loaded < total); it stays fresh
  // as long as SWR revalidates page 0 — don't gate page 0's refresh behind future swrOptions.
  const total = pages[0]?.total ?? 0
  const hasMore = hasNext

  // `isLoadingMore` must track ONLY an in-flight load-more, never background polling: SWR's
  // `isRefreshing` spikes on every poll, so gating on it would silently drop a scroll-to-bottom
  // that lands during a poll. Flag a real load-more here and clear it once the requested page
  // lands (pages grew), pagination ends, or the fetch errors. Polling keeps `pages.length`
  // unchanged, so it never trips the reset and never blocks the next load-more.
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const loadStartPagesRef = useRef(0)

  const loadMore = useCallback(() => {
    if (isLoadingMore || !hasMore) {
      return
    }
    loadStartPagesRef.current = pages.length
    setIsLoadingMore(true)
    loadNext()
  }, [isLoadingMore, hasMore, pages.length, loadNext])

  useEffect(() => {
    if (isLoadingMore && (pages.length > loadStartPagesRef.current || !hasNext || error)) {
      setIsLoadingMore(false)
    }
  }, [isLoadingMore, pages.length, hasNext, error])

  // The hook instance is reused across knowledge-base switches and directory drill-downs (the
  // detail section doesn't remount), so an in-flight load-more from the previous base/directory
  // would otherwise leak into the next one and wedge `loadMore` — the clear effect above can't
  // fire when the next view loaded fewer pages than `loadStartPagesRef` and has more pages with
  // no error. Reset the in-flight bookkeeping whenever the base or directory changes so each
  // view starts clean.
  useEffect(() => {
    clearRetryTimers()
    setIsLoadingMore(false)
    loadStartPagesRef.current = 0
  }, [baseId, groupId, sortBy, sortOrder, clearRetryTimers])

  return {
    items,
    total,
    isLoading,
    error,
    hasMore,
    isLoadingMore,
    loadMore,
    refresh
  }
}

export const useAddKnowledgeItems = (baseId: string) => {
  const [error, setError] = useState<Error | undefined>()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const invalidateCache = useInvalidateCache()

  const submit = useCallback(
    async (
      items: KnowledgeAddItemInput[],
      conflictStrategy?: KnowledgeAddConflictStrategy
    ): Promise<KnowledgeAddItemsResult> => {
      if (!baseId) {
        return Promise.reject(new Error('Knowledge base id is required'))
      }

      if (items.length === 0) {
        return Promise.reject(new Error('At least one knowledge source must be selected'))
      }

      setError(undefined)
      setIsSubmitting(true)

      let submitError: Error | undefined
      let result: KnowledgeAddItemsResult | undefined
      try {
        result = await ipcApi.request('knowledge.add_items', { baseId, items, conflictStrategy })
      } catch (error) {
        submitError = normalizeKnowledgeError(error)

        addLogger.error('Failed to add knowledge sources', submitError, {
          baseId,
          sourceCount: items.length
        })

        setError(submitError)
      } finally {
        // A 'conflicts' result added nothing, so skip the cache refresh; refresh
        // on success (rows added) or on error (a partial add may have landed).
        if (submitError || result?.status === 'added') {
          await refreshKnowledgeItemsCaches(
            invalidateCache,
            baseId,
            addLogger,
            'Failed to refresh knowledge source list after submit',
            { baseId }
          )
        }

        setIsSubmitting(false)
      }

      if (submitError) {
        throw submitError
      }

      return result as KnowledgeAddItemsResult
    },
    [baseId, invalidateCache]
  )

  return {
    submit,
    isSubmitting,
    error
  }
}

export const useDeleteKnowledgeItem = (baseId: string) => {
  const [error, setError] = useState<Error | undefined>()
  const [isDeleting, setIsDeleting] = useState(false)
  const invalidateCache = useInvalidateCache()

  const deleteItems = useCallback(
    async (itemIds: string[]): Promise<void> => {
      if (!baseId) {
        return Promise.reject(new Error('Knowledge base id is required'))
      }

      setError(undefined)
      setIsDeleting(true)

      let deleteError: Error | undefined
      try {
        for (const batchItemIds of chunkKnowledgeItemIds(itemIds)) {
          await ipcApi.request('knowledge.delete_items', { baseId, itemIds: batchItemIds })
        }
      } catch (error) {
        deleteError = normalizeKnowledgeError(error)

        deleteLogger.error('Failed to delete knowledge source', deleteError, {
          baseId,
          itemIds
        })

        setError(deleteError)
      } finally {
        await refreshKnowledgeItemsCaches(
          invalidateCache,
          baseId,
          deleteLogger,
          'Failed to refresh knowledge source list after delete',
          {
            baseId,
            itemIds
          }
        )

        setIsDeleting(false)
      }

      if (deleteError) {
        throw deleteError
      }
    },
    [baseId, invalidateCache]
  )

  const deleteItem = useCallback((item: KnowledgeItem): Promise<void> => deleteItems([item.id]), [deleteItems])

  return {
    deleteItems,
    deleteItem,
    isDeleting,
    error
  }
}

export const useReindexKnowledgeItem = (baseId: string) => {
  const [error, setError] = useState<Error | undefined>()
  const [isReindexing, setIsReindexing] = useState(false)
  const invalidateCache = useInvalidateCache()

  const reindexItems = useCallback(
    async (itemIds: string[], options?: { force?: boolean }): Promise<void> => {
      if (!baseId) {
        return Promise.reject(new Error('Knowledge base id is required'))
      }

      if (itemIds.length === 0) {
        return
      }

      setError(undefined)
      setIsReindexing(true)

      let reindexError: Error | undefined
      try {
        await ipcApi.request('knowledge.reindex_items', {
          baseId,
          itemIds,
          ...(options?.force ? { force: true } : {})
        })
      } catch (error) {
        reindexError = normalizeKnowledgeError(error)

        reindexLogger.error('Failed to reindex knowledge source', reindexError, {
          baseId,
          itemIds
        })

        setError(reindexError)
      } finally {
        await refreshKnowledgeItemsCaches(
          invalidateCache,
          baseId,
          reindexLogger,
          'Failed to refresh knowledge source list after reindex',
          {
            baseId,
            itemIds
          }
        )

        setIsReindexing(false)
      }

      if (reindexError) {
        throw reindexError
      }
    },
    [baseId, invalidateCache]
  )

  const reindexItem = useCallback(
    (item: KnowledgeItem, options?: { force?: boolean }): Promise<void> => reindexItems([item.id], options),
    [reindexItems]
  )

  return {
    reindexItems,
    reindexItem,
    isReindexing,
    error
  }
}
