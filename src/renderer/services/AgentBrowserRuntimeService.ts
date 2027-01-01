import type { WebviewTag } from 'electron'

import { cacheService } from '@renderer/data/CacheService'
import { ipcApi } from '@renderer/ipc'
import { streamDispatchService } from '@renderer/services/aiTransport'
import { getBrowserStartPageUrl, rememberBrowserPageUrl } from '@renderer/services/browserStartPage'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { classifyTurn } from '@shared/ai/transport'
import { normalizeBrowserEntryUrl } from '@shared/utils/browserUrl'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

export interface AgentBrowserResource {
  sessionId: string
  pageId: string
  sourceUrl: string
  entryUrl?: string
  securityProfile: WebviewSecurityProfile
  anchor: HTMLElement | null
  overlays: HTMLElement | null
  reloadKey?: number | string
  guest: WebviewTag | null
  bindingId?: string
  executing: boolean
  url: string
  title: string
  favicon?: string
  ready: boolean
  loading: boolean
  failed: boolean
  previewKey?: string
}

interface BrowserPages {
  pages: readonly AgentBrowserResource[]
  activePageId?: string
}
const emptyPages: readonly AgentBrowserResource[] = []

function normalizeComparableUrl(url: string): string {
  if (url === 'about:blank') return url
  try {
    return normalizeBrowserEntryUrl(url)
  } catch {
    return url
  }
}

/** Guests outlive presentation subscriptions and retain active turns without an app tab. */
export class AgentBrowserRuntimeService {
  private readonly owners = new Map<string, Set<string>>()
  private readonly sessions = new Map<string, BrowserPages>()
  private readonly listeners = new Set<() => void>()
  private ids: readonly string[] = []
  private readonly turnSubscriptions = new Map<string, () => void>()
  private readonly pendingEntryNavigations = new Map<string, Set<string>>()

  constructor(private readonly scope: 'agent' | 'topic' = 'agent') {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getIds = () => this.ids
  hasSession = (sessionId: string) => this.sessions.has(sessionId)
  hasOwner = (sessionId: string) => this.owners.has(sessionId)
  /** True only while a tab still owns the session, not while an active turn merely retains it. */
  hasTabOwner = (sessionId: string) => (this.owners.get(sessionId)?.size ?? 0) > 0
  getPages = (sessionId: string) => this.sessions.get(sessionId)?.pages ?? emptyPages
  get = (sessionId: string, pageId = this.sessions.get(sessionId)?.activePageId) =>
    this.getPages(sessionId).find((page) => page.pageId === pageId)

  declare(sessionId: string, ownerTabId: string): void {
    for (const [previousSessionId, previousOwners] of this.owners) {
      if (previousSessionId === sessionId || !previousOwners.delete(ownerTabId)) continue
      this.releaseUnowned(previousSessionId)
    }
    this.addOwner(sessionId, ownerTabId)
  }

  private addOwner(sessionId: string, ownerTabId: string): void {
    const owners = this.owners.get(sessionId) ?? new Set<string>()
    owners.add(ownerTabId)
    this.owners.set(sessionId, owners)
    this.turnSubscriptions.get(sessionId)?.()
    this.turnSubscriptions.delete(sessionId)
  }

  ensure(sessionId: string, url?: string, profile: WebviewSecurityProfile = WebviewSecurityProfile.AgentBrowser): void {
    const existing = this.get(sessionId)
    if (existing) {
      if (url) this.navigate(sessionId, existing.pageId, url, profile)
    } else if (!this.hasSession(sessionId) || url) {
      this.openPage(sessionId, url, profile)
    }
  }

  openStartPage(sessionId: string): string | undefined {
    return this.openPage(sessionId, getBrowserStartPageUrl(`${this.scope}:${sessionId}`), undefined, { reuse: false })
  }

  openPage(
    sessionId: string,
    url = 'about:blank',
    profile: WebviewSecurityProfile = WebviewSecurityProfile.AgentBrowser,
    options: { pageId?: string; activate?: boolean; previewKey?: string; reuse?: boolean } = {}
  ): string | undefined {
    if (!this.owners.has(sessionId)) return
    if (url !== 'about:blank') url = normalizeBrowserEntryUrl(url)
    const pages = this.getPages(sessionId)
    const securityProfile = url.startsWith('file:') ? WebviewSecurityProfile.AgentHtmlArtifact : profile
    const existing = pages.find((page) =>
      options.pageId
        ? page.pageId === options.pageId
        : options.previewKey
          ? page.previewKey === options.previewKey
          : options.reuse !== false &&
            url !== 'about:blank' &&
            (page.url === url || page.entryUrl === url) &&
            page.securityProfile === securityProfile
    )
    const activate = options.activate ?? true
    if (existing) {
      if (options.previewKey || options.pageId) this.navigate(sessionId, existing.pageId, url, securityProfile)
      if (activate) this.activate(sessionId, existing.pageId)
      return existing.pageId
    }
    const pageId = options.pageId ?? crypto.randomUUID()
    const previous = this.sessions.get(sessionId)
    this.sessions.set(sessionId, {
      pages: [
        ...pages,
        {
          sessionId,
          pageId,
          sourceUrl: url,
          entryUrl: url,
          securityProfile,
          url,
          title: '',
          anchor: null,
          overlays: null,
          guest: null,
          executing: false,
          ready: false,
          loading: true,
          failed: false,
          previewKey: options.previewKey
        }
      ],
      activePageId: activate || !previous?.activePageId ? pageId : previous.activePageId
    })
    this.markPendingEntry(sessionId, pageId)
    this.ids = [...this.sessions.keys()]
    this.emit()
    return pageId
  }

  navigate(sessionId: string, pageId: string, url: string, profile?: WebviewSecurityProfile): void {
    const existing = this.get(sessionId, pageId)
    if (!existing) return
    if (url !== 'about:blank') url = normalizeBrowserEntryUrl(url)
    const securityProfile = url.startsWith('file:')
      ? WebviewSecurityProfile.AgentHtmlArtifact
      : (profile ??
        (existing.securityProfile === WebviewSecurityProfile.AgentHtmlArtifact
          ? WebviewSecurityProfile.AgentBrowser
          : existing.securityProfile))
    if (url === existing.sourceUrl && securityProfile === existing.securityProfile) return
    if (url !== existing.url || !existing.ready) {
      this.markPendingEntry(sessionId, pageId)
    } else {
      this.clearPendingEntry(sessionId, pageId)
    }
    this.update(sessionId, { sourceUrl: url, entryUrl: url, securityProfile }, pageId)
  }

  activate(sessionId: string, pageId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session || session.activePageId === pageId || !this.get(sessionId, pageId)) return
    const page = this.get(sessionId, pageId)
    if (page?.ready && page.securityProfile === WebviewSecurityProfile.AgentBrowser)
      rememberBrowserPageUrl(`${this.scope}:${sessionId}`, page.url)
    this.sessions.set(sessionId, { ...session, activePageId: pageId })
    this.emit()
  }

