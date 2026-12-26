import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'

import type { PluginEventToken } from '@cherrystudio/plugin-sdk'
import type { PluginQueryOptions, PluginQueryResult } from '@cherrystudio/plugin-sdk/ui'

import { subscribeGitHubCacheCleared, subscribeGitHubPrCacheReset } from '../githubDataCache'

interface MockQueryEntry {
  data: unknown
  error: unknown
  isLoading: boolean
  isFetching: boolean
  updatedAt?: number
  inFlight?: Promise<unknown>
  controller?: AbortController
  activeCount: number
  seq: number
}

const entries = new Map<string, MockQueryEntry>()
const listeners = new Set<() => void>()
const eventListeners = new Map<string, Set<(payload: unknown) => void>>()
const eventToQueryKeys = new Map<string, Set<string>>()
let storeGeneration = 0

function notify(): void {
  for (const listener of [...listeners]) listener()
}

function getOrCreateEntry(key: string): MockQueryEntry {
  let entry = entries.get(key)
  if (!entry) {
    entry = { data: undefined, error: undefined, isLoading: false, isFetching: false, activeCount: 0, seq: 0 }
    entries.set(key, entry)
  }
  return entry
}

export function clearMockPluginQueries(): void {
  storeGeneration += 1
  for (const entry of entries.values()) {
    entry.controller?.abort()
  }
  entries.clear()
  eventToQueryKeys.clear()
  notify()
}

export function emitMockPluginEvent(tokenOrName: PluginEventToken | string, payload: unknown): void {
  const key = typeof tokenOrName === 'string' ? tokenOrName : `${tokenOrName.pluginId}:${tokenOrName.event}`
  // Mirror host PluginQueryHostManager.handleEvent: evict inactive cached queries subscribed to this event.
  const trackedKeys = eventToQueryKeys.get(key)
  if (trackedKeys) {
    let evicted = false
    for (const queryKey of [...trackedKeys]) {
      const entry = entries.get(queryKey)
      if (!entry || entry.activeCount > 0) continue
      entries.delete(queryKey)
      trackedKeys.delete(queryKey)
      evicted = true
    }
    if (trackedKeys.size === 0) eventToQueryKeys.delete(key)
    if (evicted) notify()
  }
  for (const listener of [...(eventListeners.get(key) ?? [])]) {
    listener(payload)
  }
  if (typeof tokenOrName !== 'string') {
    for (const listener of [...(eventListeners.get(tokenOrName.event) ?? [])]) {
      listener(payload)
    }
  }
}

export function useMockPluginEvent(tokenOrName: PluginEventToken | string, handler: (payload: any) => void): void {
  const handlerRef = useRef(handler)
  handlerRef.current = handler
  const key = typeof tokenOrName === 'string' ? tokenOrName : `${tokenOrName.pluginId}:${tokenOrName.event}`
  useEffect(() => {
    let set = eventListeners.get(key)
    if (!set) {
      set = new Set()
      eventListeners.set(key, set)
    }
    const wrapped = (payload: unknown) => handlerRef.current(payload)
    set.add(wrapped)
    return () => {
      set?.delete(wrapped)
      if (set && set.size === 0) eventListeners.delete(key)
    }
  }, [key])
}

subscribeGitHubCacheCleared(clearMockPluginQueries)
subscribeGitHubPrCacheReset(clearMockPluginQueries)

let snapshotVersion = 0
const subscribeStore = (cb: () => void) => {
  const wrapped = () => {
    snapshotVersion += 1
    cb()
  }
  listeners.add(wrapped)
  return () => listeners.delete(wrapped)
}

