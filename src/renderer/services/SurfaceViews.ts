import { isEqual } from 'es-toolkit/compat'
import { LRUCache } from 'lru-cache'

import type { GenUiFieldNode } from '@cherrystudio/gen-ui-protocol'
import { ipcApi } from '@renderer/ipc'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import { surfaceSelectionKey, type SurfacePageTab, type SurfaceWorkers } from '@shared/utils/pluginSurfaces'

type Owner = InputFor<'plugin.surface.release'>
export type SurfaceScope = InputFor<'plugin.surface.read'>['scope']
type SurfaceSlot = InputFor<'plugin.surface.read'>['demand'][number]
type Scope = SurfaceScope
export type SurfaceEdit = { field: GenUiFieldNode; value: string | string[] }
export function formKey(reading: SurfaceReading, slot: SurfaceSlot) {
  return JSON.stringify(
    [
      ...new Set(reading.bindings.flatMap((item) => (item.slot === slot && item.kind === 'command' ? [item.form] : [])))
    ].sort()
  )
}
export type SurfaceReading = OutputFor<'plugin.surface.read'> & { owner: Owner; failed?: boolean }
export type SurfaceGesture = InputFor<'plugin.surface.invoke'>

interface Source {
  owner: Owner
  scope: Scope
  reading?: SurfaceReading
  listeners: Map<() => void, SurfaceSlot>
  demand: SurfaceSlot[]
  scheduled?: boolean
  loading?: Promise<void>
}

function suspend(source: Source) {
  if (!source.reading) return
  const contributions = source.reading.contributions
    ? Object.fromEntries(
        Object.entries(source.reading.contributions).map(([id, entry]) => [id, { ...entry, viewProps: undefined }])
      )
    : undefined
  source.reading = { ...source.reading, failed: true, viewProps: undefined, ...(contributions && { contributions }) }
  for (const notify of source.listeners.keys()) notify()
}

interface SurfaceEpochState {
  // Opening a host tool closes Overview. Keep only edits, never a live reader or action, across that gap.
  readonly drafts: LRUCache<string, { target: string; edits: Map<string, SurfaceEdit> }>
  readonly writing: Map<string, symbol>
  readonly pending: Map<string, symbol>
  readonly selected: Map<string, string | null>
  readonly headerTargets: Map<string, string | null>
  readonly tabs: Map<string, { target: string | null; tab: SurfacePageTab }>
}

function createEpochState(): SurfaceEpochState {
  return {
    drafts: new LRUCache<string, { target: string; edits: Map<string, SurfaceEdit> }>({ max: 32 }),
    writing: new Map(),
    pending: new Map(),
    selected: new Map(),
    headerTargets: new Map(),
    tabs: new Map()
  }
}

/** A window owns one live source per scope, regardless of which slots happen to be mounted. */
export class SurfaceViews {
  private epoch = createEpochState()
  private readonly writeListeners = new Set<() => void>()
  private readonly sources = new Map<string, Source>()
  private readonly panelListeners = new Set<() => void>()
  private readonly tabListeners = new Set<() => void>()
  private readonly off: () => void
  private timer?: ReturnType<typeof setInterval>
  private retired = false

  constructor(
    readonly pluginId: string,
    readonly generation: number,
    readonly workers?: SurfaceWorkers
  ) {
    const offReset = ipcApi.on('plugin.surface.reset', (event) => {
      if (event.pluginId === pluginId && event.generation === generation) this.reset()
    })
    const offChange = ipcApi.on('plugin.surface.invalidate', (event) => {
      if (event.pluginId === pluginId && event.generation === generation) this.invalidate(event.instance)
    })
    const resume = () => void this.refresh()
    const visibility = () => {
      if (document.hidden) {
        this.stop()
        for (const source of this.sources.values()) {
          source.loading = undefined
          void this.release(source.owner)
          source.owner = { ...source.owner, instance: crypto.randomUUID() }
          suspend(source)
        }
      } else {
        this.start()
        resume()
      }
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', resume)
    window.addEventListener('online', resume)
    this.off = () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', resume)
      window.removeEventListener('online', resume)
      offReset()
      offChange()
    }
  }

