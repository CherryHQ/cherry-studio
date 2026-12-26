import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { KeyedMutator } from 'swr'
import { unstable_serialize as serializeInfiniteKey, type SWRInfiniteConfiguration } from 'swr/infinite'
import { type Mock, vi } from 'vitest'

import type {
  ApiPath,
  BodyForPath,
  ParamsForPath,
  QueryParamsForPath,
  ResponseForPath,
  TemplateApiPaths
} from '@shared/data/api/paths'
import type {
  ConcreteApiPaths,
  CursorPaginationResponse,
  DataApiDataChangeEffect,
  GetMethodApiPaths,
  PaginationResponse
} from '@shared/data/api/types'

import { resolveTemplate } from '../../../src/renderer/data/utils/dataApiPath'
import { mockDataApiService } from './DataApiService'

/**
 * Mock useDataApi hooks for testing
 * Provides comprehensive mocks for all data API hooks with realistic SWR-like behavior
 * Matches the actual interface from src/renderer/data/hooks/useDataApi.ts
 */

/** Mirror of ParamsOption from useDataApi so callers can pass `params` on template paths */
type ParamsOption<TPath extends string, TMethod extends string> = TPath extends TemplateApiPaths
  ? [ParamsForPath<TPath, TMethod>] extends [never]
    ? { params?: never }
    : { params: ParamsForPath<TPath, TMethod> }
  : { params?: never }

type TriggerArgs<TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'> = ParamsOption<
  TPath,
  TMethod
> & {
  body?: BodyForPath<TPath, TMethod>
  query?: QueryParamsForPath<TPath, TMethod>
}

type RefreshOption<TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'> =
  | ConcreteApiPaths[]
  | ((ctx: {
      args: TriggerArgs<TPath, TMethod> | undefined
      result: ResponseForPath<TPath, TMethod>
    }) => ConcreteApiPaths[])

/**
 * Create mock data based on API path
 */
function createMockDataForPath(path: string): any {
  if (
    path === '/skills' ||
    path === '/models' ||
    path === '/api-gateway/paired-devices' ||
    path === '/agent-channels' ||
    path === '/mcp-tasks' ||
    path === '/mcp-event-subscriptions'
  ) {
    return []
  }
  if (path === '/mcp-tasks/:id' || path.startsWith('/mcp-tasks/')) {
    return null
  }
  if (path === '/providers/:providerId/api-keys') {
    return { keys: [] }
  }

  if (path === '/files/entries/stats') {
    return {
      activeTotal: 0,
      trashTotal: 0,
      extCounts: []
    }
  }

  if (path.includes('/topics')) {
    if (path.endsWith('/topics')) {
      return {
        topics: [
          { id: 'topic1', name: 'Mock Topic 1', createdAt: '2024-01-01T00:00:00Z' },
          { id: 'topic2', name: 'Mock Topic 2', createdAt: '2024-01-02T00:00:00Z' }
        ],
        total: 2
      }
    }
    return {
      id: 'topic1',
      name: 'Mock Topic',
      messages: [],
      createdAt: '2024-01-01T00:00:00Z'
    }
  }

  if (path.includes('/messages')) {
    return {
      messages: [
        { id: 'msg1', content: 'Mock message 1', role: 'user' },
        { id: 'msg2', content: 'Mock message 2', role: 'assistant' }
      ],
      total: 2
    }
  }

  if (path.includes('/paintings')) {
    return {
      items: [],
      total: 0,
      nextCursor: undefined
    }
  }

  return { id: 'mock_id', data: 'mock_data' }
}

/**
 * Mock useQuery hook
 * Matches actual signature: useQuery(path, options?) => { data, isLoading, isRefreshing, error, refetch, mutate }
 */
