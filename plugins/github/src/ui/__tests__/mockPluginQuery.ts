import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'

import type { PluginEventToken } from '@cherrystudio/plugin-sdk'
import type { PluginQueryEventSubscription, PluginQueryOptions, PluginQueryResult } from '@cherrystudio/plugin-sdk/ui'

import { subscribeGitHubCacheCleared } from '../githubDataCache'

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

interface EventRuleRef {
  readonly queryKey: string
  readonly force?: boolean
  readonly match?: (payload: unknown) => boolean
}

const entries = new Map<string, MockQueryEntry>()
const listeners = new Set<() => void>()
const eventListeners = new Map<string, Set<(payload: unknown) => void>>()
const eventToQueryRules = new Map<string, Set<EventRuleRef>>()
const pendingForceKeys = new Set<string>()
const scheduledRevalidates = new Map<string, { trigger: (force: boolean) => void; force: boolean }>()
let storeGeneration = 0

function normalizeSub(sub: PluginQueryEventSubscription): {
  readonly token: PluginEventToken<any>
  readonly force: boolean
  readonly match?: (payload: any) => boolean
} {
  if ('token' in sub) {
    return { token: sub.token, force: Boolean(sub.force), match: sub.match }
  }
  return { token: sub, force: false }
}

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
  eventToQueryRules.clear()
  pendingForceKeys.clear()
  scheduledRevalidates.clear()
  notify()
}

export function emitMockPluginEvent(tokenOrName: PluginEventToken | string, payload: unknown): void {
  const key = typeof tokenOrName === 'string' ? tokenOrName : `${tokenOrName.pluginId}:${tokenOrName.event}`
  // Mirror host PluginQueryHostManager.handleEvent: evict inactive cached queries matching this event,
  // retain force: true rules after an ordinary eviction, and preserve force across remount.
  const trackedRules = eventToQueryRules.get(key)
  if (trackedRules) {
    let evicted = false
    for (const rule of [...trackedRules]) {
      const entry = entries.get(rule.queryKey)
      if (entry && entry.activeCount > 0) continue
      if (!entry && !rule.force) continue
      if (rule.match && !rule.match(payload)) continue
      entries.delete(rule.queryKey)
      trackedRules.delete(rule)
      if (rule.force) pendingForceKeys.add(rule.queryKey)
      evicted = true
    }
    if (trackedRules.size === 0) eventToQueryRules.delete(key)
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

// Mirror only host Clear Cache (`plugin.storage_cleared`), never GitHub-internal PR resets.
subscribeGitHubCacheCleared(clearMockPluginQueries)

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
    async (force: boolean, bypassInFlight = false): Promise<T | undefined> => {
      if (!enabled) return undefined
      const entry = getOrCreateEntry(key)
      if (!force && !bypassInFlight && entry.inFlight) {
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
    const pendingForce = pendingForceKeys.delete(key)
    const isFresh = entry.updatedAt !== undefined && Date.now() - entry.updatedAt < staleTimeMs
    if (pendingForce || (!isFresh && !entry.inFlight)) {
      void runFetch(pendingForce)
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

  const normalizedRulesSnapshot = (options.events ?? []).map(normalizeSub)
  const eventsKey = normalizedRulesSnapshot
    .map((normalized) => `${normalized.token.pluginId}:${normalized.token.event}:${normalized.force ? '1' : '0'}`)
    .join('\u0001')

  // Mirror production useHostPluginQuery: scope mutable matchers to the active (key, eventsKey) registration
  // so switching keys freezes the prior key's retained inactive predicates.
  const activeBoxRef = useRef<{
    readonly key: string
    readonly eventsKey: string
    matches: readonly (((payload: any) => boolean) | undefined)[]
  } | null>(null)
  if (activeBoxRef.current && activeBoxRef.current.key === key && activeBoxRef.current.eventsKey === eventsKey) {
    activeBoxRef.current.matches = normalizedRulesSnapshot.map((rule) => rule.match)
  }

  useEffect(() => {
    if (!enabled) return
    const rules = (optionsRef.current.events ?? []).map(normalizeSub)
    if (rules.length === 0) return
    const registrationBox = {
      key,
      eventsKey,
      matches: rules.map((rule) => rule.match)
    }
    activeBoxRef.current = registrationBox
    const unsubs: Array<() => void> = []
    for (let index = 0; index < rules.length; index += 1) {
      const rule = rules[index]
      const k = `${rule.token.pluginId}:${rule.token.event}`
      let set = eventListeners.get(k)
      if (!set) {
        set = new Set()
        eventListeners.set(k, set)
      }
      // Match production PluginQueryHostManager.scheduleEventRevalidate + SWR mutate(key) (`dedupe: false`):
      // coalesce same-tick events, upgrade force, and initiate a fresh flight instead of joining a pending read.
      const handler = (payload: unknown) => {
        const latestMatch = registrationBox.matches[index]
        if (latestMatch && !latestMatch(payload)) return
        const trigger = (force: boolean) => {
          void runFetch(force, true)
        }
        const existing = scheduledRevalidates.get(key)
        if (existing) {
          existing.force = existing.force || rule.force
          existing.trigger = trigger
          return
        }
        scheduledRevalidates.set(key, { trigger, force: rule.force })
        queueMicrotask(() => {
          const pending = scheduledRevalidates.get(key)
          if (!pending) return
          scheduledRevalidates.delete(key)
          const current = entries.get(key)
          if (!current || current.activeCount === 0) return
          pending.trigger(pending.force)
        })
      }
      set.add(handler)
      let tracked = eventToQueryRules.get(k)
      if (!tracked) {
        tracked = new Set()
        eventToQueryRules.set(k, tracked)
      }
      const ruleRef: EventRuleRef = {
        queryKey: key,
        force: rule.force,
        match: (payload) => {
          const latestMatch = registrationBox.matches[index]
          return latestMatch ? latestMatch(payload) : true
        }
      }
      tracked.add(ruleRef)
      unsubs.push(() => {
        set?.delete(handler)
        if (set && set.size === 0) eventListeners.delete(k)
      })
    }
    return () => {
      if (activeBoxRef.current === registrationBox) activeBoxRef.current = null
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
    async (refreshOpts?: { readonly force?: boolean }) => runFetch(refreshOpts?.force !== false, true),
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