  invalidate(instance?: string) {
    for (const source of this.sources.values()) {
      if (instance === undefined || instance === source.owner.instance) void this.load(source, true)
    }
  }

  readonly onNavigation = (listener: () => void) => {
    this.panelListeners.add(listener)
    return () => {
      this.panelListeners.delete(listener)
    }
  }

  readonly onTab = (listener: () => void) => {
    this.tabListeners.add(listener)
    return () => {
      this.tabListeners.delete(listener)
    }
  }

  target(scope: Scope) {
    return this.epoch.selected.get(surfaceSelectionKey(scope))
  }

  headerContribution(scope: Scope) {
    return this.epoch.headerTargets.get(surfaceSelectionKey(scope))
  }

  tab(scope: Scope): SurfacePageTab | null {
    const key = surfaceSelectionKey(scope)
    const entry = this.epoch.tabs.get(key)
    if (!entry) return null
    return entry.target === this.epoch.selected.get(key) ? entry.tab : null
  }

  private syncTab(epoch: SurfaceEpochState, key: string, target: string | null, tab: SurfacePageTab | null) {
    if (this.retired || this.epoch !== epoch || epoch.selected.get(key) !== target) return false
    const current = epoch.tabs.get(key)
    if (!tab) {
      if (!current) return false
      epoch.tabs.delete(key)
      return true
    }
    if (current?.target === target && isEqual(current.tab, tab)) return false
    epoch.tabs.set(key, { target, tab })
    return true
  }

  recall(scope: Scope, slot: SurfaceSlot, reading: SurfaceReading) {
    const draft = this.epoch.drafts.peek(JSON.stringify([scope, slot]))
    return draft?.target === formKey(reading, slot) ? draft.edits : undefined
  }

  remember(scope: Scope, slot: SurfaceSlot, reading: SurfaceReading, edits: Map<string, SurfaceEdit>) {
    if (this.current(scope) !== reading) return
    const key = JSON.stringify([scope, slot])
    if (edits.size) this.epoch.drafts.set(key, { target: formKey(reading, slot), edits })
    else this.epoch.drafts.delete(key)
  }

  readonly onWrite = (listener: () => void) => {
    this.writeListeners.add(listener)
    return () => {
      this.writeListeners.delete(listener)
    }
  }

  busy(reading: SurfaceReading, slot: SurfaceSlot) {
    return reading.bindings.some(
      (binding) => binding.kind === 'command' && binding.slot === slot && this.epoch.writing.has(binding.form)
    )
  }

  async invoke(scope: Scope, gesture: SurfaceGesture) {
    const reading = this.current(scope)
    if (
      this.retired ||
      !reading ||
      reading.failed ||
      reading.owner.instance !== gesture.instance ||
      reading.revision !== gesture.revision
    )
      throw new Error('Stale action')
    const id = gesture.form?.id
    if (!id) return ipcApi.request('plugin.surface.invoke', gesture)
    const { epoch } = this
    if (epoch.writing.has(id)) throw new Error('Command already running')
    const run = Symbol()
    epoch.writing.set(id, run)
    epoch.drafts.delete(JSON.stringify([scope, gesture.slot]))
    for (const notify of this.writeListeners) notify()
    let known = false
    try {
      const response = await ipcApi.request('plugin.surface.invoke', gesture)
      known = response.kind === 'command' && response.result.status !== 'unknown'
      return response
    } finally {
      if (!known && this.epoch === epoch && epoch.writing.get(id) === run) {
        const source = this.sources.get(JSON.stringify(scope))
        if (source?.owner.instance === gesture.instance) {
          suspend(source)
          await this.load(source, true)
          // A mutation event can supersede the recovery read before it tells us whether the form still exists.
          while (
            source.loading &&
            source.owner.instance === gesture.instance &&
            this.epoch === epoch &&
            epoch.writing.get(id) === run
          )
            await source.loading
        }
      }
      if (this.epoch === epoch && epoch.writing.get(id) === run) {
        epoch.writing.delete(id)
        for (const notify of this.writeListeners) notify()
      }
    }
  }