export const mockUseQuery = vi.fn(
  <TPath extends ApiPath>(
    path: TPath,
    options?: ParamsOption<TPath, 'GET'> & {
      query?: QueryParamsForPath<TPath, 'GET'>
      enabled?: boolean
      swrOptions?: any
    }
  ): {
    data?: ResponseForPath<TPath, 'GET'>
    isLoading: boolean
    isRefreshing: boolean
    error?: Error
    refetch: () => Promise<unknown>
    mutate: KeyedMutator<ResponseForPath<TPath, 'GET'>>
  } => {
    // Check if query is disabled
    if (options?.enabled === false) {
      return {
        data: undefined,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(undefined) as unknown as KeyedMutator<ResponseForPath<TPath, 'GET'>>
      }
    }

    const mockData = createMockDataForPath(path as string)

    return {
      data: mockData as ResponseForPath<TPath, 'GET'>,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(mockData),
      mutate: vi.fn().mockResolvedValue(mockData) as unknown as KeyedMutator<ResponseForPath<TPath, 'GET'>>
    }
  }
)

/**
 * Mock useMutation hook
 * Matches actual signature: useMutation(method, path, options?) => { trigger, isLoading, error }
 */
export const mockUseMutation = vi.fn(
  <TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'>(
    method: TMethod,
    _path: TPath,
    _options?: {
      onSuccess?: (data: ResponseForPath<TPath, TMethod>) => void
      onError?: (error: Error) => void
      refresh?: RefreshOption<TPath, TMethod>
      optimisticData?: ResponseForPath<TPath, TMethod>
      swrOptions?: any
    }
  ): {
    trigger: (data?: TriggerArgs<TPath, TMethod>) => Promise<ResponseForPath<TPath, TMethod>>
    isLoading: boolean
    error: Error | undefined
  } => {
    const mockTrigger = vi.fn(async (_data?: TriggerArgs<TPath, TMethod>) => {
      // Simulate different responses based on method
      switch (method) {
        case 'POST':
          return { id: 'new_item', created: true } as ResponseForPath<TPath, TMethod>
        case 'PUT':
        case 'PATCH':
          return { id: 'updated_item', updated: true } as ResponseForPath<TPath, TMethod>
        case 'DELETE':
          return { deleted: true } as ResponseForPath<TPath, TMethod>
        default:
          return { success: true } as ResponseForPath<TPath, TMethod>
      }
    })

    return {
      trigger: mockTrigger,
      isLoading: false,
      error: undefined
    }
  }
)

/**
 * Mock usePaginatedQuery hook
 * Matches actual signature: usePaginatedQuery(path, options?) => { items, total, page, isLoading, isRefreshing, error, hasNext, hasPrev, prevPage, nextPage, refresh, reset }
 */
export const mockUsePaginatedQuery = vi.fn(
  <TPath extends ApiPath>(
    path: TPath,
    _options?: ParamsOption<TPath, 'GET'> & {
      query?: Omit<QueryParamsForPath<TPath, 'GET'>, 'page' | 'limit'>
      limit?: number
      swrOptions?: any
    }
  ): ResponseForPath<TPath, 'GET'> extends PaginationResponse<infer T>
    ? {
        items: T[]
        total: number
        page: number
        isLoading: boolean
        isRefreshing: boolean
        error?: Error
        hasNext: boolean
        hasPrev: boolean
        prevPage: () => void
        nextPage: () => void
        goToPage: (page: number) => void
        refresh: () => Promise<unknown>
        reset: () => void
      }
    : never => {
    const mockItems = path
      ? [
          { id: 'item1', name: 'Mock Item 1' },
          { id: 'item2', name: 'Mock Item 2' },
          { id: 'item3', name: 'Mock Item 3' }
        ]
      : []

    return {
      items: mockItems,
      total: mockItems.length,
      page: 1,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      hasPrev: false,
      prevPage: vi.fn(),
      nextPage: vi.fn(),
      goToPage: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      reset: vi.fn()
    } as unknown as ResponseForPath<TPath, 'GET'> extends PaginationResponse<infer T>
      ? {
          items: T[]
          total: number
          page: number
          isLoading: boolean
          isRefreshing: boolean
          error?: Error
          hasNext: boolean
          hasPrev: boolean
          prevPage: () => void
          nextPage: () => void
          goToPage: (page: number) => void
          refresh: () => Promise<unknown>
          reset: () => void
        }
      : never
  }
)

