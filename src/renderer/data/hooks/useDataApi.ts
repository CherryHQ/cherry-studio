/**
 * @fileoverview React hooks for data fetching with SWR integration.
 *
 * This module provides type-safe hooks for interacting with the DataApi:
 *
 * - {@link useQuery} - Fetch data with automatic caching and revalidation
 * - {@link useMutation} - Perform POST/PUT/PATCH/DELETE operations
 * - {@link useInfiniteQuery} - Cursor-based infinite scrolling
 * - {@link usePaginatedQuery} - Offset-based pagination with navigation
 * - {@link useDataChange} - Subscribe to DataApi data change notifications
 * - {@link useInvalidateCache} - Manual cache invalidation
 * - {@link useReadCache} - Non-reactive cache peek (single sanctioned home for `unstable_serialize`)
 * - {@link useWriteCache} - Write to a cache key without revalidating (optimistic overlay)
 * - {@link useWriteInfiniteCache} - Write to one infinite-query cache without revalidating
 * - {@link useWriteInfiniteCacheSnapshot} - Write caller-owned page snapshots through the same cache core
 * - {@link prefetch} - Warm up cache before user interactions
 *
 * All hooks use SWR under the hood for caching, deduplication, and revalidation.
 *
 * @example
 * // Basic data fetching
 * const { data, isLoading } = useQuery('/topics')
 *
 * @example
 * // Create with auto-refresh
 * const { trigger } = useMutation('POST', '/topics', { refresh: ['/topics'] })
 * await trigger({ body: { name: 'New Topic' } })
 *
 * @example
 * // Template path + `/*` prefix refresh (delete any topic, invalidate the whole resource tree)
 * const { trigger } = useMutation('DELETE', '/topics/:topicId', {
 *   refresh: ({ args }) => ['/topics', `/topics/${args.params.topicId}/*`]
 * })
 * await trigger({ params: { topicId: clickedId } })
 *
 * @see {@link https://swr.vercel.app SWR Documentation}
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Cache, KeyedMutator, ScopedMutator, SWRConfiguration } from 'swr'
import useSWR, { preload, unstable_serialize, useSWRConfig } from 'swr'
import { createCacheHelper } from 'swr/_internal'
import type { SWRInfiniteConfiguration, SWRInfiniteKeyedMutator } from 'swr/infinite'
import useSWRInfinite, { unstable_serialize as unstable_serialize_infinite } from 'swr/infinite'
import type { SWRMutationConfiguration } from 'swr/mutation'
import useSWRMutation from 'swr/mutation'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { resolveTemplate } from '@renderer/data/utils/dataApiPath'
import { isDev } from '@renderer/utils/platform'
import type {
  ApiPath,
  BodyForPath,
  ParamsForPath,
  QueryParamsForPath,
  ResponseForPath,
  TemplateApiPaths
} from '@shared/data/api/paths'
import type { ConcreteApiPaths } from '@shared/data/api/types'
import {
  type CursorPaginationResponse,
  type InferPaginationMode,
  type OffsetPaginationResponse,
  type PaginationResponse
} from '@shared/data/api/types'

export { useDataChange } from './useDataChange'

export { resolveTemplate } from '@renderer/data/utils/dataApiPath'

const logger = loggerService.withContext('useDataApi')

/**
 * Default SWR options. DataApi runs over IPC (not HTTP) and DataApiService
 * already retries via `DataApiError.isRetryable` with exponential backoff, so
 * SWR's HTTP-flavored focus/reconnect revalidation and naive retry are
 * disabled — retry stays single-layered through DataApiService.
 *
 * @remarks
 * - `revalidateOnFocus: false` — focus events don't imply data staleness here
 * - `revalidateOnReconnect: false` — IPC has no "reconnect" semantics
 * - `dedupingInterval: 5000` — dedupe duplicate fetches within 5s
 * - `shouldRetryOnError: false` — DataApiService is the single retry decision point
 * - `keepPreviousData: true` — show last data while a new key fetches; consumers
 *   distinguish "stale" from "loading" via `isRefreshing` to avoid search/pagination flicker
 */
const DEFAULT_SWR_OPTIONS = {
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  dedupingInterval: 5000,
  shouldRetryOnError: false,
  keepPreviousData: true
} as const

/** Stable empty-array constant so `items` identity doesn't churn while data is undefined. */
const EMPTY_ITEMS: readonly never[] = Object.freeze([])

// ============================================================================
// Hook Result Types
// ============================================================================

/** Infer item type from paginated response path */
type InferPaginatedItem<TPath extends ApiPath> =
  ResponseForPath<TPath, 'GET'> extends PaginationResponse<infer T> ? T : unknown

/**
 * Path constrained to endpoints whose GET response is a cursor-paginated shape.
 * Passing an offset-paginated path collapses to `never` and is rejected at the
 * call site by TypeScript.
 *
 * @remarks
 * Uses {@link InferPaginationMode} for the discrimination. A naive
 * `extends CursorPaginationResponse<any>` check would also accept
 * `OffsetPaginationResponse<T>`, because the optional `nextCursor` field is
 * structurally satisfied by absence — `InferPaginationMode` checks the offset
 * shape first to break this ambiguity.
 *
 * `ResponseForPath<TPath, 'GET'>` falls back to `any` for paths not present in
 * `ApiSchemas`, in which case `InferPaginationMode<any>` is `never` and this
 * guard rejects the path. Explicit generic injection (e.g.
 * `useInfiniteQuery<'/some-path'>(...)`) may still bypass when `TPath` itself
 * is widened — always let TypeScript infer `TPath` from the path argument.
 */
export type CursorPaginatedPath<TPath extends ApiPath> =
  InferPaginationMode<ResponseForPath<TPath, 'GET'>> extends 'cursor' ? TPath : never

/**
 * Path constrained to endpoints whose GET response is an offset-paginated shape.
 * Same `any`-fallback caveat as {@link CursorPaginatedPath}.
 */
type OffsetPaginatedPath<TPath extends ApiPath> =
  InferPaginationMode<ResponseForPath<TPath, 'GET'>> extends 'offset' ? TPath : never

/**
 * Map a path to the shape of its `params` option.
 *
 * - Template paths (literal `keyof ApiSchemas`) whose schema method declares
 *   `params: {...}` → `params` is required with the declared shape.
 * - Template paths whose method declares no `params` → `params` is forbidden.
 * - Pre-resolved concrete paths (like `/providers/abc`) → `params` is always
 *   forbidden, because the caller already inlined the values.
 *
 * Uses `[T] extends [never]` tuple-wrap to disable distributive conditional
 * evaluation over unions.
 */
export type ParamsOption<TPath extends string, TMethod extends string> = TPath extends TemplateApiPaths
  ? [ParamsForPath<TPath, TMethod>] extends [never]
    ? { params?: never }
    : { params: ParamsForPath<TPath, TMethod> }
  : { params?: never }

/**
 * useQuery result type
 * @property data - The fetched data, undefined while loading or on error
 * @property isLoading - True during initial load (no cached data)
 * @property isRefreshing - True during background revalidation (has cached data)
 * @property error - Error object if the request failed
 * @property refetch - Trigger a revalidation from the server
 * @property mutate - SWR mutator for advanced cache control (optimistic updates, manual cache manipulation)
 */
export interface UseQueryResult<TPath extends ApiPath> {
  data?: ResponseForPath<TPath, 'GET'>
  isLoading: boolean
  isRefreshing: boolean
  error?: Error
  refetch: () => Promise<ResponseForPath<TPath, 'GET'> | undefined>
  mutate: KeyedMutator<ResponseForPath<TPath, 'GET'>>
}

/**
 * Arguments accepted by the mutation `trigger` function.
 *
 * `params` is required for template paths (like `/providers/:providerId`) and
 * forbidden for pre-resolved concrete paths — the distinction is enforced at
 * the type level via {@link ParamsOption}.
 */
export type TriggerArgs<TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'> = ParamsOption<
  TPath,
  TMethod
> & {
  body?: BodyForPath<TPath, TMethod>
  query?: QueryParamsForPath<TPath, TMethod>
}

/**
 * Context passed to a function-form `refresh` callback.
 */