  async navigate(scope: Scope, gesture?: SurfaceGesture, headerContributionId?: string) {
    if (this.retired) return false
    const key = surfaceSelectionKey(scope)
    const { epoch } = this
    const request = Symbol()
    epoch.pending.set(key, request)
    let tabChanged = false
    try {
      const result = gesture && (await this.invoke(scope, gesture))
      if (result && result.kind !== 'page') return false
      if (
        this.epoch !== epoch ||
        epoch.pending.get(key) !== request ||
        (gesture && this.current(scope)?.owner.instance !== gesture.instance)
      )
        return false
      const next = result?.token ?? null
      epoch.selected.set(key, next)
      epoch.headerTargets.set(key, next ? null : (headerContributionId ?? null))
      tabChanged = this.syncTab(epoch, key, next, result?.tab ?? null)
    } catch (error) {
      if (this.epoch !== epoch || epoch.pending.get(key) !== request) return false
      throw error
    } finally {
      if (this.epoch === epoch && epoch.pending.get(key) === request) epoch.pending.delete(key)
    }
    for (const notify of this.panelListeners) notify()
    if (tabChanged) for (const notify of this.tabListeners) notify()
    return true
  }

  current(scope: Scope) {
    return this.sources.get(JSON.stringify(scope))?.reading
  }

  subscribe(scope: Scope, slot: SurfaceSlot, listener: () => void) {
    if (this.retired) return () => {}
    const key = JSON.stringify(scope)
    let source = this.sources.get(key)
    if (!source) {
      const owner = { pluginId: this.pluginId, generation: this.generation, instance: crypto.randomUUID() }
      source = { owner, scope, listeners: new Map(), demand: [] }
      this.sources.set(key, source)
      this.start()
    }
    const notify = () => listener()
    source.listeners.set(notify, slot)
    this.scheduleDemand(source)
    return () => {
      if (!source.listeners.delete(notify)) return
      if (source.listeners.size) this.scheduleDemand(source)
      else if (this.sources.delete(key)) {
        source.loading = undefined
        void this.release(source.owner)
        if (!this.sources.size) this.stop()
      }
    }
  }

  private scheduleDemand(source: Source) {
    if (source.scheduled) return
    source.scheduled = true
    queueMicrotask(() => {
      source.scheduled = false
      if (source.listeners.size) void this.load(source, false, true)
    })
  }

  private start() {
    if (this.sources.size && !document.hidden) this.timer ??= setInterval(this.refresh, 60_000)
  }

  private stop() {
    clearInterval(this.timer)
    this.timer = undefined
  }

  private async release(owner: Owner) {
    try {
      await ipcApi.request('plugin.surface.release', owner)
    } catch {
      /* Main also releases on window teardown. */
    }
  }