type MockInfiniteQueryOptions<TPath extends ApiPath> = ParamsOption<TPath, 'GET'> & {
  query?: Omit<QueryParamsForPath<TPath, 'GET'>, 'cursor' | 'limit'>
  limit?: number
  enabled?: boolean
  swrOptions?: Omit<SWRInfiniteConfiguration, 'parallel'>
}

type MockInfinitePages<T> = CursorPaginationResponse<T>[]
type MockInfinitePagesForPath<TPath extends ApiPath> =
  ResponseForPath<TPath, 'GET'> extends CursorPaginationResponse<unknown> ? ResponseForPath<TPath, 'GET'>[] : never

const emptyInfinitePages: MockInfinitePages<never> = []
const mockInfiniteQueryStore = new Map<string, MockInfinitePages<unknown>>()
const mockInfiniteQuerySubscribers = new Map<string, Set<() => void>>()

function buildMockInfiniteQueryKey<TPath extends ApiPath>(path: TPath, options?: MockInfiniteQueryOptions<TPath>) {
  const params = 'params' in (options ?? {}) ? options?.params : undefined
  const resolvedPath = resolveTemplate(path as string, params as Record<string, string | number> | undefined)
  const firstPageQuery = { ...options?.query, limit: options?.limit ?? 10 }
  return serializeInfiniteKey(() => [resolvedPath, firstPageQuery])
}

function notifyMockInfiniteQuerySubscribers(key: string) {
  mockInfiniteQuerySubscribers.get(key)?.forEach((subscriber) => subscriber())
}

function setMockInfiniteQueryPages<T>(key: string, pages: MockInfinitePages<T>) {
  const previous = mockInfiniteQueryStore.get(key)
  mockInfiniteQueryStore.set(key, pages as MockInfinitePages<unknown>)
  if (previous !== pages) notifyMockInfiniteQuerySubscribers(key)
}

async function applyMockInfiniteQueryMutation(key: string, value: unknown) {
  const current = mockInfiniteQueryStore.get(key)
  const next =
    typeof value === 'function'
      ? await (
          value as (
            pages: MockInfinitePages<unknown> | undefined
          ) => MockInfinitePages<unknown> | undefined | Promise<MockInfinitePages<unknown> | undefined>
        )(current)
      : await value

  if (next === undefined) {
    if (mockInfiniteQueryStore.delete(key)) notifyMockInfiniteQuerySubscribers(key)
    return undefined
  }

  setMockInfiniteQueryPages(key, next as MockInfinitePages<unknown>)
  return next as MockInfinitePages<unknown>
}

function statefulMockUseInfiniteQuery<TPath extends ApiPath>(path: TPath, options?: MockInfiniteQueryOptions<TPath>) {
  const key = buildMockInfiniteQueryKey(path, options)
  const subscribe = useCallback(
    (subscriber: () => void) => {
      let subscribers = mockInfiniteQuerySubscribers.get(key)
      if (!subscribers) {
        subscribers = new Set()
        mockInfiniteQuerySubscribers.set(key, subscribers)
      }
      subscribers.add(subscriber)
      return () => {
        subscribers.delete(subscriber)
        if (subscribers.size === 0) mockInfiniteQuerySubscribers.delete(key)
      }
    },
    [key]
  )
  const getSnapshot = useCallback(
    () => mockInfiniteQueryStore.get(key) ?? (emptyInfinitePages as MockInfinitePages<unknown>),
    [key]
  )
  const pages = useSyncExternalStore(subscribe, getSnapshot, getSnapshot) as MockInfinitePagesForPath<TPath>
  const mutate = useMemo(
    () =>
      vi.fn(async (value?: unknown, _options?: unknown) => {
        const current = mockInfiniteQueryStore.get(key)
        if (value === undefined) return current
        return applyMockInfiniteQueryMutation(key, value)
      }),
    [key]
  )

  return {
    pages: options?.enabled === false ? ([] as unknown as MockInfinitePagesForPath<TPath>) : pages,
    isLoading: false,
    isRefreshing: false,
    error: undefined as Error | undefined,
    hasNext: false,
    loadNext: vi.fn(),
    refresh: vi.fn().mockResolvedValue(pages),
    reset: vi.fn(),
    mutate
  }
}

