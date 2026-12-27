import { chunk } from 'es-toolkit'

import { ipcApi } from '@renderer/ipc'
import { parseWorkspaceIcon, PROJECT_ICON_MARKER } from '@shared/data/api/schemas/agentWorkspaces'
import type { WorkspaceIconQuery, WorkspaceIconSnapshot } from '@shared/ipc/schemas/workspaceIcon'
import { WORKSPACE_ICON_BATCH_SIZE } from '@shared/utils/workspaceIcon'

export type WorkspaceIconSubscription = WorkspaceIconQuery & { icon?: string | null }

/** Compare pins only on save. A replacement and a reselection share the same public marker. */
export async function prepareWorkspaceIconEdit(
  workspaceId: string | undefined,
  edited: string | null | undefined,
  saved: string | null | undefined
) {
  if (workspaceId && saved === PROJECT_ICON_MARKER && edited && parseWorkspaceIcon(edited)?.kind === 'project') {
    // If comparison fails, submit the explicit choice normally.
    const same = await ipcApi
      .request('ai.agent.workspace.icon.matches_pin', { workspaceId, icon: edited })
      .catch(() => false)
    return { icon: same ? undefined : edited, refresh: true }
  }
  const same = edited === (saved ?? null)
  return { icon: same ? undefined : edited, refresh: same && edited === null }
}

type Listener = () => void
interface Entry {
  readonly listeners: Map<Listener, WorkspaceIconSubscription>
  icon: string | null
  snapshot?: WorkspaceIconSnapshot
  request?: { refresh: boolean }
  revision: number
}

function isCurrent(entry: Entry) {
  return entry.listeners.values().some((query) => query.current === true)
}

function wantsSource(entry: Entry) {
  return entry.listeners.values().some((query) => query.includeSource === true)
}

/** Per-window view of visible project icons. Discovery and caching stay in the host. */
export class WorkspaceIconService {
  private readonly entries = new Map<string, Entry>()
  private readonly pending = new Set<string>()
  private disconnect?: () => void
  private readonly visibility = new Map<Element, (visible: boolean) => void>()
  private observer?: IntersectionObserver

