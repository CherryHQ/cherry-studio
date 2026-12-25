import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'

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

export interface PluginQueryOptions<T> {
  readonly key: string
  readonly fetcher: (context: PluginQueryFetcherContext) => Promise<T>
  readonly events?: readonly PluginEventToken<any>[]
  readonly poll?: PluginQueryPollInterval<T>
  readonly refreshOn?: readonly PluginQueryRefreshTrigger[]
  readonly staleTimeMs?: number
  readonly jitterRatio?: number
  readonly maxBackoffMs?: number
}

export interface PluginQueryResult<T> extends PluginQuerySnapshot<T> {
  readonly refresh: (options?: { readonly force?: boolean }) => Promise<T | undefined>
}

interface InternalQueryState<T> {
  snapshot: PluginQuerySnapshot<T>
  readonly listeners: Set<() => void>
  consumers: number
  fetcher: (context: PluginQueryFetcherContext) => Promise<T>
  options: PluginQueryOptions<T>
  inFlight: Promise<T | undefined> | null
  abortController: AbortController | null
  timer: ReturnType<typeof setTimeout> | null
  consecutiveFailures: number
  seq: number
  globalListenersAttached: boolean
  detachGlobalListeners: (() => void) | null
}

const queryStates = new Map<string, InternalQueryState<any>>()
const DEFAULT_STALE_TIME_MS = 30_000
const DEFAULT_JITTER_RATIO = 0.15
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000

function stateKey(pluginId: string, key: string): string {
  return `${pluginId}\0${key}`
}

function notify<T>(state: InternalQueryState<T>): void {
  for (const listener of [...state.listeners]) {
    try {
      listener()
    } catch {
      // Subscriber errors must not break the query coordinator.
    }
  }
}

function updateSnapshot<T>(state: InternalQueryState<T>, next: Partial<PluginQuerySnapshot<T>>): void {
  state.snapshot = { ...state.snapshot, ...next }
  notify(state)
}