export interface RefreshContext<TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'> {
  /** The args passed to the current `trigger(...)` call */
  args: TriggerArgs<TPath, TMethod> | undefined
  /** The server response from this mutation */
  result: ResponseForPath<TPath, TMethod>
}

/**
 * `refresh` option shape: either a static array of paths (supporting `/*`
 * prefix matching) or a function computing paths from the trigger args and
 * server response.
 */
export type RefreshOption<TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'> =
  | ConcreteApiPaths[]
  | ((ctx: RefreshContext<TPath, TMethod>) => ConcreteApiPaths[])

/**
 * useMutation result type
 * @property trigger - Execute the mutation with optional params, body, query.
 *   Identity is stable across renders (like SWR's own trigger), so it is safe
 *   to list in useCallback/useEffect dependency arrays.
 * @property isLoading - True while the mutation is in progress
 * @property error - Error object if the last mutation failed
 */
export interface UseMutationResult<TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'> {
  trigger: (data?: TriggerArgs<TPath, TMethod>) => Promise<ResponseForPath<TPath, TMethod>>
  isLoading: boolean
  error: Error | undefined
}

/**
 * useInfiniteQuery result type (cursor-based pagination).
 *
 * @property pages - All loaded pages as full response objects. Top-level
 *   metadata on response subtypes (e.g. `BranchMessagesResponse.activeNodeId`)
 *   is preserved without casting.
 * @property isLoading - True during initial load
 * @property isRefreshing - True during background revalidation
 * @property error - Error object if the request failed
 * @property hasNext - True if more pages are available (nextCursor exists)
 * @property loadNext - Load the next page of items
 * @property refresh - Revalidate all loaded pages from the server
 * @property reset - Reset to first page only
 * @property mutate - SWR-infinite mutator typed against the full response array
 *
 * @remarks
 * To consume `pages` as a flat list of items, pair this with
 * {@link useInfiniteFlatItems}. It exposes independent `reversePages` /
 * `reverseItems` switches so consumers explicitly select the order that fits
 * their endpoint and container layout.
 */
export interface UseInfiniteQueryResult<TResponse> {
  pages: TResponse[]
  isLoading: boolean
  isRefreshing: boolean
  error?: Error
  hasNext: boolean
  loadNext: () => void
  refresh: (options?: { throwOnError?: boolean }) => Promise<TResponse[] | undefined>
  reset: () => void
  mutate: SWRInfiniteKeyedMutator<TResponse[]>
}

export type InfiniteQueryOptions<TPath extends ApiPath> = ParamsOption<TPath, 'GET'> & {
  query?: Omit<QueryParamsForPath<TPath, 'GET'>, 'cursor' | 'limit'>
  limit?: number
  enabled?: boolean
  swrOptions?: Omit<SWRInfiniteConfiguration, 'parallel'>
}

type InfiniteCacheValue<TResponse> = Parameters<SWRInfiniteKeyedMutator<TResponse[]>>[0]

// Snapshot filters can carry raw cursor values; later page cursors come from the typed response.
type InfiniteQueryKey = [string, { limit: number; cursor?: unknown }]

type InfiniteQueryKeyGetter = (
  pageIndex: number,
  previousPageData: { readonly nextCursor?: unknown } | null
) => InfiniteQueryKey | null

// Each selected page has its own key object, including concurrent reads of the same cursor.
const strictPageReads = new WeakMap<object, (page: Promise<unknown>) => void>()

interface InfiniteQueryLifetime {
  key: string
  signal?: AbortSignal
}

function useInfiniteQueryLifetime(key: string): InfiniteQueryLifetime {
  const lifetime = useMemo<InfiniteQueryLifetime>(() => ({ key }), [key])
  useEffect(() => {
    const controller = new AbortController()
    lifetime.signal = controller.signal
    return () => controller.abort()
  }, [lifetime])
  return lifetime
}

function createInfiniteQueryKeyGetter<TQuery extends object>(
  resolvedPath: string,
  query: TQuery | undefined,
  limit: number,
  enabled = true
): InfiniteQueryKeyGetter {
  return (_pageIndex, previousPageData) => {
    if (!enabled || (previousPageData && !previousPageData.nextCursor)) return null

    const params: InfiniteQueryKey[1] = { ...query, limit }

    if (previousPageData?.nextCursor) params.cursor = previousPageData.nextCursor

    return [resolvedPath, params]
  }
}

function useInfiniteCacheKeys<TQuery extends object>(resolvedPath: string, query: TQuery | undefined, limit = 10) {
  const getKey = createInfiniteQueryKeyGetter(resolvedPath, query, limit)
  const infiniteCacheKey = unstable_serialize_infinite(getKey)
  // Equivalent inline query objects must address the same cache after a rerender.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ({ getKey, infiniteCacheKey }), [infiniteCacheKey])
}

/**
 * usePaginatedQuery result type (offset-based pagination)
 * @property items - Items on the current page (read-only — copy before sorting/mutating)
 * @property total - Total number of items across all pages
 * @property page - Current page number (1-indexed)
 * @property isLoading - True during initial load
 * @property isRefreshing - True during background revalidation
 * @property error - Error object if the request failed
 * @property hasNext - True if next page exists
 * @property hasPrev - True if previous page exists (page > 1)
 * @property prevPage - Navigate to previous page
 * @property nextPage - Navigate to next page
 * @property refresh - Revalidate current page from the server
 * @property reset - Reset to page 1
 */
export interface UsePaginatedQueryResult<T, TResponse = OffsetPaginationResponse<T>> {
  goToPage: (page: number) => void
  items: readonly T[]
  total: number
  page: number
  isLoading: boolean
  isRefreshing: boolean
  error?: Error
  hasNext: boolean
  hasPrev: boolean
  prevPage: () => void
  nextPage: () => void
  refresh: () => Promise<TResponse | undefined>
  reset: () => void
}

/**
 * Data fetching hook with SWR caching and revalidation.
 *
 * Features:
 * - Automatic caching and deduplication
 * - Background revalidation on focus/reconnect
 * - Error retry with exponential backoff
 *
 * @param path - API endpoint path (e.g., '/topics', '/messages')
 * @param options - Query options
 * @param options.query - Query parameters for filtering, pagination, etc.
 * @param options.enabled - Set to false to disable the request (default: true)
 * @param options.swrOptions - Override default SWR configuration
 * @returns Query result with data, loading states, and cache controls
 *
 * @example
 * // Basic usage
 * const { data, isLoading, error } = useQuery('/topics')
 *
 * @example
 * // With query parameters
 * const { data } = useQuery('/messages', { query: { topicId: 'abc', limit: 20 } })
 *
 * @example
 * // Conditional fetching
 * const { data } = useQuery('/topics', { enabled: !!userId })
 *
 * @example
 * // Manual cache update
 * const { data, mutate } = useQuery('/topics')
 * mutate({ ...data, name: 'Updated' }, { revalidate: false })
 *
 * @example
 * // Template path + params (prefer a helper like `providerPath(id)` when the id is stable)
 * const { data } = useQuery('/providers/:providerId', { params: { providerId } })
 */
export function useQuery<TPath extends ApiPath>(
  path: TPath,
  options?: ParamsOption<TPath, 'GET'> & {
    /** Query parameters for filtering, pagination, etc. */
    query?: QueryParamsForPath<TPath, 'GET'>
    /** Disable the request (default: true) */
    enabled?: boolean
    /** Override default SWR configuration */
    swrOptions?: SWRConfiguration
  }
): UseQueryResult<TPath> {
  const isEnabled = options?.enabled !== false
  const resolvedPath = isEnabled ? resolveTemplate(path, options?.params) : null
  const key = isEnabled && resolvedPath ? buildSWRKey(resolvedPath, options?.query) : null

  const { data, error, isLoading, isValidating, mutate } = useSWR<ResponseForPath<TPath, 'GET'>, Error>(
    key,
    getFetcher,
    {
      ...DEFAULT_SWR_OPTIONS,
      ...options?.swrOptions
    }
  )

  const refetch = useCallback(() => mutate(), [mutate])

  return {
    data,
    isLoading,
    isRefreshing: isValidating,
    error,
    refetch,
    mutate
  }
}