function defaultMockUseInfiniteQuery<TPath extends ApiPath>(_path: TPath, _options?: MockInfiniteQueryOptions<TPath>) {
  return {
    pages: [] as unknown as MockInfinitePagesForPath<TPath>,
    isLoading: false,
    isRefreshing: false,
    error: undefined as Error | undefined,
    hasNext: false,
    loadNext: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    reset: vi.fn(),
    mutate: vi.fn().mockResolvedValue(undefined)
  }
}

/**
 * Mock useInfiniteQuery hook (cursor pagination).
 * Default returns an empty page list. Use `seedInfiniteQuery` when a test
 * needs shared cache mutation and rerender behavior.
 */
export const mockUseInfiniteQuery = vi.fn(defaultMockUseInfiniteQuery) as Mock & typeof defaultMockUseInfiniteQuery

function defaultMockUseWriteInfiniteCache<TPath extends ApiPath>(
  path: TPath,
  options?: Omit<MockInfiniteQueryOptions<TPath>, 'enabled' | 'swrOptions'>
) {
  const key = buildMockInfiniteQueryKey(path, options as MockInfiniteQueryOptions<TPath>)
  return useMemo(() => vi.fn((value: unknown) => applyMockInfiniteQueryMutation(key, value)), [key])
}

export const mockUseWriteInfiniteCache = vi.fn(defaultMockUseWriteInfiniteCache) as Mock &
  typeof defaultMockUseWriteInfiniteCache

function defaultMockUseWriteInfinitePage<TPath extends ApiPath>(
  path: TPath,
  options?: Omit<MockInfiniteQueryOptions<TPath>, 'enabled' | 'swrOptions'>
) {
  type Page = Extract<ResponseForPath<TPath, 'GET'>, CursorPaginationResponse<unknown>>
  const key = buildMockInfiniteQueryKey(path, options as MockInfiniteQueryOptions<TPath>)
  return useCallback(
    async (index: number, update: (page: Page) => Page['items']) => {
      const pages = mockInfiniteQueryStore.get(key) as Page[] | undefined
      const page = pages?.[index]
      if (!pages || !page) return
      const items = update(page)
      if (items === page.items) return
      const nextPages = pages.slice()
      nextPages[index] = { ...page, items }
      setMockInfiniteQueryPages(key, nextPages)
    },
    [key]
  )
}

export const mockUseWriteInfinitePage = vi.fn(defaultMockUseWriteInfinitePage) as Mock &
  typeof defaultMockUseWriteInfinitePage

/**
 * Mock useInfiniteFlatItems helper.
 * Mirrors production: flattens `pages[].items` honoring optional reverse flags.
 */
function defaultMockUseInfiniteFlatItems<T>(
  pages: Array<{ items: T[] }> | undefined,
  options?: { reversePages?: boolean; reverseItems?: boolean }
): T[] {
  if (!pages || pages.length === 0) return []
  const ordered = options?.reversePages ? [...pages].reverse() : pages
  return ordered.flatMap((p) => (options?.reverseItems ? [...p.items].reverse() : p.items))
}

export const mockUseInfiniteFlatItems = vi.fn(
  <T>(pages: Array<{ items: T[] }> | undefined, options?: { reversePages?: boolean; reverseItems?: boolean }): T[] => {
    return defaultMockUseInfiniteFlatItems(pages, options)
  }
)

// ---------------------------------------------------------------------------
// useDataChange mock state
//
// Thin binding over the DataApiService mock's fan-out — the same layering as
// production, where the hook delegates to dataApiService.onDataChanged (no
// second fan-out implementation to drift). The mock has no React lifecycle:
// the first registration of a listener identity wins (identical identities
// dedupe, mirroring "re-renders do not resubscribe"; inline closures
// accumulate — reset via resetMocks).
// ---------------------------------------------------------------------------

