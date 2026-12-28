import type { PluginEventToken } from '../shared'
import { useRequiredPluginScope } from './scope'

export type PluginQueryRefreshTrigger = 'focus' | 'visible' | 'online'

export interface PluginQueryFetcherContext {
  readonly signal: AbortSignal
  readonly force: boolean
}

export interface PluginQuerySnapshot<T> {
  readonly data: T | undefined
  readonly error: unknown
  readonly isLoading: boolean
  readonly isFetching: boolean
  readonly updatedAt?: number
}

export interface PluginQueryPollContext<T> {
  readonly data: T | undefined
  readonly error: unknown
  readonly consecutiveFailures: number
}

export type PluginQueryPollInterval<T> =
  | number
  | ((context: PluginQueryPollContext<T>) => number | false | null | undefined)

export interface PluginQueryEventRule<TPayload = any> {
  readonly token: PluginEventToken<TPayload>
  readonly force?: boolean
  readonly match?: (payload: TPayload) => boolean
}

export type PluginQueryEventSubscription = PluginEventToken<any> | PluginQueryEventRule<any>

export interface PluginQueryOptions<T> {
  readonly key: string
  readonly enabled?: boolean
  readonly fetcher: (context: PluginQueryFetcherContext) => Promise<T>
  readonly events?: readonly PluginQueryEventSubscription[]
  readonly poll?: PluginQueryPollInterval<T>
  readonly refreshOn?: readonly PluginQueryRefreshTrigger[]
  readonly staleTimeMs?: number
  readonly jitterRatio?: number
  readonly maxBackoffMs?: number
}

export interface PluginQueryResult<T> extends PluginQuerySnapshot<T> {
  readonly refresh: (options?: { readonly force?: boolean }) => Promise<T | undefined>
}

/**
 * Host-managed query hook backed by the host renderer's SWR runtime and per-plugin
 * bounded cache provider, automatically fenced by `(generation, cacheEpoch)` barriers.
 */
export function usePluginQuery<T>(options: PluginQueryOptions<T>): PluginQueryResult<T> {
  return useRequiredPluginScope().useQuery(options)
}