/**
 * Mutation hook for POST, PUT, DELETE, PATCH operations.
 *
 * Features:
 * - Automatic cache invalidation via refresh option
 * - Optimistic updates with automatic rollback on error
 * - Success/error callbacks
 *
 * @param method - HTTP method ('POST' | 'PUT' | 'DELETE' | 'PATCH')
 * @param path - API endpoint path
 * @param options - Mutation options
 * @param options.onSuccess - Callback when mutation succeeds
 * @param options.onError - Callback when mutation fails
 * @param options.refresh - API paths to revalidate on success
 * @param options.optimisticData - If provided, updates cache immediately before request completes
 * @param options.swrOptions - Override SWR mutation configuration
 * @returns Mutation result with trigger function and loading state
 *
 * @example
 * // Basic POST
 * const { trigger, isLoading } = useMutation('POST', '/topics')
 * await trigger({ body: { name: 'New Topic' } })
 *
 * @example
 * // With auto-refresh and callbacks
 * const { trigger } = useMutation('POST', '/topics', {
 *   refresh: ['/topics'],
 *   onSuccess: (data) => toast.success('Created!'),
 *   onError: (error) => toast.error(error.message)
 * })
 *
 * @example
 * // Optimistic update (UI updates immediately, rolls back on error)
 * const { trigger } = useMutation('PATCH', '/topics/abc', {
 *   optimisticData: { ...topic, starred: true }
 * })
 *
 * @example
 * // `/*` prefix in refresh invalidates all sub-paths of a resource (including unknown ids)
 * useMutation('DELETE', '/providers/:providerId', {
 *   refresh: ({ args }) => ['/providers', `/providers/${args.params.providerId}/*`]
 * })
 *
 * @example
 * // Function-form refresh when the invalidated keys depend on the server response
 * useMutation('POST', '/messages', {
 *   refresh: ({ result }) => [`/topics/${result.topicId}/messages`, `/messages/${result.parentId}`]
 * })
 *
 * @remarks
 * Template paths (e.g., `/topics/:topicId`) share SWR mutation state across all
 * `params` triggered on the same hook instance. Don't trigger different ids
 * concurrently from one hook — use per-row instances bound to concrete paths
 * (e.g., `useMutation('PATCH', providerPath(id))`) when you need parallel writes.
 *
 * @remarks
 * Callback / side-effect ordering after a successful mutation:
 * 1. Server response resolves.
 * 2. `refresh` keys are invalidated — covers `useQuery`, `usePaginatedQuery`,
 *    and `useInfiniteQuery` / `useSWRInfinite` (the infinite caches are
 *    enumerated explicitly since SWR's filter API skips `$inf$` keys).
 * 3. `onSuccess` callback runs. Any `useQuery` the callback touches will be
 *    in "stale, pending revalidation" state — avoid manual optimistic
 *    `mutate(...)` here as it races with the pending revalidation.
 * 4. If `optimisticData` was set, the mutated cache key is re-validated.
 * Thrown `refresh`, `onSuccess`, and `onError` callbacks are caught and logged;
 * they do not replace the mutation outcome or skip cache reconciliation.
 *
 * @remarks
 * The returned `trigger` is memoized and reads options through a ref: passing
 * a fresh inline options object does not change trigger identity, and trigger
 * always sees the latest `onSuccess` / `onError` / `refresh` / `optimisticData`
 * at call time.
 * @param path - Registered endpoint, or null to disable the mutation without conditionally mounting the hook.
 */
export function useMutation<TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'>(
  method: TMethod,
  path: TPath | null,
  options?: {
    /** Callback when mutation succeeds */
    onSuccess?: (data: ResponseForPath<TPath, TMethod>) => void
    /** Callback when mutation fails */
    onError?: (error: Error) => void
    /** API paths to revalidate on success; supports trailing `/*` for prefix match or a function of trigger args/result */
    refresh?: RefreshOption<TPath, TMethod>
    /** If provided, updates cache immediately (with auto-rollback on error) */
    optimisticData?: ResponseForPath<TPath, TMethod>
    /** Override SWR mutation configuration (fetcher, onSuccess, onError are handled internally) */
    swrOptions?: Omit<
      SWRMutationConfiguration<ResponseForPath<TPath, TMethod>, Error>,
      'fetcher' | 'onSuccess' | 'onError'
    >
  }
): UseMutationResult<TPath, TMethod> {
  const { mutate: globalMutate, cache } = useSWRConfig()

  // Use ref to avoid stale closure issues with callbacks
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  }, [options])

  // Track the params from the most recent in-flight trigger, for dev-mode
  // concurrency detection on template paths.
  const inFlightParamsRef = useRef<NonNullable<Parameters<typeof resolveTemplate>[1]> | null>(null)

  const apiFetcher = useMemo(() => createApiFetcher<TPath, TMethod>(method), [method])

  // SWR discards errors from older overlapping mutations on the same key, so
  // keep the concrete request owned by each trigger as its source of truth.
  const fetcher = async (
    _templatePath: string,
    {
      arg
    }: {
      arg: {
        request: Promise<ResponseForPath<TPath, TMethod>>
      }
    }
  ): Promise<ResponseForPath<TPath, TMethod>> => {
    return arg.request
  }

  // SWR mutation state is cached by path; for template paths this means a
  // single hook instance shares `isMutating`/`error` across all params. See the
  // "Template paths and concurrent trigger" caveat in the renderer docs.
  const {
    trigger: swrTrigger,
    isMutating,
    error
  } = useSWRMutation<
    ResponseForPath<TPath, TMethod>,
    Error,
    string | null,
    { request: Promise<ResponseForPath<TPath, TMethod>> }
  >(path, fetcher, {
    populateCache: false,
    revalidate: false,
    ...options?.swrOptions
  })

  // Memoized so the returned `trigger` keeps a stable identity across renders
  // (an official contract of this layer — see the hook's @remarks). Latest
  // options are read via `optionsRef` at call time, so a stable identity does
  // not stale the option callbacks.
  const trigger = useCallback(
    async (data?: TriggerArgs<TPath, TMethod>): Promise<ResponseForPath<TPath, TMethod>> => {
      if (path === null) throw new Error('Cannot trigger a disabled DataApi mutation')
      const opts = optionsRef.current
      // Capture args in this call's closure so concurrent triggers don't clobber
      // each other's refresh context (refs would race on overlapping awaits).
      const capturedArgs = data

      // SAFETY: TriggerArgs supplies this method's template params; the resolver only substitutes their string values.
      const paramsRecord = capturedArgs?.params as Record<string, string | number> | undefined
      const resolvedPath = resolveTemplate(path, paramsRecord)
      const hasOptimisticData = opts?.optimisticData !== undefined

      // Dev-mode: warn when a single template-hook instance is trigger'd with
      // different params while a previous call is still in-flight. We check the
      // ref rather than SWR's `isMutating` because React state updates lag a
      // render — synchronous bursts (e.g. `Promise.all([trigger(a), trigger(b)])`)
      // would see stale `isMutating === false` in both closures and the warning
      // would never fire. The ref is updated synchronously on trigger entry.
      if (isDev && paramsRecord) {
        const prev = inFlightParamsRef.current

        if (prev && JSON.stringify(prev) !== JSON.stringify(paramsRecord)) {
          logger.warn(
            `Concurrent trigger on template useMutation: ${method} ${String(path)}. ` +
              `In-flight params=${JSON.stringify(prev)}, new params=${JSON.stringify(paramsRecord)}. ` +
              `isMutating/error state will be shared between the two calls. ` +
              `Use per-row hook instances with concrete paths (e.g. useMutation('${method}', providerPath(id))) for parallel writes.`
          )
        }
      }

      inFlightParamsRef.current = paramsRecord ?? null

      // Apply optimistic update if optimisticData is provided
      if (hasOptimisticData) {
        await globalMutate([resolvedPath], opts.optimisticData, false)
      }

      try {
        // SAFETY: Resolution substitutes this trigger's params; method, body, query and response keep the same endpoint owner.
        const request = apiFetcher(resolvedPath as ConcreteApiPaths, {
          body: capturedArgs?.body,
          query: capturedArgs?.query
        })

        const [requestOutcome] = await Promise.allSettled([request, swrTrigger({ request })])

        if (requestOutcome.status === 'rejected') throw requestOutcome.reason
        const result = requestOutcome.value

        // Run refresh after the mutation resolves. We do this in `trigger`
        // itself (not SWR's onSuccess) so args/result are closure-captured
        // and tied to this specific call.
        //
        // Refresh is an after-success side effect, not part of the mutation's
        // success contract. If a user-provided function-form refresh throws
        // (e.g. dereferences a missing arg), or if SWR revalidation surfaces
        // an error, we must NOT propagate it — the server-side mutation has
        // already succeeded and the caller's `await trigger()` must resolve
        // accordingly. Log and continue instead.
        const refreshOpt = opts?.refresh

        if (refreshOpt) {
          try {
            const keys = typeof refreshOpt === 'function' ? refreshOpt({ args: capturedArgs, result }) : refreshOpt

            if (keys.length > 0) {
              await invalidatePathPatterns(cache, globalMutate, keys)
            }
          } catch (refreshErr) {
            logger.warn(`Refresh failed after successful ${method} ${String(path)}; cache may be stale`, {
              error: refreshErr
            })
          }
        }

        try {
          opts?.onSuccess?.(result)
        } catch (callbackErr) {
          logger.warn(`onSuccess callback failed after successful ${method} ${String(path)}`, {
            error: callbackErr
          })
        }

        // Revalidate after optimistic update completes
        if (hasOptimisticData) {
          await globalMutate([resolvedPath])
        }

        return result
      } catch (err) {
        // Rollback optimistic update on error
        if (hasOptimisticData) {
          await globalMutate([resolvedPath])
        }

        try {
          opts?.onError?.(err as Error)
        } catch (callbackErr) {
          logger.warn(`onError callback failed while handling ${method} ${String(path)}`, {
            error: callbackErr
          })
        }

        throw err
      } finally {
        if (inFlightParamsRef.current === paramsRecord) {
          inFlightParamsRef.current = null
        }
      }
    },
    [apiFetcher, cache, globalMutate, method, path, swrTrigger]
  )

  return {
    trigger,
    isLoading: isMutating,
    error
  }
}