/** Listener identity → unsubscribe from the DataApiService mock's fan-out. */
const hookRegistrations = new Map<(effects: DataApiDataChangeEffect[]) => void, () => void>()

/**
 * Mock useDataChange hook
 * Matches actual signature: useDataChange(endpoints, listener) => void
 */
export const mockUseDataChange = vi.fn(
  (
    endpoints: GetMethodApiPaths | GetMethodApiPaths[],
    listener: (effects: DataApiDataChangeEffect[]) => void
  ): void => {
    if (hookRegistrations.has(listener)) return
    hookRegistrations.set(listener, mockDataApiService.onDataChanged(endpoints, listener))
  }
)

/**
 * Mock invalidateDataApiCache helper
 * Matches actual signature: invalidateDataApiCache(keys?) => Promise<void>
 */
export const mockInvalidateDataApiCache = vi.fn(async (_keys?: string | string[] | boolean): Promise<void> => {})

/**
 * Mock useInvalidateCache hook
 * Matches actual signature: useInvalidateCache() => (keys?) => Promise<any>
 */
export const mockUseInvalidateCache = vi.fn((): ((keys?: string | string[] | boolean) => Promise<any>) => {
  const invalidate = vi.fn(async (_keys?: string | string[] | boolean) => {
    return Promise.resolve()
  })
  return invalidate
})

/**
 * Mock prefetch function
 * Matches actual signature: prefetch(path, options?) => Promise<ResponseForPath<TPath, 'GET'>>
 */
export const mockPrefetch = vi.fn(
  async <TPath extends ConcreteApiPaths>(
    path: TPath,
    _options?: {
      query?: QueryParamsForPath<TPath, 'GET'>
    }
  ): Promise<ResponseForPath<TPath, 'GET'>> => {
    return createMockDataForPath(path) as ResponseForPath<TPath, 'GET'>
  }
)

// ---------------------------------------------------------------------------
// useReadCache / useWriteCache mock state
//
// Both hooks talk to SWR's cache in production. In tests we replace the cache
// with an in-memory Map keyed by a stable JSON serialization. The serializer
// mirrors SWR's rule that empty `query` objects collapse to `[path]` so tests
// can use either `seedCache('/x', v)` or `seedCache('/x', v, {})` and still
// hit the same key as production code would.
// ---------------------------------------------------------------------------

const mockCacheStore = new Map<string, unknown>()

function buildMockCacheKey(path: string, query?: Record<string, unknown>): string {
  const hasQuery = query !== undefined && Object.keys(query).length > 0
  return hasQuery ? JSON.stringify([path, query]) : JSON.stringify([path])
}

/**
 * Mock useReadCache hook
 * Matches actual signature: useReadCache() => (path, query?) => TResponse | undefined
 *
 * Returns a reader that reads from the shared mock cache store. Use
 * `MockUseDataApiUtils.seedCache()` to pre-populate values for tests.
 */
export const mockUseReadCache = vi.fn(() => {
  return vi.fn(
    <TResponse = unknown>(
      path: ConcreteApiPaths | TemplateApiPaths,
      query?: Record<string, unknown>,
      infinite?: { limit: number }
    ): TResponse | undefined => {
      if (infinite) {
        const key = buildMockInfiniteQueryKey(path, { query, limit: infinite.limit } as never)
        return mockInfiniteQueryStore.get(key) as TResponse | undefined
      }
      return mockCacheStore.get(buildMockCacheKey(path as string, query)) as TResponse | undefined
    }
  )
})

/**
 * Mock useWriteCache hook
 * Matches actual signature: useWriteCache() => async (path, value, query?) => void
 *
 * Returns a writer that stores values in the shared mock cache store. The
 * writer's call history is preserved on the returned `vi.fn()`, so tests can
 * assert on it directly via `(writer as Mock).mock.calls`.
 */