function clearTimer<T>(state: InternalQueryState<T>): void {
  if (state.timer !== null) {
    clearTimeout(state.timer)
    state.timer = null
  }
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

function schedulePoll<T>(state: InternalQueryState<T>): void {
  clearTimer(state)
  if (state.consumers === 0 || isDocumentHidden()) return
  const poll = state.options.poll
  if (poll === undefined) return
  const interval =
    typeof poll === 'function'
      ? poll({
          data: state.snapshot.data,
          error: state.snapshot.error,
          consecutiveFailures: state.consecutiveFailures
        })
      : poll
  if (interval === false || interval === null || interval === undefined || interval <= 0) return

  let delay = interval
  if (state.consecutiveFailures > 0) {
    const maxBackoff = state.options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
    delay = Math.min(interval * 2 ** Math.min(state.consecutiveFailures, 4), maxBackoff)
  }
  const jitterRatio = state.options.jitterRatio ?? DEFAULT_JITTER_RATIO
  if (jitterRatio > 0) {
    const jitter = delay * jitterRatio
    delay = Math.max(0, Math.round(delay - jitter + Math.random() * jitter * 2))
  }
  state.timer = setTimeout(() => {
    state.timer = null
    void refreshQueryState(state, false)
  }, delay)
}

function refreshQueryState<T>(state: InternalQueryState<T>, force: boolean): Promise<T | undefined> {
  if (state.inFlight && !force) return state.inFlight
  if (state.inFlight && force) {
    state.abortController?.abort()
    state.inFlight = null
  }
  clearTimer(state)
  const controller = new AbortController()
  state.abortController = controller
  const seq = ++state.seq
  updateSnapshot(state, {
    isFetching: true,
    isLoading: !state.snapshot.data && !state.snapshot.error
  })

  const promise = (async (): Promise<T | undefined> => {
    try {
      const data = await state.fetcher({ signal: controller.signal, force })
      if (seq !== state.seq) return state.snapshot.data
      state.consecutiveFailures = 0
      updateSnapshot(state, {
        data,
        error: undefined,
        isLoading: false,
        isFetching: false,
        updatedAt: Date.now()
      })
      return data
    } catch (error) {
      if (seq !== state.seq) return state.snapshot.data
      state.consecutiveFailures += 1
      updateSnapshot(state, {
        error,
        isLoading: false,
        isFetching: false
      })
      return state.snapshot.data
    } finally {
      if (seq === state.seq) {
        state.inFlight = null
        state.abortController = null
        schedulePoll(state)
      }
    }
  })()
  state.inFlight = promise
  return promise
}

function maybeRefresh<T>(state: InternalQueryState<T>): void {
  const staleTime = state.options.staleTimeMs ?? DEFAULT_STALE_TIME_MS
  if (
    state.snapshot.data !== undefined &&
    state.snapshot.updatedAt !== undefined &&
    Date.now() - state.snapshot.updatedAt < staleTime
  ) {
    return
  }
  void refreshQueryState(state, false)
}

function attachGlobalListeners<T>(state: InternalQueryState<T>): void {
  if (state.globalListenersAttached || typeof window === 'undefined') return
  state.globalListenersAttached = true
  const onFocus = () => {
    if (state.options.refreshOn?.includes('focus')) maybeRefresh(state)
  }
  const onOnline = () => {
    if (state.options.refreshOn?.includes('online')) maybeRefresh(state)
  }
  const onVisibilityChange = () => {
    if (isDocumentHidden()) {
      clearTimer(state)
      return
    }
    if (state.options.refreshOn?.includes('visible')) maybeRefresh(state)
    schedulePoll(state)
  }
  window.addEventListener('focus', onFocus)
  window.addEventListener('online', onOnline)
  document.addEventListener('visibilitychange', onVisibilityChange)
  state.detachGlobalListeners = () => {
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('online', onOnline)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    state.globalListenersAttached = false
    state.detachGlobalListeners = null
  }
}

function subscribeState<T>(state: InternalQueryState<T>, listener: () => void): () => void {
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

function ensureQueryState<T>(pluginId: string, options: PluginQueryOptions<T>): InternalQueryState<T> {
  if (!options.key) {
    throw new Error('usePluginQuery requires a non-empty key')
  }
  const key = stateKey(pluginId, options.key)
  const existing = queryStates.get(key) as InternalQueryState<T> | undefined
  if (existing) {
    existing.fetcher = options.fetcher
    existing.options = options
    return existing
  }
  const state: InternalQueryState<T> = {
    snapshot: { data: undefined, error: undefined, isLoading: false, isFetching: false },
    listeners: new Set(),
    consumers: 0,
    fetcher: options.fetcher,
    options,
    inFlight: null,
    abortController: null,
    timer: null,
    consecutiveFailures: 0,
    seq: 0,
    globalListenersAttached: false,
    detachGlobalListeners: null
  }
  queryStates.set(key, state)
  return state
}

export function usePluginQuery<T>(options: PluginQueryOptions<T>): PluginQueryResult<T> {
  const scope = useRequiredPluginScope()
  const state = ensureQueryState(scope.pluginId, options)
  const optionsRef = useRef(options)
  optionsRef.current = options

  const subscribe = useCallback((listener: () => void) => subscribeState(state, listener), [state])
  const getSnapshot = useCallback(() => state.snapshot, [state])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const eventsKey = (options.events ?? []).map((token) => `${token.pluginId}:${token.event}`).join('\u0001')

  useEffect(() => {
    state.consumers += 1
    attachGlobalListeners(state)
    maybeRefresh(state)
    return () => {
      state.consumers -= 1
      if (state.consumers > 0) return
      clearTimer(state)
      state.abortController?.abort()
      state.abortController = null
      state.inFlight = null
      state.seq += 1
      state.detachGlobalListeners?.()
      if (state.snapshot.isFetching || state.snapshot.isLoading) {
        updateSnapshot(state, { isFetching: false, isLoading: false })
      }
    }
  }, [state])

  useEffect(() => {
    const events = optionsRef.current.events ?? []
    if (events.length === 0) return
    const unsubscribers = events.map((event) =>
      scope.subscribeEvent(event, () => {
        void refreshQueryState(state, false)
      })
    )
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [scope, state, eventsKey])

  const refresh = useCallback(
    (refreshOptions?: { readonly force?: boolean }) => refreshQueryState(state, refreshOptions?.force !== false),
    [state]
  )

  return { ...snapshot, refresh }
}