/**
 * Hook to invalidate SWR cache entries and trigger revalidation.
 *
 * Use this to manually clear cached data and force a fresh fetch.
 *
 * @returns Invalidate function that accepts keys to invalidate
 *
 * @example
 * const invalidate = useInvalidateCache()
 *
 * // Invalidate specific path
 * await invalidate('/topics')
 *
 * // Invalidate multiple paths
 * await invalidate(['/topics', '/messages'])
 *
 * // Invalidate all cached data
 * await invalidate(true)
 *
 * @example
 * // `/*` prefix invalidates all sub-paths of a resource
 * await invalidate('/providers/*')
 * await invalidate(['/providers', '/providers/*'])
 *
 * @remarks
 * Path-based invalidation (string / string[] forms) covers both array-shaped
 * cache keys and `useSWRInfinite` keys. SWR's filter API skips infinite keys
 * at the source, so those are enumerated and mutated explicitly.
 */
export function useInvalidateCache() {
  const { mutate, cache } = useSWRConfig()

  const invalidate = useCallback(
    async (keys?: string | string[] | boolean): Promise<void> => {
      if (keys === true || keys === undefined) {
        await mutate(() => true)

        return
      }

      if (keys === false) return
      const patterns = typeof keys === 'string' ? [keys] : keys
      await invalidatePathPatterns(cache, mutate, patterns)
    },
    [cache, mutate]
  )

  return invalidate
}

/**
 * Prefetch data to warm up the cache before user interactions.
 *
 * Uses SWR preload to fetch and cache data. Subsequent useQuery calls
 * with the same path and query will use the cached data immediately.
 *
 * @param path - API endpoint path to prefetch
 * @param options - Prefetch options
 * @param options.query - Query parameters (must match useQuery call)
 * @returns Promise resolving to the fetched data
 *
 * @example
 * // Prefetch on hover
 * onMouseEnter={() => prefetch('/topics/abc')}
 *
 * @example
 * // Prefetch with query params
 * await prefetch('/messages', { query: { topicId: 'abc', limit: 20 } })
 * // Later, this will be instant:
 * const { data } = useQuery('/messages', { query: { topicId: 'abc', limit: 20 } })
 *
 * @example
 * // Template path + params — produces the same cache key as useQuery('/providers/:id', {...})
 * await prefetch('/providers/:providerId', { params: { providerId } })
 */
export function prefetch<TPath extends ApiPath>(
  path: TPath,
  options?: ParamsOption<TPath, 'GET'> & {
    query?: QueryParamsForPath<TPath, 'GET'>
  }
): Promise<ResponseForPath<TPath, 'GET'>> {
  const resolvedPath = resolveTemplate(path, options?.params)
  const key = buildSWRKey(resolvedPath, options?.query)

  return preload(key, getFetcher)
}

/**
 * Hook: snapshot-read a cached GET response WITHOUT subscribing.
 *
 * Returns a reader function that peeks the current value of a cache key and
 * returns `undefined` when the key has not been fetched yet. The reader does
 * NOT subscribe — calling it does not re-render the component when the cache
 * entry changes.
 *
 * Use this for one-shot reads inside callbacks or optimistic-update reducers
 * where re-rendering on cache change is explicitly undesirable (e.g.
 * {@link useMutation} callbacks, drag-and-drop optimistic writes). For
 * reactive access, use {@link useQuery} instead.
 * Pass `infinite: { limit }` as the third reader argument to read aggregate pages.
 *
 * This hook is the ONLY sanctioned place in the codebase to reach for SWR's
 * internal key serialization (`unstable_serialize`) and raw cache API — any
 * other hook that needs non-reactive cache reads must go through here so the
 * unstable-surface stays confined to a single file.
 *
 * @example
 * // Inside a callback, peek the current collection before computing an
 * // optimistic overlay.
 * const readSnapshot = useReadCache()
 * const handleDrop = (next: Item[]) => {
 *   const current = readSnapshot<{ items: Item[] }>('/mcp-servers')
 *   // ...derive optimistic value from current + next
 * }
 */
export function useReadCache() {
  const { cache } = useSWRConfig()

  return useCallback(
    <TResponse = unknown>(
      path: ConcreteApiPaths | TemplateApiPaths,
      // oxlint-disable-next-line anti-slop/no-object-parameters -- Cache identity accepts endpoint-owned query objects without interpreting or validating their fields.
      query?: object,
      infinite?: { limit: number }
    ): TResponse | undefined => {
      const hasQuery = query !== undefined && Object.keys(query).length > 0

      const serialized = infinite
        ? unstable_serialize_infinite(createInfiniteQueryKeyGetter(path, query, infinite.limit))
        : hasQuery
          ? unstable_serialize([path, query])
          : unstable_serialize([path])

      const entry = cache.get(serialized)

      // SAFETY: SWR erases per-key data types; callers own TResponse and must use the writer's path, query and limit.
      return entry?.data as TResponse | undefined
    },
    [cache]
  )
}

/**
 * Hook: write a value into the cache under a GET key WITHOUT triggering a
 * revalidation.
 *
 * Returns a writer function that mirrors {@link useQuery}'s cache-key shape
 * — pass the same `path` (+ optional `query`) you would to `useQuery` and it
 * overwrites that entry in-place. This is the sanctioned form of
 * `mutate(key, value, false)` for the DataApi layer; `useReorder` and any
 * future hook needing to seed an optimistic overlay go through here instead
 * of touching `useSWRConfig` directly.
 *
 * The write does NOT mark the entry stale and does NOT schedule a fetch —
 * callers who need a follow-up revalidate use {@link useInvalidateCache} or
 * rely on {@link useMutation}'s `refresh` option to handle it.
 *
 * @example
 * const writeCache = useWriteCache()
 * const invalidate = useInvalidateCache()
 *
 * // Seed an optimistic value derived from the current cache + user input.
 * await writeCache('/mcp-servers', nextCollection)
 * try {
 *   await patchServer({ body })
 * } catch (err) {
 *   // Rollback: force server truth back into cache.
 *   await invalidate('/mcp-servers')
 *   throw err
 * }
 */