export const mockUseWriteCache = vi.fn(() => {
  return vi.fn(
    async <TResponse = unknown>(
      path: ConcreteApiPaths | TemplateApiPaths,
      value: TResponse,
      query?: Record<string, unknown>
    ): Promise<void> => {
      mockCacheStore.set(buildMockCacheKey(path as string, query), value)
    }
  )
})

/**
 * Export all mocks as a unified module
 */
export const MockUseDataApi = {
  useQuery: mockUseQuery,
  useMutation: mockUseMutation,
  useInfiniteQuery: mockUseInfiniteQuery,
  useInfiniteFlatItems: mockUseInfiniteFlatItems,
  usePaginatedQuery: mockUsePaginatedQuery,
  useDataChange: mockUseDataChange,
  invalidateDataApiCache: mockInvalidateDataApiCache,
  useInvalidateCache: mockUseInvalidateCache,
  useReadCache: mockUseReadCache,
  useWriteCache: mockUseWriteCache,
  useWriteInfiniteCache: mockUseWriteInfiniteCache,
  useWriteInfinitePage: mockUseWriteInfinitePage,
  prefetch: mockPrefetch
}

/**
 * Utility functions for testing
 */
export const MockUseDataApiUtils = {
  /**
   * Reset all hook mock call counts and implementations
   */
  resetMocks: () => {
    mockUseQuery.mockClear()
    mockUseMutation.mockClear()
    mockUseInfiniteQuery.mockClear()
    mockUseInfiniteQuery.mockImplementation(defaultMockUseInfiniteQuery)
    mockUseInfiniteFlatItems.mockClear()
    mockUseInfiniteFlatItems.mockImplementation(defaultMockUseInfiniteFlatItems)
    mockUsePaginatedQuery.mockClear()
    mockUseDataChange.mockClear()
    mockInvalidateDataApiCache.mockClear()
    mockUseInvalidateCache.mockClear()
    mockUseReadCache.mockClear()
    mockUseWriteCache.mockClear()
    mockUseWriteInfiniteCache.mockClear()
    mockUseWriteInfinitePage.mockClear()
    mockPrefetch.mockClear()
    mockCacheStore.clear()
    mockInfiniteQueryStore.clear()
    mockInfiniteQuerySubscribers.clear()
    for (const unsubscribe of hookRegistrations.values()) {
      unsubscribe()
    }
    hookRegistrations.clear()
  },

  /**
   * Seed a route-scoped infinite-query cache and enable SWR-like functional
   * mutation with React subscriber updates.
   */
  seedInfiniteQuery: <TPath extends ApiPath>(
    path: TPath,
    pages: MockInfinitePagesForPath<TPath>,
    options?: MockInfiniteQueryOptions<TPath>
  ) => {
    mockUseInfiniteQuery.mockImplementation(statefulMockUseInfiniteQuery)
    mockUseInfiniteFlatItems.mockImplementation(defaultMockUseInfiniteFlatItems)
    setMockInfiniteQueryPages(buildMockInfiniteQueryKey(path, options), pages)
  },

  /** Replace an infinite-query cache entry and notify its mounted consumers. */
  setInfiniteQueryPages: <TPath extends ApiPath>(
    path: TPath,
    pages: MockInfinitePagesForPath<TPath>,
    options?: MockInfiniteQueryOptions<TPath>
  ) => {
    setMockInfiniteQueryPages(buildMockInfiniteQueryKey(path, options), pages)
  },

  /** Read a route-scoped infinite-query cache entry. */
  getInfiniteQueryPages: <TPath extends ApiPath>(
    path: TPath,
    options?: MockInfiniteQueryOptions<TPath>
  ): MockInfinitePagesForPath<TPath> | undefined => {
    return mockInfiniteQueryStore.get(buildMockInfiniteQueryKey(path, options)) as
      | MockInfinitePagesForPath<TPath>
      | undefined
  },

  /**
   * Deliver a data change notification through the DataApiService mock's
   * fan-out (production batch semantics: one merged callback per listener per
   * notification; listener errors isolated). Reaches listeners registered via
   * this module's `useDataChange` mock and via the service mock alike — one
   * fan-out, as in production.
   */
  emitDataChange: (effects: DataApiDataChangeEffect[]) => {
    mockDataApiService._emitDataChange(effects)
  },

  /**
   * Pre-populate the mock cache store for useReadCache/useWriteCache tests.
   *
   * Key shape mirrors production: omit `query` (or pass `{}`) for `[path]`;
   * provide a non-empty query to key as `[path, query]`.
   */
  seedCache: <TPath extends ApiPath>(
    path: TPath,
    value: ResponseForPath<TPath, 'GET'>,
    query?: Record<string, unknown>
  ) => {
    mockCacheStore.set(buildMockCacheKey(path as string, query), value)
  },

  /**
   * Read the current value stored at a cache key (e.g. to assert that
   * `useWriteCache` wrote the expected payload).
   */
  getCachedValue: <TResponse = unknown>(path: ApiPath, query?: Record<string, unknown>): TResponse | undefined => {
    return mockCacheStore.get(buildMockCacheKey(path as string, query)) as TResponse | undefined
  },

  /**
   * Drop all seeded cache entries without clearing the hook mocks themselves.
   */
  clearCache: () => {
    mockCacheStore.clear()
  },

  /**
   * Set up useQuery to return specific data
   */
  mockQueryData: <TPath extends ApiPath>(path: TPath, data: ResponseForPath<TPath, 'GET'>) => {
    mockUseQuery.mockImplementation((queryPath, _options) => {
      if (queryPath === path) {
        return {
          data,
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(data)
        }
      }
      // Default behavior for other paths
      const defaultData = createMockDataForPath(queryPath as string)
      return {
        data: defaultData,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(defaultData)
      }
    })
  },

  /**
   * Set up useQuery to return loading state
   */
  mockQueryLoading: (path: ApiPath) => {
    mockUseQuery.mockImplementation((queryPath, _options) => {
      if (queryPath === path) {
        return {
          data: undefined,
          isLoading: true,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      const defaultData = createMockDataForPath(queryPath as string)
      return {
        data: defaultData,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(defaultData)
      }
    })
  },

  /**
   * Set up useQuery to return an explicit result object for one path
   */
  mockQueryResult: <TPath extends ApiPath>(
    path: TPath,
    result: {
      data?: ResponseForPath<TPath, 'GET'>
      isLoading?: boolean
      isRefreshing?: boolean
      error?: Error
      refetch?: () => Promise<unknown>
      mutate?: KeyedMutator<ResponseForPath<TPath, 'GET'>>
    }
  ) => {
    mockUseQuery.mockImplementation((queryPath, _options) => {
      if (queryPath === path) {
        return {
          data: result.data,
          isLoading: result.isLoading ?? false,
          isRefreshing: result.isRefreshing ?? false,
          error: result.error,
          refetch: result.refetch ?? vi.fn().mockResolvedValue(result.data),
          mutate:
            result.mutate ??
            (vi.fn().mockResolvedValue(result.data) as unknown as KeyedMutator<ResponseForPath<TPath, 'GET'>>)
        }
      }
      const defaultData = createMockDataForPath(queryPath as string)
      return {
        data: defaultData,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(defaultData)
      }
    })
  },

  /**
   * Set up useQuery to return error state
   */
  mockQueryError: (path: ApiPath, error: Error) => {
    mockUseQuery.mockImplementation((queryPath, _options) => {
      if (queryPath === path) {
        return {
          data: undefined,
          isLoading: false,
          isRefreshing: false,
          error,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      const defaultData = createMockDataForPath(queryPath as string)
      return {
        data: defaultData,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(defaultData)
      }
    })
  },

  /**
   * Set up useMutation to simulate success with specific result
   */
  mockMutationSuccess: <TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'>(
    method: TMethod,
    path: TPath,
    result: ResponseForPath<TPath, TMethod>
  ) => {
    mockUseMutation.mockImplementation((mutationMethod, mutationPath, _options) => {
      if (mutationPath === path && mutationMethod === method) {
        return {
          trigger: vi.fn().mockResolvedValue(result),
          isLoading: false,
          error: undefined
        }
      }
      // Default behavior
      return {
        trigger: vi.fn().mockResolvedValue({ success: true }),
        isLoading: false,
        error: undefined
      }
    })
  },

  /**
   * Set up useMutation to simulate error
   */
  mockMutationError: <TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'>(
    method: TMethod,
    path: ApiPath,
    error: Error
  ) => {
    mockUseMutation.mockImplementation((mutationMethod, mutationPath, _options) => {
      if (mutationPath === path && mutationMethod === method) {
        return {
          trigger: vi.fn().mockRejectedValue(error),
          isLoading: false,
          error: undefined
        }
      }
      // Default behavior
      return {
        trigger: vi.fn().mockResolvedValue({ success: true }),
        isLoading: false,
        error: undefined
      }
    })
  },

  /**
   * Set up useMutation to be in loading state
   */
  mockMutationLoading: <TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'>(method: TMethod, path: ApiPath) => {
    mockUseMutation.mockImplementation((mutationMethod, mutationPath, _options) => {
      if (mutationPath === path && mutationMethod === method) {
        return {
          trigger: vi.fn().mockImplementation(() => new Promise(() => {})), // Never resolves
          isLoading: true,
          error: undefined
        }
      }
      // Default behavior
      return {
        trigger: vi.fn().mockResolvedValue({ success: true }),
        isLoading: false,
        error: undefined
      }
    })
  },

  /**
   * Set up useMutation to use a caller-provided trigger function.
   *
   * Unlike `mockMutationSuccess`/`mockMutationError` (which create an internal
   * trigger), this variant lets the test supply its own `vi.fn()` so it can
   * assert on call arguments and control resolve/reject behavior.
   *
   * @example
   * const mockTrigger = vi.fn().mockResolvedValue({ id: '1', name: 'New' })
   * MockUseDataApiUtils.mockMutationWithTrigger('POST', '/agents', mockTrigger)
   * // ...render hook, exercise mutation...
   * expect(mockTrigger).toHaveBeenCalledWith({ body: { name: 'New' } })
   */
  mockMutationWithTrigger: <TPath extends ApiPath, TMethod extends 'POST' | 'PUT' | 'DELETE' | 'PATCH'>(
    method: TMethod,
    path: TPath,
    trigger: ReturnType<typeof vi.fn<(...args: any[]) => any>>,
    options?: { isLoading?: boolean; error?: Error }
  ) => {
    mockUseMutation.mockImplementation((mutationMethod, mutationPath, _options) => {
      if (mutationPath === path && mutationMethod === method) {
        return {
          trigger,
          isLoading: options?.isLoading ?? false,
          error: options?.error
        }
      }
      return {
        trigger: vi.fn().mockResolvedValue({ success: true }),
        isLoading: false,
        error: undefined
      }
    })
  },

  /**
   * Set up usePaginatedQuery to return specific items
   */
  mockPaginatedData: <TPath extends ApiPath>(
    path: TPath,
    items: any[],
    options?: { total?: number; page?: number; hasNext?: boolean; hasPrev?: boolean }
  ) => {
    mockUsePaginatedQuery.mockImplementation((queryPath, _queryOptions) => {
      if (queryPath === path) {
        return {
          items,
          total: options?.total ?? items.length,
          page: options?.page ?? 1,
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          hasNext: options?.hasNext ?? false,
          hasPrev: options?.hasPrev ?? false,
          prevPage: vi.fn(),
          nextPage: vi.fn(),
          goToPage: vi.fn(),
          refresh: vi.fn(),
          reset: vi.fn()
        }
      }
      // Default behavior
      return {
        items: [],
        total: 0,
        page: 1,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        hasPrev: false,
        prevPage: vi.fn(),
        nextPage: vi.fn(),
        goToPage: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn()
      }
    })
  }
}