  private load(source: Source, invalidate = false, demandOnly = false) {
    if (this.retired || document.hidden) return Promise.resolve()
    const demand = [...new Set(source.listeners.values())].sort()
    const changed = demand.join() !== source.demand.join()
    if (!changed && demandOnly) return source.loading ?? Promise.resolve()
    if (!changed && !invalidate && source.loading) return source.loading
    const removed = source.demand.filter((slot) => !demand.includes(slot))
    if (removed.length && source.reading) {
      const reading = { ...source.reading }
      for (const previous of removed) {
        if (previous === 'badge' || previous === 'summary' || previous === 'header') {
          delete reading[previous]
          if (previous === 'summary') {
            delete reading.summaryCount
            delete reading.summaryInline
            delete reading.summaryRow
          }
          if (previous !== 'badge' && reading.viewProps)
            reading.viewProps = { ...reading.viewProps, [previous]: undefined }
        } else if (reading.contributions && previous in reading.contributions) {
          const next = { ...reading.contributions }
          delete next[previous]
          reading.contributions = next
        }
        reading.bindings = reading.bindings.filter(({ slot }) => slot !== previous)
      }
      source.reading = reading
      for (const notify of source.listeners.keys()) notify()
    }
    source.demand = demand
    const { owner, scope } = source
    const loading = ipcApi
      .request('plugin.surface.read', { ...owner, scope, demand })
      .then((reading) => {
        if (
          source.loading !== loading ||
          (source.reading?.owner === owner && reading.revision < source.reading.revision)
        )
          return
        const previous = source.reading
        // A focus refresh reserializes the row. Keep its menu open only while the same controls remain.
        const keepInline =
          reading.summaryInline &&
          previous?.owner === owner &&
          !previous.failed &&
          !previous.viewProps?.summary &&
          !reading.viewProps?.summary &&
          !reading.bindings.some((binding) => binding.slot === 'summary' && binding.kind === 'page') &&
          isEqual(previous.bindings, reading.bindings) &&
          isEqual(previous.summaryInline, reading.summaryInline) &&
          isEqual(previous.summary, reading.summary)
        const keepRow =
          reading.summaryRow &&
          previous?.owner === owner &&
          !previous.failed &&
          !reading.bindings.some((binding) => binding.slot === 'summary' && binding.kind === 'page') &&
          isEqual(previous.bindings, reading.bindings) &&
          isEqual(previous.summaryRow, reading.summaryRow)
        let contributions = reading.contributions
        if (contributions && previous?.owner === owner && !previous.failed && previous.contributions) {
          const preserved = { ...contributions }
          let mutated = false
          for (const [id, entry] of Object.entries(contributions)) {
            const prevEntry = previous.contributions[id]
            if (
              entry.row &&
              prevEntry?.row &&
              !reading.bindings.some((binding) => binding.slot === id && binding.kind === 'page') &&
              isEqual(
                previous.bindings.filter((binding) => binding.slot === id),
                reading.bindings.filter((binding) => binding.slot === id)
              ) &&
              isEqual(prevEntry.row, entry.row)
            ) {
              preserved[id] = { ...entry, row: prevEntry.row }
              mutated = true
            }
          }
          if (mutated) contributions = preserved
        }
        source.reading = {
          ...reading,
          owner,
          summary: keepInline ? previous.summary : reading.summary,
          summaryRow: keepRow ? previous.summaryRow : reading.summaryRow,
          ...(contributions && { contributions })
        }
        if (
          reading.selectedTab &&
          this.syncTab(this.epoch, surfaceSelectionKey(scope), reading.selectedTab.token, reading.selectedTab.tab)
        ) {
          for (const notify of this.tabListeners) notify()
        }
        for (const slot of demand) {
          const key = JSON.stringify([scope, slot])
          const draft = this.epoch.drafts.peek(key)
          if (draft && draft.target !== formKey(source.reading, slot)) this.epoch.drafts.delete(key)
        }
      })
      .catch(() => {
        if (source.loading === loading && source.reading) {
          const contributions = source.reading.contributions
            ? Object.fromEntries(
                Object.entries(source.reading.contributions).map(([id, entry]) => [
                  id,
                  { ...entry, viewProps: undefined }
                ])
              )
            : undefined
          source.reading = {
            ...source.reading,
            failed: true,
            viewProps: undefined,
            ...(contributions && { contributions })
          }
        }
      })
      .finally(() => {
        if (source.loading !== loading) return
        source.loading = undefined
        for (const notify of source.listeners.keys()) notify()
      })
    source.loading = loading
    return loading
  }

  retry(scope: Scope, reading: SurfaceReading) {
    const source = this.sources.get(JSON.stringify(scope))
    if (source?.reading === reading) void this.load(source)
  }

  readonly refresh = async () => {
    await Promise.all([...this.sources.values()].map((source) => this.load(source)))
  }

  reset() {
    const hadTabs = this.epoch.tabs.size > 0
    const hadWriting = this.epoch.writing.size > 0
    this.epoch = createEpochState()
    for (const notify of this.panelListeners) notify()
    if (hadTabs) for (const notify of this.tabListeners) notify()
    if (hadWriting) for (const notify of this.writeListeners) notify()
    for (const source of this.sources.values()) {
      void this.release(source.owner)
      source.owner = { ...source.owner, instance: crypto.randomUUID() }
      source.reading = undefined
      source.loading = undefined
      for (const notify of source.listeners.keys()) notify()
      void this.load(source)
    }
  }

  dispose() {
    this.retired = true
    this.epoch = createEpochState()
    this.writeListeners.clear()
    this.panelListeners.clear()
    this.tabListeners.clear()
    this.off()
    this.stop()
    const sources = [...this.sources.values()]
    this.sources.clear()
    for (const source of sources) {
      void this.release(source.owner)
      for (const notify of source.listeners.keys()) notify()
      source.listeners.clear()
    }
  }
}