  observe(element: Element, notify: (visible: boolean) => void) {
    if (typeof IntersectionObserver === 'undefined') return
    this.observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) this.visibility.get(entry.target)?.(entry.isIntersecting)
    })
    this.visibility.set(element, notify)
    this.observer.observe(element)
    return () => {
      this.observer?.unobserve(element)
      this.visibility.delete(element)
      if (!this.visibility.size) {
        this.observer?.disconnect()
        this.observer = undefined
      }
    }
  }

  get(workspaceId: string, icon: string | null = null) {
    const entry = this.entries.get(workspaceId)
    return entry?.icon === icon ? entry.snapshot : undefined
  }

  subscribe(query: WorkspaceIconSubscription, listener: Listener) {
    const { workspaceId, icon = null } = query
    if (!this.disconnect) this.connect()
    let entry = this.entries.get(workspaceId)
    if (!entry) {
      entry = { listeners: new Map(), revision: -1, icon }
      this.entries.set(workspaceId, entry)
    }
    // A form opened before another window saved is not authoritative for the sidebar.
    const iconChanged = entry.icon !== icon
    if (iconChanged && !query.includeSource) {
      entry.icon = icon
      this.clear(entry)
    }
    const needsQuery =
      iconChanged ||
      !entry.listeners.size ||
      entry.snapshot?.status === 'unavailable' ||
      entry.snapshot?.status === 'incomplete' ||
      (query.current && !isCurrent(entry)) ||
      (query.includeSource && !wantsSource(entry))
    entry.listeners.set(listener, query)
    if (needsQuery && !document.hidden) this.queue(workspaceId)
    return () => {
      if (!entry.listeners.delete(listener)) return
      if (!entry.listeners.size) {
        this.entries.delete(workspaceId)
        this.queue(workspaceId)
      } else if (!entry.listeners.values().some((view) => (view.icon ?? null) === entry.icon)) {
        // A late editor can close with an older choice. Recheck the most recent remaining view.
        entry.icon = Array.from(entry.listeners.values()).at(-1)?.icon ?? null
        this.clear(entry)
        if (!document.hidden) this.queue(workspaceId)
      } else if (entry.snapshot?.source && !wantsSource(entry)) {
        this.publish(entry, { ...entry.snapshot, source: undefined, pinned: undefined })
      }
    }
  }

  private connect() {
    const off = ipcApi.on('ai.agent.workspace.icon.changed', ({ workspaceId, revision }) => {
      const entry = this.entries.get(workspaceId)
      if (document.hidden || !entry || revision <= entry.revision) return
      entry.revision = revision
      this.queue(workspaceId)
    })
    const recheck = () => {
      if (document.hidden) return
      for (const [id, entry] of this.entries) {
        if (!entry.request?.refresh) this.queue(id)
      }
    }
    const visibilityChanged = () => {
      for (const [id, entry] of this.entries) {
        if (document.hidden) this.clear(entry)
        this.queue(id)
      }
    }
    window.addEventListener('focus', recheck)
    window.addEventListener('pageshow', recheck)
    document.addEventListener('visibilitychange', visibilityChanged)
    this.disconnect = () => {
      off()
      window.removeEventListener('focus', recheck)
      window.removeEventListener('pageshow', recheck)
      document.removeEventListener('visibilitychange', visibilityChanged)
      this.disconnect = undefined
    }
  }

  private queue(id: string) {
    if (!this.pending.size) queueMicrotask(() => this.flush())
    this.pending.add(id)
  }

  private flush() {
    const removed: string[] = []
    const items: WorkspaceIconQuery[] = []
    for (const workspaceId of this.pending) {
      const entry = this.entries.get(workspaceId)
      if (!entry || document.hidden) {
        removed.push(workspaceId)
        continue
      }
      items.push({
        workspaceId,
        current: isCurrent(entry),
        includeSource: wantsSource(entry)
      })
    }
    this.pending.clear()
    if (!this.entries.size) this.disconnect?.()
    for (const workspaceIds of chunk(removed, WORKSPACE_ICON_BATCH_SIZE)) {
      void ipcApi.request('ai.agent.workspace.icon.forget', { workspaceIds }).catch(() => {})
    }
    // A cold host can start work immediately, before later batches reach its priority queue.
    items.sort((a, b) => Number(b.current === true) - Number(a.current === true))
    for (const batch of chunk(items, WORKSPACE_ICON_BATCH_SIZE)) void this.query(batch)
  }

  private clear(entry: Entry) {
    entry.request = undefined
    entry.snapshot = undefined
    for (const listener of entry.listeners.keys()) listener()
  }

  private publish(entry: Entry, snapshot: WorkspaceIconSnapshot) {
    entry.revision = snapshot.revision
    if (snapshot.source) entry.icon = snapshot.pinned ? PROJECT_ICON_MARKER : null
    entry.snapshot =
      snapshot.source && !wantsSource(entry) ? { ...snapshot, source: undefined, pinned: undefined } : snapshot
    for (const listener of entry.listeners.keys()) listener()
  }

  private receive(id: string, refresh = false) {
    const entry = this.entries.get(id)
    const request = { refresh }
    if (entry) entry.request = request
    return (snapshot?: WorkspaceIconSnapshot) => {
      if (document.hidden || !entry || this.entries.get(id) !== entry || entry.request !== request) return
      entry.request = undefined
      if (snapshot && (snapshot.workspaceId !== id || snapshot.revision < entry.revision)) return
      this.publish(entry, snapshot ?? { workspaceId: id, status: 'unavailable', revision: Math.max(0, entry.revision) })
    }
  }

  private async query(items: WorkspaceIconQuery[]) {
    const receivers = items.map(({ workspaceId }) => this.receive(workspaceId))
    const response = await ipcApi.request('ai.agent.workspace.icon.query', { items }).catch(() => undefined)
    receivers.forEach((receive, index) => receive(response?.[index]))
  }

  invalidate(workspaceId: string) {
    void ipcApi.request('ai.agent.workspace.icon.invalidate', { workspaceId }).catch(() => undefined)
  }

  async refresh(workspaceId: string) {
    const receive = this.receive(workspaceId, true)
    const response = await ipcApi.request('ai.agent.workspace.icon.refresh', { workspaceId }).catch(() => undefined)
    if (document.hidden || !this.entries.has(workspaceId)) this.queue(workspaceId)
    else receive(response)
  }
}

export const workspaceIconService = new WorkspaceIconService()
