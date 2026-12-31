import { ipcApi } from '@renderer/ipc'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import { publishedSurfaces, surfaceSelectionKey, type SurfaceWorkers } from '@shared/utils/pluginSurfaces'

type Owner = InputFor<'plugin.surface.release'>
type Scope = InputFor<'plugin.surface.read'>['scope']
export type SurfaceReading = OutputFor<'plugin.surface.read'> & { owner: Owner; failed?: boolean }
export type SurfaceGesture = Owner & { revision: number; ref: string }

interface Source {
  owner: Owner
  scope: Scope
  reading?: SurfaceReading
  listeners: Set<() => void>
  loading?: Promise<void>
}

/** A window owns one live source per scope, regardless of which slots happen to be mounted. */
export class SurfaceViews {
  private readonly sources = new Map<string, Source>()
  private readonly pending = new Map<string, symbol>()
  private readonly selected = new Map<string, string | null>()
  private readonly panelListeners = new Set<() => void>()
  private readonly off: () => void
  private timer?: ReturnType<typeof setInterval>
  private retired = false

  constructor(
    readonly pluginId: string,
    readonly generation: number,
    public workers?: SurfaceWorkers
  ) {
    const offReset = ipcApi.on('plugin.surface.reset', (event) => {
      if (event.pluginId === pluginId && event.generation === generation) this.reset(event.documentsOnly)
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

  target(scope: Scope) {
    return this.selected.get(surfaceSelectionKey(scope))
  }

  async navigate(scope: Scope, gesture?: SurfaceGesture) {
    if (this.retired) return false
    const key = surfaceSelectionKey(scope)
    const request = Symbol()
    this.pending.set(key, request)
    try {
      const token = gesture && (await ipcApi.request('plugin.surface.select', gesture))
      if (this.pending.get(key) !== request || (gesture && this.current(scope)?.owner.instance !== gesture.instance))
        return false
      this.selected.set(key, token ?? null)
    } catch (error) {
      if (this.pending.get(key) !== request) return false
      throw error
    } finally {
      if (this.pending.get(key) === request) this.pending.delete(key)
    }
    for (const notify of this.panelListeners) notify()
    return true
  }

  current(scope: Scope) {
    return this.sources.get(JSON.stringify(scope))?.reading
  }

  subscribe(scope: Scope, listener: () => void) {
    if (this.retired) return () => {}
    const key = JSON.stringify(scope)
    let source = this.sources.get(key)
    if (!source) {
      const owner = { pluginId: this.pluginId, generation: this.generation, instance: crypto.randomUUID() }
      source = { owner, scope, listeners: new Set() }
      this.sources.set(key, source)
      void this.load(source)
      this.start()
    }
    source.listeners.add(listener)
    return () => {
      source.listeners.delete(listener)
      if (!source.listeners.size && this.sources.delete(key)) {
        void this.release(source.owner)
        if (!this.sources.size) this.stop()
      }
    }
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

  private load(source: Source, invalidate = false) {
    if (this.retired || document.hidden) return Promise.resolve()
    if (!invalidate && source.loading) return source.loading
    const { owner, scope } = source
    const loading = ipcApi
      .request('plugin.surface.read', { ...owner, scope })
      .then(async (reading) => {
        if (
          source.loading !== loading ||
          (source.reading?.owner === owner && reading.revision <= source.reading.revision)
        )
          return
        // A signed approval may arrive after this window mounted the static document.
        if (reading.viewProps && !this.workers) {
          const manifest = await ipcApi.request('plugin.ui_manifest', { pluginId: this.pluginId }).catch(() => null)
          if (source.loading !== loading || this.sources.get(JSON.stringify(scope)) !== source) return
          const { data } = publishedSurfaces.safeParse(manifest)
          if (data?.pluginId === this.pluginId && data.generation === this.generation) this.workers = data.workers
        }
        source.reading = { ...reading, owner }
      })
      .catch(() => {
        if (source.loading === loading && source.reading)
          source.reading = { ...source.reading, failed: true, refs: [], viewProps: undefined }
      })
      .finally(() => {
        if (source.loading !== loading) return
        source.loading = undefined
        for (const notify of source.listeners) notify()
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

  reset(documentsOnly = false) {
    if (documentsOnly) this.workers = undefined
    else {
      this.pending.clear()
      this.selected.clear()
      for (const notify of this.panelListeners) notify()
    }
    for (const source of this.sources.values()) {
      void this.release(source.owner)
      source.owner = { ...source.owner, instance: crypto.randomUUID() }
      source.reading = undefined
      source.loading = undefined
      for (const notify of source.listeners) notify()
      void this.load(source)
    }
  }

  dispose() {
    this.retired = true
    this.pending.clear()
    this.selected.clear()
    this.panelListeners.clear()
    this.off()
    this.stop()
    const sources = [...this.sources.values()]
    this.sources.clear()
    for (const source of sources) {
      void this.release(source.owner)
      for (const notify of source.listeners) notify()
      source.listeners.clear()
    }
  }
}