export function useWriteCache() {
  const { mutate } = useSWRConfig()

  return useCallback(
    async <TResponse = unknown>(
      path: ConcreteApiPaths | TemplateApiPaths,
      value: TResponse,
      // oxlint-disable-next-line anti-slop/no-object-parameters -- Cache identity accepts endpoint-owned query objects without interpreting or validating their fields.
      query?: object
    ): Promise<void> => {
      const hasQuery = query !== undefined && Object.keys(query).length > 0
      const key = hasQuery ? [path, query] : [path]
      // `false` (third arg) tells SWR: overwrite the cached value and skip
      // revalidation. Critical for optimistic overlays — we want the UI to
      // see the value immediately without racing with a GET.
      await mutate(key, value, false)
    },
    [mutate]
  )
}

// ============================================================================
// Infinite Query Hook
// ============================================================================

/**
 * Infinite scrolling hook with cursor-based pagination.
 *
 * Loads pages on demand using cursor tokens and exposes the full response
 * objects via `pages`. Top-level response metadata (e.g.
 * `BranchMessagesResponse.activeNodeId`) is preserved at full precision —
 * no casting required. Use {@link useInfiniteFlatItems} to derive a flattened
 * item list from `pages` with explicit ordering.
 *
 * @param path - API endpoint path (must return a `CursorPaginationResponse`
 *   shape per its schema; offset-paginated paths are rejected at compile time)
 * @param options - Infinite query options
 * @param options.query - Additional query parameters (cursor/limit are managed internally)
 * @param options.limit - Items per page (default: 10)
 * @param options.enabled - Set to false to disable fetching (default: true)
 * @param options.swrOptions - Override SWR infinite configuration
 * @returns Infinite query result with full pages, pagination controls, and loading states
 *
 * @remarks
 * Path generic inference is what makes the cursor-vs-offset guard fire. Always
 * pass the path as a literal argument and let TypeScript infer `TPath`. An
 * explicit generic injection like `useInfiniteQuery<'/some-path'>(...)` may
 * bypass the guard if `ResponseForPath` collapses to `any` for the path.
 *
 * @example
 * // Simple feed (page0 newest, within-page descending) — items in display order
 * const { pages, hasNext, loadNext, isLoading } = useInfiniteQuery('/feed')
 * const items = useInfiniteFlatItems(pages)
 *
 * @example
 * // Branch-walk in `column-reverse` chat container (page0 newest, within-page
 * // ascending). `reverseItems: true` flips each page so the flat output is
 * // newest-first and feeds straight into the reversed container.
 * const { pages, hasNext, loadNext } = useInfiniteQuery('/topics/:topicId/messages', {
 *   params: { topicId }
 * })
 * const messages = useInfiniteFlatItems(pages, { reverseItems: true })
 * const activeNodeId = pages[0]?.activeNodeId ?? null  // top-level metadata, no cast
 *
 * @example
 * // With filters and custom limit
 * const { pages, loadNext } = useInfiniteQuery('/messages', {
 *   query: { topicId: 'abc' },
 *   limit: 50
 * })
 */
export function useInfiniteQuery<TPath extends ApiPath>(
  path: CursorPaginatedPath<TPath>,
  options?: InfiniteQueryOptions<TPath>
): UseInfiniteQueryResult<ResponseForPath<TPath, 'GET'>> {
  const limit = options?.limit ?? 10
  const enabled = options?.enabled !== false

  const swrOptions = useMemo(
    () => ({
      ...DEFAULT_SWR_OPTIONS,
      ...options?.swrOptions,
      parallel: false
    }),
    [options?.swrOptions]
  )

  // Resolve template once per render; key dependencies include the resolved
  // value so identity changes propagate to SWR cache keys.
  const resolvedPath = resolveTemplate(path, options?.params)

  const getKey = useMemo(
    () => createInfiniteQueryKeyGetter(resolvedPath, options?.query, limit, enabled),
    [resolvedPath, options?.query, limit, enabled]
  )
  const infiniteFetcher = (key: InfiniteQueryKey) => {
    const page = getFetcher(key as [ConcreteApiPaths, QueryParamsForPath<ConcreteApiPaths, 'GET'>?]) as Promise<
      ResponseForPath<TPath, 'GET'>
    >
    const accept = strictPageReads.get(key)
    if (accept) {
      strictPageReads.delete(key)
      accept(page)
    }
    return page
  }

  const swrResult = useSWRInfinite<ResponseForPath<TPath, 'GET'>, Error, typeof getKey>(
    getKey,
    infiniteFetcher,
    swrOptions
  )

  const { error, isLoading, isValidating, mutate, setSize } = swrResult

  // Stabilize `pages` reference: when SWR's `data` is unchanged across rerenders
  // the consumer gets `===` equality, which is required for `useInfiniteFlatItems`
  // and other downstream `useMemo`s to skip recomputation.
  const pages = useMemo<ResponseForPath<TPath, 'GET'>[]>(() => swrResult.data ?? [], [swrResult.data])

  const hasNext = useMemo(() => {
    if (!pages.length) return false

    // SAFETY: CursorPaginatedPath selects a cursor response; only its nextCursor projection is consumed here.
    const last = pages[pages.length - 1] as Pick<CursorPaginationResponse<unknown>, 'nextCursor'>

    return !!last.nextCursor
  }, [pages])

  // Rapid double-clicks are deduped by SWR's `dedupingInterval` — no callback-level guard needed.
  const loadNext = useCallback(() => {
    if (hasNext) void setSize((s) => s + 1)
  }, [hasNext, setSize])

  const { cache, compare: defaultCompare } = useSWRConfig()
  const compare = swrOptions.compare ?? defaultCompare
  const lifetime = useInfiniteQueryLifetime(unstable_serialize_infinite(getKey))
  const { size } = swrResult
  const refresh = useCallback(
    async (options?: { throwOnError?: boolean }) => {
      if (!options?.throwOnError) return mutate()
      const signal = lifetime.signal
      if (!signal || signal.aborted) throw new Error('History read is no longer active')
      const reads: Promise<ResponseForPath<TPath, 'GET'>>[] = []
      let selected = 0
      const accept = (page: Promise<unknown>) => reads.push(page as Promise<ResponseForPath<TPath, 'GET'>>)
      const [get, , subscribe] = createCacheHelper<ResponseForPath<TPath, 'GET'>[]>(cache, lifetime.key)
      const settled = Promise.withResolvers<void>()
      const cancelled = Promise.withResolvers<void>()
      const cancel = () => cancelled.resolve()
      signal.addEventListener('abort', cancel, { once: true })
      const unsubscribe = subscribe(lifetime.key, (current, previous) => {
        if (previous.isValidating && !current.isValidating) settled.resolve()
      })
      try {
        await mutate((current) => current, {
          populateCache: false,
          revalidate(_page, key) {
            if (Array.isArray(key)) {
              selected++
              strictPageReads.set(key, accept)
            }
            return true
          }
        })
        if (!selected) throw new Error('No pages selected for revalidation')
        await Promise.race([settled.promise, cancelled.promise])
        const fresh = await Promise.race([Promise.all(reads), cancelled.promise])
        if (!fresh || signal.aborted) throw new Error('History read is no longer active')
        const last = fresh.at(-1) as CursorPaginationResponse<unknown> | undefined
        if (!last || fresh.length !== selected || (fresh.length < size && last.nextCursor))
          throw new Error('Incomplete pages after revalidation')
        const cached = get().data
        return cached && compare(fresh, cached) ? cached : fresh
      } finally {
        unsubscribe()
        signal.removeEventListener('abort', cancel)
      }
    },
    [cache, lifetime, compare, mutate, size]
  )
  const reset = useCallback(() => setSize(1), [setSize])

  return {
    pages,
    isLoading,
    isRefreshing: isValidating,
    error,
    hasNext,
    loadNext,
    refresh,
    reset,
    mutate
  }
}

/**
 * Returns a cache-only writer scoped to one infinite query key.
 *
 * Unlike SWR's bound mutator, a captured writer keeps targeting the query that
 * created it after the mounted hook switches keys. It never revalidates; use
 * the query's regular `mutate` or `refresh` for SWR request lifecycle behavior.
 * Pass the pages read before a server request as `expectedPages` to publish a replacement only if the cache is still idle and unchanged.
 */