export function useMockPluginQuery<T>(options: PluginQueryOptions<T>): PluginQueryResult<T> {
  const { key, enabled = true, staleTimeMs = 30_000 } = options
  const optionsRef = useRef(options)
  optionsRef.current = options

  const generation = useSyncExternalStore(
    subscribeStore,
    () => `${snapshotVersion}:${storeGeneration}`,
    () => `${snapshotVersion}:${storeGeneration}`
  )
  const currentGen = Number(generation.split(':')[1])

  const runFetch = useCallback(
    async (force: boolean): Promise<T | undefined> => {
      if (!enabled) return undefined
      const entry = getOrCreateEntry(key)
      if (!force && entry.inFlight) {
        return (await entry.inFlight) as T
      }
      if (force) {
        entry.controller?.abort()
      }
      const startGen = storeGeneration
      const seq = ++entry.seq
      const controller = new AbortController()
      entry.controller = controller
      entry.isFetching = true
      entry.isLoading = entry.data === undefined && entry.updatedAt === undefined
      notify()

      let rawPromise: Promise<T>
      try {
        rawPromise = Promise.resolve(optionsRef.current.fetcher({ signal: controller.signal, force }))
      } catch (error) {
        rawPromise = Promise.reject(error)
      }
      const promise = rawPromise.then(
        (value) => {
          if (storeGeneration === startGen && entries.get(key) === entry && entry.seq === seq) {
            entry.data = value
            entry.error = undefined
            entry.updatedAt = Math.max(Date.now(), (entry.updatedAt ?? 0) + 1)
            entry.isLoading = false
            entry.isFetching = false
            entry.inFlight = undefined
            notify()
          }
          return value
        },
        (error) => {
          if (storeGeneration === startGen && entries.get(key) === entry && entry.seq === seq) {
            if (!(error instanceof DOMException && error.name === 'AbortError')) {
              entry.error = error
            }
            entry.isLoading = false
            entry.isFetching = false
            entry.inFlight = undefined
            notify()
          }
          return undefined
        }
      )
      entry.inFlight = promise
      return await promise
    },
    [enabled, key]
  )

  useEffect(() => {
    if (!enabled) return
    const entry = getOrCreateEntry(key)
    entry.activeCount += 1
    const isFresh = entry.updatedAt !== undefined && Date.now() - entry.updatedAt < staleTimeMs
    if (!isFresh && !entry.inFlight) {
      void runFetch(false)
    }
    return () => {
      entry.activeCount = Math.max(0, entry.activeCount - 1)
      if (entry.activeCount === 0) {
        entry.controller?.abort()
        entry.inFlight = undefined
        entry.isFetching = false
      }
    }
  }, [currentGen, enabled, key, runFetch, staleTimeMs])

  const eventsKey = (options.events ?? []).map((t) => `${t.pluginId}:${t.event}`).join('\u0001')
  useEffect(() => {
    if (!enabled) return
    const tokens = optionsRef.current.events ?? []
    if (tokens.length === 0) return
    const unsubs: Array<() => void> = []
    for (const token of tokens) {
      const k = `${token.pluginId}:${token.event}`
      let set = eventListeners.get(k)
      if (!set) {
        set = new Set()
        eventListeners.set(k, set)
      }
      // Match production PluginQueryHostManager.scheduleEventRevalidate: queue ordinary async mutation.
      const handler = () => {
        queueMicrotask(() => {
          const current = entries.get(key)
          if (!current || current.activeCount === 0) return
          void runFetch(false)
        })
      }
      set.add(handler)
      let tracked = eventToQueryKeys.get(k)
      if (!tracked) {
        tracked = new Set()
        eventToQueryKeys.set(k, tracked)
      }
      tracked.add(key)
      unsubs.push(() => {
        set?.delete(handler)
        if (set && set.size === 0) eventListeners.delete(k)
      })
    }
    return () => {
      for (const unsub of unsubs) unsub()
    }
  }, [enabled, eventsKey, key, runFetch])

  const refreshOnFocus = Boolean(options.refreshOn?.includes('focus'))
  useEffect(() => {
    if (!enabled || !refreshOnFocus || typeof window === 'undefined') return
    const onFocus = () => {
      const entry = entries.get(key)
      if (entry?.updatedAt !== undefined && Date.now() - entry.updatedAt < staleTimeMs) return
      void runFetch(false)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [enabled, key, refreshOnFocus, runFetch, staleTimeMs])

  const refresh = useCallback(
    async (refreshOpts?: { readonly force?: boolean }) => runFetch(refreshOpts?.force !== false),
    [runFetch]
  )

  const current = enabled ? entries.get(key) : undefined
  return {
    data: current?.data as T | undefined,
    error: current?.error,
    isLoading: current?.isLoading ?? false,
    isFetching: current?.isFetching ?? false,
    updatedAt: current?.updatedAt,
    refresh
  }
}