  closePage(sessionId: string, pageId: string): void {
    this.closePages(sessionId, [pageId])
  }

  closePages(sessionId: string, pageIds: readonly string[]): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    const closed = new Set(pageIds)
    const pages = session.pages.filter((page) => !closed.has(page.pageId))
    if (pages.length === session.pages.length) return
    for (const id of closed) this.clearPendingEntry(sessionId, id)
    const activeIndex = session.pages.findIndex((page) => page.pageId === session.activePageId)
    this.sessions.set(sessionId, {
      pages,
      activePageId:
        session.activePageId && closed.has(session.activePageId)
          ? (session.pages.slice(activeIndex + 1).find((page) => !closed.has(page.pageId)) ?? pages.at(-1))?.pageId
          : session.activePageId
    })
    this.emit()
  }

  update(
    sessionId: string,
    patch: Partial<Omit<AgentBrowserResource, 'sessionId' | 'pageId'>>,
    pageId?: string,
    options?: { inPage?: boolean; startedNavigationUrl?: string }
  ): void {
    const existing = this.get(sessionId, pageId)
    const session = this.sessions.get(sessionId)
    if (!existing || !session) return
    const isPendingEntry = this.pendingEntryNavigations.get(sessionId)?.has(existing.pageId) ?? false
    const inPage = options?.inPage ?? false
    const normalizedStartedUrl =
      options?.startedNavigationUrl !== undefined ? normalizeComparableUrl(options.startedNavigationUrl) : undefined
    const supersededPendingEntry =
      isPendingEntry && normalizedStartedUrl !== undefined && normalizedStartedUrl !== existing.entryUrl
    const committedPendingEntry =
      isPendingEntry &&
      !supersededPendingEntry &&
      (!existing.ready ? patch.ready === true : patch.url !== undefined && (!inPage || patch.url === existing.entryUrl))
    const uncommittedPendingEntry =
      existing.ready &&
      isPendingEntry &&
      !supersededPendingEntry &&
      patch.url === undefined &&
      patch.entryUrl === undefined &&
      (patch.loading === false || patch.failed === true)
    const nextPatch =
      patch.entryUrl === undefined &&
      (supersededPendingEntry ||
        uncommittedPendingEntry ||
        (existing.ready &&
          !isPendingEntry &&
          patch.url !== undefined &&
          patch.url !== existing.url &&
          patch.url !== existing.entryUrl))
        ? { ...patch, entryUrl: undefined }
        : patch
    if (supersededPendingEntry || committedPendingEntry || uncommittedPendingEntry) {
      this.clearPendingEntry(sessionId, existing.pageId)
    }
    if (Object.entries(nextPatch).every(([key, value]) => existing[key as keyof AgentBrowserResource] === value)) return
    if (
      patch.url !== undefined &&
      existing.securityProfile === WebviewSecurityProfile.AgentBrowser &&
      session.activePageId === existing.pageId
    )
      rememberBrowserPageUrl(`${this.scope}:${sessionId}`, patch.url)
    this.sessions.set(sessionId, {
      ...session,
      pages: session.pages.map((page) => (page === existing ? { ...page, ...nextPatch } : page))
    })
    this.emit()
  }

  reconcileOwners(tabIds: ReadonlySet<string>): void {
    for (const [sessionId, owners] of this.owners) {
      for (const id of owners) if (!tabIds.has(id)) owners.delete(id)
      this.releaseUnowned(sessionId)
    }
  }

  private releaseUnowned(sessionId: string, confirmedIdle = false): void {
    if (this.owners.get(sessionId)?.size) return
    const routeKey = this.scope === 'agent' ? AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(sessionId) : undefined
    const topicId = routeKey ? (cacheService.getShared(routeKey) ?? buildAgentSessionTopicId(sessionId)) : sessionId
    const key = `topic.stream.statuses.${topicId}` as const
    const dispatchTopicId = this.scope === 'agent' ? buildAgentSessionTopicId(sessionId) : sessionId
    if (
      !classifyTurn(cacheService.getShared(key)?.status).isTurnActive &&
      !streamDispatchService.isStarting(dispatchTopicId)
    ) {
      if (confirmedIdle) this.close(sessionId)
      else this.checkOtherWindows(sessionId)
      return
    }
    if (this.turnSubscriptions.has(sessionId)) return
    const update = () => this.releaseUnowned(sessionId)
    let offStatus = cacheService.subscribe(key, update)
    const offDispatch = streamDispatchService.subscribeStarting(dispatchTopicId, update)
    if (!routeKey) {
      this.turnSubscriptions.set(sessionId, () => {
        offDispatch()
        offStatus()
      })
      return
    }
    const offTopic = cacheService.subscribe(routeKey, () => {
      offStatus()
      const selected = cacheService.getShared(routeKey) ?? buildAgentSessionTopicId(sessionId)
      offStatus = cacheService.subscribe(`topic.stream.statuses.${selected}`, update)
      update()
    })
    this.turnSubscriptions.set(sessionId, () => {
      offDispatch()
      offTopic()
      offStatus()
    })
  }

  private checkOtherWindows(sessionId: string): void {
    this.turnSubscriptions.get(sessionId)?.()
    let retry: ReturnType<typeof setTimeout> | undefined
    const cancel = () => clearTimeout(retry)
    this.turnSubscriptions.set(sessionId, cancel)
    void ipcApi
      .request('navigation.has_browser_turn', {
        target: { conversationType: this.scope === 'agent' ? 'agent' : 'assistant', conversationId: sessionId }
      })
      .catch(() => true)
      .then((busy) => {
        // Reopening the tab or replacing the guest invalidates this reply.
        if (this.turnSubscriptions.get(sessionId) !== cancel) return
        const recheck = () => {
          this.turnSubscriptions.delete(sessionId)
          this.releaseUnowned(sessionId, !busy)
        }
        if (busy) retry = setTimeout(recheck, 1000)
        else recheck()
      })
  }

  syncOwners(sessionByTab: ReadonlyMap<string, string>): void {
    // Keep the entry until the turn ends, even if its first browser request is still pending.
    for (const owners of this.owners.values()) owners.clear()
    for (const [tabId, sessionId] of sessionByTab) this.addOwner(sessionId, tabId)
    for (const sessionId of this.owners.keys()) this.releaseUnowned(sessionId)
  }

  close(sessionId: string): void {
    this.turnSubscriptions.get(sessionId)?.()
    this.turnSubscriptions.delete(sessionId)
    this.pendingEntryNavigations.delete(sessionId)
    this.owners.delete(sessionId)
    if (!this.sessions.delete(sessionId)) return
    this.ids = [...this.sessions.keys()]
    this.emit()
  }

  dispose(): void {
    for (const unsubscribe of this.turnSubscriptions.values()) unsubscribe()
    this.turnSubscriptions.clear()
    this.pendingEntryNavigations.clear()
    this.owners.clear()
    this.sessions.clear()
    this.ids = []
    this.emit()
  }

  private markPendingEntry(sessionId: string, pageId: string): void {
    const pending = this.pendingEntryNavigations.get(sessionId) ?? new Set<string>()
    pending.add(pageId)
    this.pendingEntryNavigations.set(sessionId, pending)
  }

  private clearPendingEntry(sessionId: string, pageId: string): void {
    const pending = this.pendingEntryNavigations.get(sessionId)
    if (!pending) return
    pending.delete(pageId)
    if (!pending.size) this.pendingEntryNavigations.delete(sessionId)
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}

export const agentBrowserRuntimeService = new AgentBrowserRuntimeService()
export const topicBrowserRuntimeService = new AgentBrowserRuntimeService('topic')