export function useWriteInfiniteCache<TPath extends ApiPath>(
  path: CursorPaginatedPath<TPath>,
  options?: Omit<InfiniteQueryOptions<TPath>, 'enabled' | 'swrOptions'>
) {
  return useInfiniteCacheWriter<ResponseForPath<TPath, 'GET'>>(resolveTemplate(path, options?.params), options)
}

interface InfiniteCacheSnapshotOptions {
  query?: Parameters<ReturnType<typeof useReadCache>>[1]
  limit?: number
}

/** Writes caller-owned page snapshots without claiming a complete API response shape. */
export function useWriteInfiniteCacheSnapshot(path: string, options?: InfiniteCacheSnapshotOptions) {
  return useInfiniteCacheWriter<unknown>(path, options)
}

function useInfiniteCacheWriter<Page>(resolvedPath: string, options?: InfiniteCacheSnapshotOptions) {
  const { cache, mutate } = useSWRConfig()
  const { getKey, infiniteCacheKey } = useInfiniteCacheKeys(resolvedPath, options?.query, options?.limit)

  return useCallback(
    async (value: InfiniteCacheValue<Page>, expectedPages?: Page[]) => {
      const collectPageEntries = (cachedPages: Page[] | undefined) => {
        const entries: Array<{ key: InfiniteQueryKey; page: Page; serializedKey: string }> = []

        if (!cachedPages) return entries

        let previousPage: Parameters<InfiniteQueryKeyGetter>[1] = null

        for (let index = 0; index < cachedPages.length; index++) {
          const page = cachedPages[index]
          const key = getKey(index, previousPage)

          if (!key) break
          entries.push({ key, page, serializedKey: unstable_serialize(key) })
          previousPage = page ? {} : null

          if (typeof page === 'object' && page !== null && 'nextCursor' in page)
            previousPage = { nextCursor: page.nextCursor }
        }

        return entries
      }

      if (expectedPages) {
        const [get, publish] = createCacheHelper<Page[]>(cache, infiniteCacheKey)
        const current = get()
        if (current.isValidating || current.data !== expectedPages || !Array.isArray(value)) return
        for (const { page, serializedKey } of collectPageEntries(value)) {
          const [getPage, publishPage] = createCacheHelper<Page>(cache, serializedKey)
          if (getPage().data !== page) publishPage({ data: page })
        }
        const next = { data: value, _l: value.length }
        publish(next)
        return value
      }

      let didCommit = false
      let didChange = false
      let committedPages: Page[] | undefined
      let previousPages: Page[] | undefined

      // Scoped mutate accepts an undefined async result through its callback contract.
      // Keep an omitted value as revalidation instead of writing undefined.
      const mutationValue = typeof value === 'function' || value === undefined ? value : () => value

      const pages = await mutate<Page[] | undefined, Page[]>(infiniteCacheKey, mutationValue, {
        revalidate: false,
        populateCache: (nextPages: Page[] | undefined, currentPages: Page[] | undefined) => {
          didCommit = true

          if (nextPages === currentPages) return currentPages
          didChange = true
          previousPages = currentPages
          committedPages = nextPages ?? []
          // SWR Infinite stores its loaded page count beside the aggregate data.
          const nextState = { ...cache.get(infiniteCacheKey), _l: Math.max(committedPages.length, 1) }
          cache.set(infiniteCacheKey, nextState)

          return committedPages
        }
      })

      if (!didCommit || !didChange) return pages
      // SWR returns superseded async values without committing them; only mirror the committed aggregate.
      const ownsAggregateCommit = () => cache.get(infiniteCacheKey)?.data === committedPages

      if (!ownsAggregateCommit()) return pages

      const previousPageEntries = collectPageEntries(previousPages)
      const nextPageEntries = collectPageEntries(Array.isArray(pages) ? pages : undefined)
      const nextPageKeys = new Set(nextPageEntries.map((entry) => entry.serializedKey))
      const pageMutations: Promise<unknown>[] = []

      for (const { key, page } of nextPageEntries) {
        pageMutations.push(
          mutate(key, (currentPage: Page | undefined) => (ownsAggregateCommit() ? page : currentPage), {
            revalidate: false
          })
        )
      }

      for (const { key, serializedKey } of previousPageEntries) {
        if (nextPageKeys.has(serializedKey)) continue
        pageMutations.push(
          mutate(key, (currentPage: Page | undefined) => (ownsAggregateCommit() ? undefined : currentPage), {
            revalidate: false
          }).then(() => {
            if (ownsAggregateCommit()) cache.delete(serializedKey)
          })
        )
      }

      await Promise.all(pageMutations)

      if (!ownsAggregateCommit()) return pages

      if (!Array.isArray(pages)) {
        const aggregateState = { ...cache.get(infiniteCacheKey) }
        // oxlint-disable-next-line anti-slop/no-known-value-widening -- SAFETY: Only SWR's private length key is deleted from a detached clone; its value is never interpreted.
        delete (aggregateState as { _l?: unknown })._l
        cache.set(infiniteCacheKey, aggregateState)
      }

      return pages
    },
    [cache, getKey, infiniteCacheKey, mutate]
  )
}

/** Updates the items on a loaded page, preserving the cursor chain and every other page's cache. */
export function useWriteInfinitePage<TPath extends ApiPath>(
  path: CursorPaginatedPath<TPath>,
  options?: Omit<InfiniteQueryOptions<TPath>, 'enabled' | 'swrOptions'>
) {
  type Page = Extract<ResponseForPath<TPath, 'GET'>, CursorPaginationResponse<unknown>>
  const { cache } = useSWRConfig()
  const { getKey, infiniteCacheKey } = useInfiniteCacheKeys(
    resolveTemplate(path, options?.params),
    options?.query,
    options?.limit
  )

  const lifetime = useInfiniteQueryLifetime(infiniteCacheKey)

  return useCallback(
    async (index: number, update: (page: Page) => Page['items']): Promise<void> => {
      const [get, publishPages, subscribe] = createCacheHelper<Page[]>(cache, lifetime.key)
      // Mutating a validating SWR key discards its pending response, including a branch switch.
      const signal = lifetime.signal
      while (get().isValidating) {
        if (!signal || signal.aborted) return
        const settled = Promise.withResolvers<void>()
        const unsubscribe = subscribe(lifetime.key, (state) => {
          if (!state.isValidating) settled.resolve()
        })
        const cancel = () => settled.resolve()
        signal.addEventListener('abort', cancel, { once: true })
        await settled.promise
        signal.removeEventListener('abort', cancel)
        unsubscribe()
        if (signal.aborted) return
      }
      const pages = get().data
      const page = pages?.[index]
      if (!pages || !page) return
      const key = getKey(index, index === 0 ? null : pages[index - 1])
      if (!key) return
      const items = update(page)
      if (items === page.items) return
      const nextPage = { ...page, items }
      const nextPages = pages.slice()
      nextPages[index] = nextPage
      // A row write owns the data field. SWR's mutate would also clear a branch fetch error.
      const [, publishPage] = createCacheHelper<Page>(cache, unstable_serialize(key))
      publishPage({ data: nextPage })
      publishPages({ data: nextPages })
    },
    [cache, getKey, lifetime]
  )
}

/**
 * Derive a flat list of items from {@link useInfiniteQuery}'s `pages`.
 *
 * `useInfiniteQuery` deliberately exposes the raw `pages` array — flattening
 * is left to the consumer because the right order depends on both the
 * endpoint's pagination shape (does the server return newest-first or
 * oldest-first per page?) and the container layout (is it `column-reverse`?).
 *
 * Two independent reverse switches cover the realistic cases:
 *
 * - `reversePages` flips the order of pages before flattening
 * - `reverseItems` flips items within each page before flattening
 *
 * @example
 * // Simple feed: page0 newest, within-page descending — display order matches load order
 * useInfiniteFlatItems(pages)
 *
 * @example
 * // Branch-walk in `column-reverse` chat container: page0 newest, within-page
 * // ascending. `reverseItems: true` flips each page so output is newest-first
 * // and feeds straight into the reversed layout.
 * useInfiniteFlatItems(pages, { reverseItems: true })
 *
 * @example
 * // Plain time-ascending render (non-`column-reverse` container): pages newest
 * // first, within-page descending — flip pages to read oldest first.
 * useInfiniteFlatItems(pages, { reversePages: true })
 *
 * @remarks
 * The output reference is stable when `pages` and the option flags are stable
 * — pair this with the stabilized `pages` returned by {@link useInfiniteQuery}
 * to avoid downstream rerenders.
 */
export function useInfiniteFlatItems<P extends CursorPaginationResponse<any>>(
  pages: P[] | undefined,
  options?: {
    /** Reverse the order of pages before flattening. */
    reversePages?: boolean
    /** Reverse the items within each page before flattening. */
    reverseItems?: boolean
  }
): P extends CursorPaginationResponse<infer T> ? T[] : never {
  const reversePages = options?.reversePages
  const reverseItems = options?.reverseItems

  // SAFETY: Each page contributes its own items; reversing copies arrays and preserves every item reference.
  return useMemo(() => {
    if (!pages) return []
    const orderedPages = reversePages ? pages.slice().reverse() : pages
    const flattenPage = (page: P) => (reverseItems ? [...page.items].reverse() : page.items)

    return orderedPages.flatMap(flattenPage)
  }, [pages, reversePages, reverseItems]) as P extends CursorPaginationResponse<infer T> ? T[] : never
}

// ============================================================================
// Paginated Query Hook
// ============================================================================

/**
 * Paginated data fetching hook with offset-based navigation.
 *
 * Provides page-by-page navigation with previous/next controls.
 * Automatically resets to page 1 when query parameters change.
 *
 * @param path - API endpoint path (must return OffsetPaginationResponse)
 * @param options - Pagination options
 * @param options.query - Additional query parameters (page/limit are managed internally)
 * @param options.limit - Items per page (default: 10)
 * @param options.enabled - Set to false to disable fetching (default: true)
 * @param options.swrOptions - Override SWR configuration
 * @returns Paginated query result with items, page info, and navigation controls
 *
 * @example
 * // Basic pagination
 * const { items, page, hasNext, hasPrev, nextPage, prevPage } = usePaginatedQuery('/topics')
 *
 * return (
 *   <div>
 *     {items.map(item => <Item key={item.id} {...item} />)}
 *     <button onClick={prevPage} disabled={!hasPrev}>Prev</button>
 *     <span>Page {page}</span>
 *     <button onClick={nextPage} disabled={!hasNext}>Next</button>
 *   </div>
 * )
 *
 * @example
 * // With search filter
 * const { items, total } = usePaginatedQuery('/topics', {
 *   query: { search: searchTerm },
 *   limit: 20
 * })
 *
 * @example
 * // Template path: paginated API keys of a specific provider
 * const { items } = usePaginatedQuery('/providers/:providerId/api-keys', {
 *   params: { providerId },
 *   limit: 20
 * })
 */
export function usePaginatedQuery<TPath extends ApiPath>(
  path: OffsetPaginatedPath<TPath>,
  options?: ParamsOption<TPath, 'GET'> & {
    /** Additional query parameters (page/limit are managed internally) */
    query?: Omit<QueryParamsForPath<TPath, 'GET'>, 'page' | 'limit'>
    /** Items per page (default: 10) */
    limit?: number
    /** Set to false to disable fetching (default: true) */
    enabled?: boolean
    /** Override SWR configuration */
    swrOptions?: SWRConfiguration
  }
): UsePaginatedQueryResult<InferPaginatedItem<TPath>, ResponseForPath<TPath, 'GET'>> {
  const [currentPage, setCurrentPage] = useState(1)
  const limit = options?.limit || 10

  // Reset page to 1 when query content changes. Uses SWR's stableHash (via
  // unstable_serialize) so key reorders like `{a,b}` vs `{b,a}` don't trigger
  // false resets, and so the dep aligns with how SWR computes cache keys.
  const queryKey = unstable_serialize([options?.query ?? {}])
  useEffect(() => {
    setCurrentPage(1)
  }, [queryKey])

  // Build query with pagination params
  const queryWithPagination = {
    ...options?.query,
    page: currentPage,
    limit
  }

  // SAFETY: OffsetPaginatedPath limits this query to endpoints that accept page/limit.
  const queryOptions = {
    params: options?.params,
    query: queryWithPagination as QueryParamsForPath<TPath, 'GET'>,
    enabled: options?.enabled,
    swrOptions: options?.swrOptions
  }

  // SAFETY: Path and forwarded params share TPath; TypeScript cannot retain that conditional correlation here.
  const { data, isLoading, isRefreshing, error, refetch } = useQuery<TPath>(
    path,
    queryOptions as typeof queryOptions & ParamsOption<TPath, 'GET'>
  )

  // SAFETY: OffsetPaginatedPath selects items and total; this restores their generic projection without transforming data.
  const paginatedData = data as Pick<OffsetPaginationResponse<InferPaginatedItem<TPath>>, 'items' | 'total'> | undefined
  const items = paginatedData?.items ?? EMPTY_ITEMS
  const total = paginatedData?.total || 0
  const totalPages = Math.ceil(total / limit)

  const hasNext = currentPage < totalPages
  const hasPrev = currentPage > 1

  // Memoized on the gating booleans (not `[]`): the guards must stay fresh or
  // navigation would run past the page bounds. Identity changes only when
  // page availability actually flips.
  const nextPage = useCallback(() => {
    if (hasNext) {
      setCurrentPage((prev) => prev + 1)
    }
  }, [hasNext])

  const prevPage = useCallback(() => {
    if (hasPrev) {
      setCurrentPage((prev) => prev - 1)
    }
  }, [hasPrev])

  const reset = useCallback(() => {
    setCurrentPage(1)
  }, [])

  const goToPage = useCallback((page: number) => {
    if (Number.isInteger(page) && page > 0) setCurrentPage(page)
  }, [])

  return {
    items,
    total,
    page: currentPage,
    isLoading,
    isRefreshing,
    error,
    hasNext,
    hasPrev,
    prevPage,
    nextPage,
    refresh: refetch,
    reset,
    goToPage
  }
}

// ============================================================================
// Internal Utilities
// ============================================================================

/**
 * Create a type-safe API fetcher for the specified HTTP method.
 *
 * @internal
 * @param method - HTTP method to use
 * @returns Async function that makes the API request
 */
function createApiFetcher<TPath extends ApiPath, TMethod extends 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'>(
  method: TMethod
) {
  return async (
    path: ConcreteApiPaths,
    options?: {
      body?: BodyForPath<TPath, TMethod>
      query?: QueryParamsForPath<TPath, TMethod>
    }
  ): Promise<ResponseForPath<TPath, TMethod>> => {
    const query = options?.query

    switch (method) {
      case 'GET':
        // SAFETY: The resolved path retains the captured schema owner; the method selects this service branch, which TypeScript cannot infer for generics.
        return dataApiService.get(path, {
          query: query as QueryParamsForPath<ConcreteApiPaths, 'GET'> | undefined
        }) as Promise<ResponseForPath<TPath, TMethod>>
      case 'POST':
        // SAFETY: The resolved path retains the captured schema owner; the method selects this service branch, which TypeScript cannot infer for generics.
        return dataApiService.post(path, {
          body: options?.body,
          query
        }) as Promise<ResponseForPath<TPath, TMethod>>
      case 'PUT':
        // SAFETY: The resolved path retains the captured schema owner; the method selects this service branch, which TypeScript cannot infer for generics.
        return dataApiService.put(path, {
          body: options?.body || {},
          query
        }) as Promise<ResponseForPath<TPath, TMethod>>
      case 'DELETE':
        // SAFETY: The resolved path retains the captured schema owner; the method selects this service branch, which TypeScript cannot infer for generics.
        return dataApiService.delete(path, {
          query: query as QueryParamsForPath<ConcreteApiPaths, 'DELETE'> | undefined
        }) as Promise<ResponseForPath<TPath, TMethod>>
      case 'PATCH':
        // SAFETY: The resolved path retains the captured schema owner; the method selects this service branch, which TypeScript cannot infer for generics.
        return dataApiService.patch(path, {
          body: options?.body,
          query
        }) as Promise<ResponseForPath<TPath, TMethod>>
      default:
        throw new Error(`Unsupported method: ${method}`)
    }
  }
}

/**
 * Build SWR cache key from resolved path and optional query parameters.
 *
 * Path must already be template-resolved (via {@link resolveTemplate}) so that
 * a `useQuery('/providers/:id', { params: { id: 'abc' } })` call and a caller
 * passing `'/providers/abc'` directly produce byte-for-byte identical keys.
 *
 * @internal
 * @param path - Resolved (concrete) API endpoint path
 * @param query - Optional query parameters
 * @returns Tuple of [path] or [path, query] for SWR cache key
 */
function buildSWRKey<TQuery>(path: string, query?: TQuery): [string] | [string, TQuery] {
  if (query && Object.keys(query).length > 0) {
    return [path, query]
  }

  return [path]
}

/**
 * SWR fetcher function for GET requests.
 *
 * @internal
 * @param key - SWR cache key tuple [path, query?]
 * @returns Promise resolving to the API response
 */
function getFetcher<TPath extends ConcreteApiPaths>([path, query]: [TPath, QueryParamsForPath<TPath, 'GET'>?]): Promise<
  ResponseForPath<TPath, 'GET'>
> {
  const apiFetcher = createApiFetcher<TPath, 'GET'>('GET')

  return apiFetcher(path, { query })
}

/**
 * Validate a refresh pattern in dev mode.
 *
 * Enforces:
 * - Patterns ending with `*` must end with `/*` (complete path segment prefix)
 * - Prefix must be at least 2 characters after the leading slash (no bare `/*` or `/x*`)
 *
 * @internal
 * @throws Error in development mode if pattern is invalid; silent in production
 */
function assertValidPattern(pattern: string): void {
  if (!isDev) return

  if (pattern.endsWith('*') && !pattern.endsWith('/*')) {
    const msg = `Invalid refresh pattern "${pattern}": wildcard must be a full path segment (use "/foo/*" not "/foo*")`
    logger.error(msg)
    throw new Error(msg)
  }

  if (pattern === '/*' || pattern === '*') {
    const msg = `Invalid refresh pattern "${pattern}": bare wildcard would invalidate unrelated caches`
    logger.error(msg)
    throw new Error(msg)
  }
}

/**
 * Create a filter function that matches SWR cache keys by path.
 *
 * Matches cache keys in the form [path] or [path, query].
 *
 * Pattern semantics:
 * - `"/providers"` → exact match only `["/providers"]`
 * - `"/providers/*"` → prefix match all `["/providers/...", ...]`; preserves trailing `/`
 *   to avoid false positives on sibling resources like `/providers-archived`
 *
 * @internal
 * @param pattern - Path pattern; trailing `/*` enables prefix matching
 * @returns Filter function for use with SWR's mutate
 */
function createKeyMatcher(pattern: string): (key: unknown) => boolean {
  assertValidPattern(pattern)

  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -1) // keep trailing '/'

    return (key) => Array.isArray(key) && typeof key[0] === 'string' && key[0].startsWith(prefix)
  }

  return (key) => Array.isArray(key) && key[0] === pattern
}

/**
 * Create a filter function that matches multiple paths.
 *
 * Supports a mix of exact and prefix (`/*`) patterns. See {@link createKeyMatcher}
 * for pattern semantics.
 *
 * @internal
 * @param patterns - Array of API paths; each may end with `/*` for prefix matching
 * @returns Filter function for use with SWR's mutate
 */
function createMultiKeyMatcher(patterns: string[]): (key: unknown) => boolean {
  patterns.forEach(assertValidPattern)
  const exact = patterns.filter((p) => !p.endsWith('/*'))
  const prefixes = patterns.flatMap((p) => (p.endsWith('/*') ? [p.slice(0, -1)] : []))

  return (key) => {
    if (!Array.isArray(key) || typeof key[0] !== 'string') return false
    const k = key[0]

    return exact.includes(k) || prefixes.some((prefix) => k.startsWith(prefix))
  }
}

// Mirror of SWR's internal INFINITE_PREFIX. Inlined rather than imported from
// `swr/_internal` (non-stable subpath). Verified in:
//   node_modules/swr/dist/_internal/constants.js
//   node_modules/swr/dist/infinite/index.js (key = INFINITE_PREFIX + stableHash(firstPageKey))
//
// stableHash of an array is `'@' + stableHash(elem) + ',' ...`; stableHash of
// a string is `JSON.stringify(s)`. So an infinite cache key whose first-page
// key is `[path, query]` looks like `'$inf$@"<path>",<rest>,'`.
const INFINITE_PREFIX = '$inf$'

/**
 * Extract the API path from an SWR infinite cache key string.
 *
 * The first-page key is `[path, ...]`, stableHash'd to `@"<path>",<rest>`.
 * We scan until the first unescaped `"` — `JSON.stringify` escapes any inner
 * `"` as `\"`, so a user-supplied param value containing `"` does not break
 * extraction (whereas a naive `indexOf('"')` would trip on it). Final slice
 * is `JSON.parse`d to restore the original unescaped string.
 *
 * Returns `undefined` for any unrecognized shape so callers can skip rather
 * than throw. A `useSWRInfinite` consumer whose `getKey` returns a non-array
 * first-page key (e.g. a bare string) would fall through here.
 *
 * @internal
 */
function extractInfinitePath(key: string): string | undefined {
  if (!key.startsWith(INFINITE_PREFIX)) return undefined
  const openIdx = key.indexOf('@"', INFINITE_PREFIX.length)

  if (openIdx !== INFINITE_PREFIX.length) return undefined
  const pathStart = openIdx + 2
  let i = pathStart

  while (i < key.length) {
    const ch = key.charCodeAt(i)

    if (ch === 0x5c /* '\' */) {
      i += 2
      continue
    }

    if (ch === 0x22 /* '"' */) {
      try {
        // SAFETY: The scanner slices exactly one quoted JSON literal; successful parsing therefore yields a string.
        return JSON.parse(key.slice(pathStart - 1, i + 1)) as string
      } catch {
        return undefined
      }
    }

    i += 1
  }

  return undefined
}

/**
 * Find every `$inf$`-prefixed cache key whose embedded path matches one of
 * the patterns. SWR's `mutate(filterFn)` skips infinite keys at the source
 * (see `internalMutate` in swr internals — `/^\$(inf|sub)\$/` is tested
 * before the user filter runs), so we have to iterate ourselves.
 *
 * @internal
 */
function findMatchingInfiniteKeys(cache: Cache, patterns: string[]): string[] {
  const exact = patterns.filter((p) => !p.endsWith('/*'))
  const prefixes = patterns.flatMap((p) => (p.endsWith('/*') ? [p.slice(0, -1)] : []))
  const matched: string[] = []

  for (const key of cache.keys()) {
    if (typeof key !== 'string' || !key.startsWith(INFINITE_PREFIX)) continue
    const path = extractInfinitePath(key)

    if (path === undefined) continue

    if (exact.includes(path) || prefixes.some((prefix) => path.startsWith(prefix))) {
      matched.push(key)
    }
  }

  return matched
}

/**
 * Invalidate cache entries whose path matches any pattern, covering both
 * normal SWR keys and `useSWRInfinite` keys. SWR's filter API skips the
 * latter, so we fan out: filter-based pass for array keys, explicit per-key
 * mutate for infinite keys (equivalent to
 * `mutate(unstable_serialize(getKey))`, SWR's documented pattern).
 *
 * @internal
 */
async function invalidatePathPatterns(cache: Cache, globalMutate: ScopedMutator, patterns: string[]): Promise<void> {
  await globalMutate(createMultiKeyMatcher(patterns))
  const infiniteKeys = findMatchingInfiniteKeys(cache, patterns)

  if (infiniteKeys.length > 0) {
    await Promise.all(infiniteKeys.map((k) => globalMutate(k)))
  }
}

/**
 * Internal utilities exposed for unit testing only.
 *
 * @internal
 */
export const __testing = {
  get createKeyMatcher() {
    return createKeyMatcher
  },
  get createMultiKeyMatcher() {
    return createMultiKeyMatcher
  },
  get resolveTemplate() {
    return resolveTemplate
  },
  get buildSWRKey() {
    return buildSWRKey
  },
  get extractInfinitePath() {
    return extractInfinitePath
  },
  get findMatchingInfiniteKeys() {
    return findMatchingInfiniteKeys
  },
  get invalidatePathPatterns() {
    return invalidatePathPatterns
  }
}
