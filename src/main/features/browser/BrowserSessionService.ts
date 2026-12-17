import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { app, type BrowserWindow, dialog, session, webContents } from 'electron'

import { application } from '@application'
import { assistantDataService } from '@data/services/AssistantService'
import { topicService } from '@data/services/TopicService'
import { loggerService } from '@logger'
import { type DispatchDecision, toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService, DependsOn, Injectable, LifecycleState, Phase, ServicePhase } from '@main/core/lifecycle'
import { sanitizeRemoteUrl } from '@main/utils/remoteUrlSafety'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type {
  BrowserCredentialApprovalRequest,
  BrowserDownloadApprovalRequest,
  BrowserSiteDataSummary,
  BrowserSitePermissionDecision,
  BrowserSitePermissionKey,
  BrowserSitePermissionsSummary
} from '@shared/ipc/schemas/browser'
import type { BrowserImportOptions, BrowserImportResult } from '@shared/ipc/schemas/browserImport'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { AgentBrowserRegistry } from './AgentBrowserRegistry'
import { BrowserControlSession } from './BrowserControlSession'
import { captureBrowserFavicon, clearBrowserFavicons } from './browserFavicons'
import { BrowserGuestRegistry, type BrowserGuestTarget } from './BrowserGuestRegistry'
import type { SessionOwnership } from './browserUse'
import { BrowserDownloadManager, type DownloadApprovalRequest } from './download/BrowserDownloadManager'
import { BrowserExtensionManager } from './extensions/BrowserExtensionManager'
import { NativeBrowserHistoryBridge } from './history/NativeBrowserHistoryBridge'
import { listBrowserProfiles } from './import/browserProfiles'
import { emptyImportResult, importBrowserData } from './import/importBrowserData'
import { AgentBrowserController } from './mcp/AgentBrowserController'
import { BrowserServer } from './mcp/server'
import { SessionBrowserController } from './mcp/SessionBrowserController'
import { reportNativeBrowserApiStatus } from './native/browserApiContract'
import {
  getWebContentsSecurityState,
  showWebContentsCertificateViewer,
  subscribeWebContentsSecurityState,
  toBrowserSecurityStateDto
} from './native/nativeSecurityAdapter'
import { BrowserPasswordManager } from './passwords/BrowserPasswordManager'
import { BrowserPermissionManager } from './permissions/BrowserPermissionManager'
import { BrowserSessionError } from './session/BrowserSessionError'
import { GuestSession } from './session/GuestSession'
import { trackBrowserHistory } from './trackBrowserHistory'

const logger = loggerService.withContext('BrowserSessionService')
const MAX_GUESTS_PER_OWNER = 4
const MAX_GUESTS_GLOBAL = 8
const TEMPORARY_IDLE_MS = 5 * 60_000

function trackFaviconsOnly(
  guest: Electron.WebContents,
  onFavicon: (url: string, candidates: string[], signal: AbortSignal) => void
): () => void {
  let pending = new AbortController()
  const reset = () => {
    pending.abort()
    pending = new AbortController()
  }
  const onUpdate = (_event: Electron.Event, favicons: string[]) => {
    if (!favicons.length || guest.isDestroyed()) return
    const url = guest.getURL()
    if (!url) return
    reset()
    onFavicon(url, favicons, pending.signal)
  }
  guest.on('did-navigate', reset)
  guest.on('page-favicon-updated', onUpdate)
  return () => {
    reset()
    guest.removeListener('did-navigate', reset)
    guest.removeListener('page-favicon-updated', onUpdate)
  }
}

interface SessionEntry {
  session: GuestSession
  owners: Map<string, number>
  creator: string
  ownership: SessionOwnership
  onDestroyed: () => void
}

interface PendingDownloadApprovalEntry {
  request: BrowserDownloadApprovalRequest
  windowId: string
  cancel: AbortController
}

interface PendingCredentialApprovalEntry {
  request: BrowserCredentialApprovalRequest
  windowId: string
  cancel: AbortController
}

@Injectable('BrowserSessionService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager', 'ConversationNavigationService'])
export class BrowserSessionService extends BaseService {
  private readonly guestCleanup = new Map<number, Promise<void>>()
  private shutdown = new AbortController()
  private dataOperation?: Promise<unknown>
  private readonly faviconTasks = new Set<Promise<void>>()
  private faviconCapture = new AbortController()
  private readonly guestClaims = new Map<Electron.WebContents, BrowserGuestTarget>()
  private readonly pendingDownloadApprovals = new Map<string, PendingDownloadApprovalEntry>()
  private readonly pendingCredentialApprovals = new Map<string, PendingCredentialApprovalEntry>()
  readonly agentBrowser = new AgentBrowserRegistry(this.guestClaims)
  readonly topicBrowser = new BrowserGuestRegistry(
    (id) => topicService.getById(id).assistantId ?? '',
    'topic',
    this.guestClaims
  )
  private readonly agentServers = new Set<BrowserControlSession>()
  private readonly servers = new Set<BrowserServer | BrowserControlSession>()
  private readonly sessions = new Map<number, SessionEntry>()
  private readonly ordinaryGuests = new Map<number, Electron.WebContents>()
  private readonly shellTabOwners = new Map<number, { shellTabId: string; windowId: string }>()
  private readonly pendingExtensionTabWaiters = new Map<
    string,
    {
      resolve: (id: number) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  readonly downloads = new BrowserDownloadManager(undefined, (req) => this.requestDownloadApproval(req))
  readonly extensions = new BrowserExtensionManager()
  readonly history = new NativeBrowserHistoryBridge()
  readonly passwords = new BrowserPasswordManager()
  readonly permissions = new BrowserPermissionManager()

  protected onInit(): void {
    this.shutdown = new AbortController()
    const guests = new Map<Electron.WebContents, () => void>()
    const ordinary = session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentBrowser))
    reportNativeBrowserApiStatus(ordinary)
    this.registerDisposable(this.downloads.attachSession(ordinary, (guest) => this.sessions.has(guest.id)))
    this.registerDisposable(
      this.downloads.subscribe((downloads) => {
        try {
          application.get('IpcApiService').broadcast('browser.downloads.updated', { downloads })
        } catch {
          // Minimal unit-test containers may not register IpcApiService.
        }
      })
    )
    this.registerDisposable(this.history.attachSession(ordinary))
    this.registerDisposable(
      this.extensions.attachSession(ordinary, {
        openTab: async ({ url, active }) => {
          if (this.shutdown.signal.aborted) return -1
          let shellTabId: string
          try {
            shellTabId = application
              .get('MainWindowService')
              .openBrowserTab(url, active === false ? { active: false } : undefined)
          } catch (error) {
            logger.debug('Failed to open extension tab via MainWindowService', { error, url })
            return -1
          }
          if (!shellTabId) return -1
          return await new Promise<number>((resolve) => {
            const existing = this.pendingExtensionTabWaiters.get(shellTabId)
            if (existing) {
              clearTimeout(existing.timer)
              existing.resolve(-1)
            }
            const timer = setTimeout(() => {
              this.pendingExtensionTabWaiters.delete(shellTabId)
              resolve(-1)
            }, 5000)
            this.pendingExtensionTabWaiters.set(shellTabId, { resolve, timer })
          })
        },
        closeTab: (tabId) => {
          return this.dispatchTabHostAction('close', tabId)
        },
        activateTab: (tabId) => {
          return this.dispatchTabHostAction('activate', tabId)
        }
      })
    )
    this.registerDisposable(
      this.extensions.subscribe(({ extensions, webviewId, cleanMode }) => {
        try {
          application.get('IpcApiService').broadcast('browser.extensions.updated', { extensions, webviewId, cleanMode })
        } catch {
          // Minimal unit-test containers may not register IpcApiService.
        }
      })
    )
    const promptWindows = new Map<string, string>()
    this.registerDisposable(
      this.permissions.attachSession(ordinary, {
        onPrompt: (prompt, guest) => {
          const hostWc = guest.hostWebContents
          if (!hostWc || hostWc.isDestroyed()) return false
          try {
            const windowId = application.get('WindowManager').getWindowIdByWebContents(hostWc)
            if (!windowId) return false
            promptWindows.set(prompt.requestId, windowId)
            application.get('IpcApiService').send(windowId, 'browser.permissions.prompt', prompt)
            return true
          } catch {
            promptWindows.delete(prompt.requestId)
            return false
          }
        },
        onPromptCleared: (info) => {
          const windowId = promptWindows.get(info.requestId)
          promptWindows.delete(info.requestId)
          if (!windowId) return
          try {
            application.get('IpcApiService').send(windowId, 'browser.permissions.prompt_cleared', info)
          } catch {
            // Host window or IpcApiService may already be tearing down.
          }
        }
      })
    )
    const passwordSavePromptWindows = new Map<string, string>()
    const autofillRequestWindows = new Map<string, string>()
    const sendToGuestHost = (
      guest: Electron.WebContents,
      key: string,
      trackingMap: Map<string, string>,
      channel: 'browser.passwords.save_prompt' | 'browser.passwords.autofill_suggestions',
      payload: unknown
    ) => {
      const hostWc = guest.hostWebContents
      if (!hostWc || hostWc.isDestroyed()) return false
      try {
        const windowId = application.get('WindowManager').getWindowIdByWebContents(hostWc)
        if (!windowId) return false
        trackingMap.set(key, windowId)
        application.get('IpcApiService').send(windowId, channel, payload as never)
        return true
      } catch {
        trackingMap.delete(key)
        return false
      }
    }
    const clearFromGuestHost = (
      key: string,
      trackingMap: Map<string, string>,
      channel: 'browser.passwords.save_prompt_cleared' | 'browser.passwords.autofill_suggestions_cleared',
      info: unknown
    ) => {
      const windowId = trackingMap.get(key)
      trackingMap.delete(key)
      if (!windowId) return
      try {
        application.get('IpcApiService').send(windowId, channel, info as never)
      } catch {
        // Host window or IpcApiService may already be tearing down.
      }
    }
    this.registerDisposable(
      this.passwords.attachSession(ordinary, {
        onSavePrompt: (prompt, guest) =>
          sendToGuestHost(guest, prompt.promptId, passwordSavePromptWindows, 'browser.passwords.save_prompt', prompt),
        onSavePromptCleared: (info) =>
          clearFromGuestHost(info.promptId, passwordSavePromptWindows, 'browser.passwords.save_prompt_cleared', info),
        onAutofillSuggestions: (request, guest) =>
          sendToGuestHost(
            guest,
            request.requestId,
            autofillRequestWindows,
            'browser.passwords.autofill_suggestions',
            request
          ),
        onAutofillSuggestionsCleared: (info) =>
          clearFromGuestHost(
            info.requestId,
            autofillRequestWindows,
            'browser.passwords.autofill_suggestions_cleared',
            info
          )
      })
    )
    const profiles = [
      ordinary,
      session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentDevPreview)),
      session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentHtmlArtifact))
    ]
    const track = (_event: Electron.Event | undefined, guest: Electron.WebContents) => {
      if (
        guest.isDestroyed() ||
        guest.getType() !== 'webview' ||
        !profiles.includes(guest.session) ||
        guests.has(guest)
      )
        return
      guest.setWindowOpenHandler((details) => {
        if (
          !this.agentBrowser.handlePopup(guest, details) &&
          !this.topicBrowser.handlePopup(guest, details) &&
          guest.session === ordinary &&
          !details.postBody
        ) {
          try {
            application.get('MainWindowService').openBrowserTab(sanitizeRemoteUrl(details.url, undefined, true))
          } catch (error) {
            logger.warn('Blocked unsupported browser popup', { error })
          }
        }
        return { action: 'deny' }
      })
      const captureFavicon = (url: string, candidates: string[], signal: AbortSignal) => {
        if (this.faviconCapture.signal.aborted) return
        const task = captureBrowserFavicon(
          guest,
          url,
          candidates,
          AbortSignal.any([signal, this.shutdown.signal, this.faviconCapture.signal])
        )
        this.faviconTasks.add(task)
        void task.finally(() => this.faviconTasks.delete(task))
      }
      const isOrdinary = guest.session === ordinary
      const releaseHistory = !isOrdinary
        ? () => {}
        : this.history.isNativeActive
          ? trackFaviconsOnly(guest, captureFavicon)
          : trackBrowserHistory(guest, true, captureFavicon)
      const syncExtensionTabUrl = (url: string) => {
        if (!isOrdinary) return
        if (url.startsWith('chrome-extension://')) {
          this.extensions.unregisterGuestTab(guest)
        } else {
          this.ordinaryGuests.set(guest.id, guest)
          this.extensions.registerGuestTab(guest, undefined, url)
        }
      }
      const syncExtensionTab = (_event: Electron.Event, url: string, _isInPlace: boolean, isMainFrame: boolean) => {
        if (!isMainFrame) return
        syncExtensionTabUrl(url)
      }
      const syncExtensionTabNavigated = (_event: Electron.Event, url: string) => {
        syncExtensionTabUrl(url)
      }
      if (isOrdinary) {
        this.ordinaryGuests.set(guest.id, guest)
        if (!guest.getURL().startsWith('chrome-extension://')) {
          this.extensions.registerGuestTab(guest)
        }
        guest.on('did-start-navigation', syncExtensionTab)
        guest.on('did-navigate', syncExtensionTabNavigated)
      }
      const releasePasswords = isOrdinary ? this.passwords.trackGuest(guest) : () => {}
      const releaseSecurity = subscribeWebContentsSecurityState(guest, (state) => {
        const hostWc = guest.hostWebContents
        if (!hostWc || hostWc.isDestroyed()) return
        try {
          const windowId = application.get('WindowManager').getWindowIdByWebContents(hostWc)
          if (windowId) {
            application.get('IpcApiService').send(windowId, 'browser.security.state', {
              webviewId: guest.id,
              state: toBrowserSecurityStateDto(state)
            })
          }
        } catch {
          // Minimal unit-test containers may not register WindowManager/IpcApiService.
        }
      })
      const dispose = () => {
        if (!guest.isDestroyed()) guest.setWindowOpenHandler(() => ({ action: 'deny' }))
        if (isOrdinary) {
          this.ordinaryGuests.delete(guest.id)
          this.shellTabOwners.delete(guest.id)
          if (!guest.isDestroyed()) {
            guest.removeListener('did-start-navigation', syncExtensionTab)
            guest.removeListener('did-navigate', syncExtensionTabNavigated)
          }
          this.extensions.unregisterGuestTab(guest)
        }
        releaseHistory()
        releasePasswords()
        releaseSecurity()
        guest.removeListener('destroyed', dispose)
        guests.delete(guest)
      }
      guests.set(guest, dispose)
      guest.once('destroyed', dispose)
    }
    for (const guest of webContents.getAllWebContents()) track(undefined, guest)
    app.on('web-contents-created', track)
    this.registerDisposable(() => {
      app.removeListener('web-contents-created', track)
      for (const dispose of guests.values()) dispose()
    })
    this.registerInterval(() => this.sweep(), 60_000)
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('app.browser.agent_control.enabled', (enabled) => {
        if (!enabled)
          for (const server of this.agentServers)
            void server.close().catch((error) => logger.warn('Failed to release browser control', { error }))
      })
    )
  }

  async createMcpEndpoint() {
    this.assertServing()
    const server = new BrowserServer(this, () => this.servers.delete(server))
    this.servers.add(server)
    return { createServer: () => server.createServer(), close: () => server.close() }
  }

  createControl(owner: { kind: 'agent' | 'topic'; sessionId: string; ownerId: string }): BrowserControlSession {
    this.assertServing()
    const context = { sessionId: owner.sessionId, ownerId: owner.ownerId }
    const controller =
      owner.kind === 'agent'
        ? new AgentBrowserController(this, this.agentBrowser, { agentId: owner.ownerId, sessionId: owner.sessionId })
        : new SessionBrowserController(this, {
            assertAvailable: () => this.assertTopicAvailable(owner.sessionId, owner.ownerId),
            get: (tabId) => this.topicBrowser.get(context, tabId),
            list: () => this.topicBrowser.list(context),
            focusInput: (target, options) => this.topicBrowser.focusInput(context, target, options),
            ensureGuest: (signal, url, options) => this.topicBrowser.ensureGuest(context, signal, url, options),
            reveal: (target) =>
              application.get('IpcApiService').send(target.windowId, 'browser.pane.open_requested', {
                scope: 'topic',
                sessionId: owner.sessionId,
                pageId: target.pageId
              })
          })
    const control = new BrowserControlSession(() => {
      this.servers.delete(control)
      this.agentServers.delete(control)
    }, controller)
    this.servers.add(control)
    this.agentServers.add(control)
    return control
  }

  private assertServing(): void {
    if (this.state === LifecycleState.Stopping || this.isStopped || this.isDestroyed)
      throw new BrowserSessionError('debugger_unavailable')
  }

  private assertTopicAvailable(topicId: string, assistantId: string): void {
    if (this.shutdown.signal.aborted || !application.get('PreferenceService').get('app.browser.agent_control.enabled'))
      throw new BrowserSessionError('not_allowed')
    try {
      if (
        topicService.getById(topicId).assistantId !== assistantId ||
        assistantDataService.getById(assistantId).settings.enableBrowser === false
      )
        throw new BrowserSessionError('not_allowed')
    } catch (error) {
      if (isDataApiNotFoundError(error)) throw new BrowserSessionError('not_allowed')
      throw error
    }
  }

  async listImportSources() {
    return (await listBrowserProfiles()).map(({ id, browser, profile, displayName, account, history, cookies }) => ({
      id,
      browser,
      profile,
      displayName,
      account,
      history,
      cookies
    }))
  }

  async pickAndImport(options: BrowserImportOptions, window: BrowserWindow) {
    let file: string | undefined
    if (!options.sourceId) {
      const picked = await dialog.showOpenDialog(window, {
        properties: ['openFile'],
        filters: [{ name: 'JSON / Netscape cookies', extensions: ['json', 'txt'] }]
      })
      if (picked.canceled || !picked.filePaths[0]) return { ...emptyImportResult(), cancelled: true }
      file = picked.filePaths[0]
    }
    return this.runImport(options, file)
  }

  runImport(options: BrowserImportOptions, file?: string): Promise<BrowserImportResult> {
    return this.runDataOperation(() =>
      importBrowserData(options, file, AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000)]))
    )
  }

  clearData(kind: 'site_data' | 'cache' | 'history'): Promise<void> {
    return this.runDataOperation(async () => {
      const profile = session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentBrowser))
      if (kind !== 'site_data') {
        this.faviconCapture.abort()
        try {
          await Promise.allSettled(this.faviconTasks)
          if (kind === 'cache') {
            await profile.clearData({ dataTypes: ['cache'], avoidClosingConnections: true })
            await profile.clearCodeCaches({})
          } else {
            await this.history.clear()
          }
          clearBrowserFavicons()
        } finally {
          this.faviconCapture = new AbortController()
        }
      } else {
        await profile.clearStorageData()
        await profile.cookies.flushStore()
        profile.flushStorageData()
        this.permissions.clearAll()
      }
    })
  }

  private async runDataOperation<T>(run: () => Promise<T>): Promise<T> {
    this.shutdown.signal.throwIfAborted()
    if (this.dataOperation) throw new BrowserSessionError('not_allowed')
    const operation = run()
    this.dataOperation = operation
    try {
      return await operation
    } finally {
      this.dataOperation = undefined
    }
  }

  closeGuest(guest: Electron.WebContents): void {
    this.remove(guest.id, true)
  }

  async acquire(guest: Electron.WebContents, owner: string, ownership: SessionOwnership): Promise<GuestSession> {
    while (true) {
      if (this.state === LifecycleState.Stopping || this.isStopped || this.isDestroyed || guest.isDestroyed())
        throw new BrowserSessionError('debugger_unavailable')
      const cleanup = this.guestCleanup.get(guest.id)
      if (!cleanup) break
      await cleanup
    }
    const existing = this.sessions.get(guest.id)
    if (existing) {
      if (existing.ownership.ownership !== ownership.ownership) throw new BrowserSessionError('not_allowed')
      existing.owners.set(owner, (existing.owners.get(owner) ?? 0) + 1)
      existing.session.lastActive = Date.now()
      return existing.session
    }
    if (ownership.ownership === 'managed') {
      this.makeRoom(owner)
    }
    const session = new GuestSession(guest, ownership.ownership)
    const onDestroyed = () => this.remove(guest.id, false)
    this.sessions.set(guest.id, { session, owners: new Map([[owner, 1]]), creator: owner, ownership, onDestroyed })
    guest.once('destroyed', onDestroyed)
    return session
  }

  get(webContentsId: number): GuestSession | undefined {
    return this.sessions.get(webContentsId)?.session
  }

  getSecurityState(webContentsId: number) {
    const guest = webContents.fromId(webContentsId)
    if (!guest || guest.isDestroyed()) return null
    return toBrowserSecurityStateDto(getWebContentsSecurityState(guest))
  }

  showCertificateViewer(webContentsId: number): boolean {
    const guest = webContents.fromId(webContentsId)
    if (!guest || guest.isDestroyed()) return false
    return showWebContentsCertificateViewer(guest)
  }

  async getSiteData(webContentsId: number): Promise<BrowserSiteDataSummary | null> {
    const guest = webContents.fromId(webContentsId)
    if (!guest || guest.isDestroyed()) return null
    let parsed: URL
    try {
      parsed = new URL(guest.getURL())
    } catch {
      return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null

    const raw = await guest.session.cookies.get({ url: parsed.href })
    const cookies = [...raw]
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 100)
      .map((cookie) => ({
        name: cookie.name,
        domain: cookie.domain ?? parsed.hostname,
        path: cookie.path ?? '/',
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
        session: Boolean(cookie.session),
        ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {})
      }))
    return {
      origin: parsed.origin,
      cookieCount: raw.length,
      cookies
    }
  }

  async clearSiteData(webContentsId: number): Promise<{ cleared: boolean; origin: string | null }> {
    const guest = webContents.fromId(webContentsId)
    if (!guest || guest.isDestroyed()) return { cleared: false, origin: null }
    let parsed: URL
    try {
      parsed = new URL(guest.getURL())
    } catch {
      return { cleared: false, origin: null }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { cleared: false, origin: null }

    await guest.session.clearStorageData({ origin: parsed.origin })
    const remaining = await guest.session.cookies.get({ url: parsed.href })
    await Promise.all(
      remaining.map((cookie) => {
        const domain = (cookie.domain ?? parsed.hostname).replace(/^\./, '')
        const cookieUrl = `${cookie.secure ? 'https' : 'http'}://${domain}${cookie.path ?? '/'}`
        return guest.session.cookies.remove(cookieUrl, cookie.name).catch(() => {})
      })
    )
    await guest.session.cookies.flushStore()
    guest.session.flushStorageData()
    return { cleared: true, origin: parsed.origin }
  }

  listDownloads(webContentsId?: number) {
    return this.downloads.listDownloads(webContentsId)
  }

  cancelDownload(downloadId: string): boolean {
    return this.downloads.cancelDownload(downloadId)
  }

  openDownload(downloadId: string): Promise<boolean> {
    return this.downloads.openDownload(downloadId)
  }

  showDownloadInFolder(downloadId: string): boolean {
    return this.downloads.showDownloadInFolder(downloadId)
  }

  clearCompletedDownloads(): number {
    return this.downloads.clearCompletedDownloads()
  }

  private isAgentBrowserGuest(guest: Electron.WebContents): boolean {
    try {
      return guest.session === session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentBrowser))
    } catch {
      return false
    }
  }

  private emitPendingDownloadApprovals(windowId: string): void {
    try {
      application.get('IpcApiService').send(windowId, 'browser.downloads.approvals_changed', {
        approvals: this.listPendingDownloadApprovals(windowId)
      })
    } catch {
      // Minimal unit-test containers or closing windows may lack IpcApiService.
    }
  }

  private async requestDownloadApproval(req: DownloadApprovalRequest): Promise<boolean> {
    if (this.shutdown.signal.aborted) return false
    const guest = req.webContentsId !== undefined ? webContents.fromId(req.webContentsId) : undefined
    if (!guest || guest.isDestroyed()) return false

    const claim = this.guestClaims.get(guest)
    let windowId = claim?.windowId
    if (!windowId && guest.hostWebContents && !guest.hostWebContents.isDestroyed()) {
      try {
        windowId = application.get('WindowManager').getWindowIdByWebContents(guest.hostWebContents) ?? undefined
      } catch {
        windowId = undefined
      }
    }
    if (!windowId) return false

    const approvalId = randomUUID()
    const cancel = new AbortController()
    const timeoutSignal = AbortSignal.timeout(60_000)
    const signals = [this.shutdown.signal, cancel.signal, timeoutSignal]
    if (req.signal) signals.push(req.signal)
    if (claim?.abort.signal) signals.push(claim.abort.signal)
    const combinedSignal = AbortSignal.any(signals)

    const onDestroyed = () => cancel.abort()
    if (typeof guest.once === 'function') guest.once('destroyed', onDestroyed)

    const request: BrowserDownloadApprovalRequest = {
      approvalId,
      url: req.url,
      filename: req.filename,
      mimeType: req.mimeType,
      totalBytes: Math.max(0, req.totalBytes),
      ...(req.sourceUrl ? { sourceUrl: req.sourceUrl } : {}),
      reason: req.reason,
      ...(req.webContentsId !== undefined ? { webContentsId: req.webContentsId } : {})
    }

    const decision = Promise.withResolvers<DispatchDecision>()
    this.pendingDownloadApprovals.set(approvalId, { request, windowId, cancel })
    const registered = toolApprovalRegistry.register({
      approvalId,
      sessionId: claim?.sessionId ?? `browser-download:${guest.id}`,
      toolCallId: approvalId,
      toolName: 'browser_download',
      originalInput: {
        url: req.url,
        filename: req.filename,
        mimeType: req.mimeType,
        totalBytes: req.totalBytes,
        sourceUrl: req.sourceUrl,
        reason: req.reason
      },
      presentation: 'application',
      signal: combinedSignal,
      resolve: decision.resolve
    })

    if (!registered) {
      this.pendingDownloadApprovals.delete(approvalId)
      if (typeof guest.removeListener === 'function') guest.removeListener('destroyed', onDestroyed)
      return false
    }

    this.emitPendingDownloadApprovals(windowId)
    try {
      const answer = await decision.promise
      return Boolean(answer.approved)
    } finally {
      this.pendingDownloadApprovals.delete(approvalId)
      if (typeof guest.removeListener === 'function') guest.removeListener('destroyed', onDestroyed)
      this.emitPendingDownloadApprovals(windowId)
    }
  }

  listPendingDownloadApprovals(windowId: string | null): BrowserDownloadApprovalRequest[] {
    if (!windowId) return []
    return [...this.pendingDownloadApprovals.values()]
      .filter((entry) => entry.windowId === windowId)
      .map((entry) => entry.request)
  }

  respondToDownloadApproval(approvalId: string, approved: boolean, senderWindowId: string | null): boolean {
    const pending = this.pendingDownloadApprovals.get(approvalId)
    if (!pending || pending.windowId !== senderWindowId || pending.cancel.signal.aborted) return false
    return Boolean(toolApprovalRegistry.dispatch(approvalId, { approved }))
  }

  private emitPendingCredentialApprovals(windowId: string): void {
    try {
      application.get('IpcApiService').send(windowId, 'browser.passwords.approvals_changed', {
        approvals: this.listPendingCredentialApprovals(windowId)
      })
    } catch {
      // Minimal unit-test containers or closing windows may lack IpcApiService.
    }
  }

  async requestCredentialFillApproval(req: {
    webContentsId?: number
    origin: string
    credentialId: string
    username?: string
    signal?: AbortSignal
  }): Promise<boolean> {
    if (this.shutdown.signal.aborted) return false
    const guest =
      req.webContentsId !== undefined
        ? (this.ordinaryGuests.get(req.webContentsId) ?? webContents.fromId(req.webContentsId))
        : undefined
    if (!guest || guest.isDestroyed()) return false

    const claim = this.guestClaims.get(guest)
    let windowId = claim?.windowId ?? this.shellTabOwners.get(guest.id)?.windowId
    if (!windowId && guest.hostWebContents && !guest.hostWebContents.isDestroyed()) {
      try {
        windowId = application.get('WindowManager').getWindowIdByWebContents(guest.hostWebContents) ?? undefined
      } catch {
        windowId = undefined
      }
    }
    if (!windowId) return false

    const approvalId = randomUUID()
    const cancel = new AbortController()
    const timeoutSignal = AbortSignal.timeout(60_000)
    const signals = [this.shutdown.signal, cancel.signal, timeoutSignal]
    if (req.signal) signals.push(req.signal)
    if (claim?.abort.signal) signals.push(claim.abort.signal)
    const combinedSignal = AbortSignal.any(signals)

    const onDestroyed = () => cancel.abort()
    if (typeof guest.once === 'function') guest.once('destroyed', onDestroyed)

    const request: BrowserCredentialApprovalRequest = {
      approvalId,
      webviewId: guest.id,
      origin: req.origin,
      ...(req.username ? { username: req.username } : {}),
      credentialId: req.credentialId
    }

    const decision = Promise.withResolvers<DispatchDecision>()
    this.pendingCredentialApprovals.set(approvalId, { request, windowId, cancel })
    const registered = toolApprovalRegistry.register({
      approvalId,
      sessionId: claim?.sessionId ?? `browser-credential:${guest.id}`,
      toolCallId: approvalId,
      toolName: 'fill_credential',
      originalInput: {
        origin: req.origin,
        credentialId: req.credentialId,
        ...(req.username ? { username: req.username } : {})
      },
      presentation: 'application',
      signal: combinedSignal,
      resolve: decision.resolve
    })

    if (!registered) {
      this.pendingCredentialApprovals.delete(approvalId)
      if (typeof guest.removeListener === 'function') guest.removeListener('destroyed', onDestroyed)
      return false
    }

    this.emitPendingCredentialApprovals(windowId)
    try {
      const answer = await decision.promise
      return Boolean(answer.approved)
    } finally {
      this.pendingCredentialApprovals.delete(approvalId)
      if (typeof guest.removeListener === 'function') guest.removeListener('destroyed', onDestroyed)
      this.emitPendingCredentialApprovals(windowId)
    }
  }

  listPendingCredentialApprovals(windowId: string | null): BrowserCredentialApprovalRequest[] {
    if (!windowId) return []
    return [...this.pendingCredentialApprovals.values()]
      .filter((entry) => entry.windowId === windowId)
      .map((entry) => entry.request)
  }

  respondToCredentialApproval(approvalId: string, approved: boolean, senderWindowId: string | null): boolean {
    const pending = this.pendingCredentialApprovals.get(approvalId)
    if (!pending || pending.windowId !== senderWindowId || pending.cancel.signal.aborted) return false
    return Boolean(toolApprovalRegistry.dispatch(approvalId, { approved }))
  }

  getSitePermissions(webContentsId: number): BrowserSitePermissionsSummary | null {
    const guest = webContents.fromId(webContentsId)
    if (!guest || guest.isDestroyed() || !this.isAgentBrowserGuest(guest)) return null
    return this.permissions.getPermissions(guest.getURL())
  }

  setSitePermission(
    webContentsId: number,
    permission: BrowserSitePermissionKey,
    decision: BrowserSitePermissionDecision
  ): BrowserSitePermissionsSummary | null {
    const guest = webContents.fromId(webContentsId)
    if (!guest || guest.isDestroyed() || !this.isAgentBrowserGuest(guest)) return null
    return this.permissions.setPermission(guest.getURL(), permission, decision)
  }

  resetSitePermissions(webContentsId: number): BrowserSitePermissionsSummary | null {
    const guest = webContents.fromId(webContentsId)
    if (!guest || guest.isDestroyed() || !this.isAgentBrowserGuest(guest)) return null
    return this.permissions.resetPermissions(guest.getURL())
  }

  respondToPermissionPrompt(requestId: string, decision: 'allow' | 'block' | 'dismiss'): boolean {
    return this.permissions.respondToPrompt(requestId, decision)
  }

  getPendingPermissionPrompts(webviewId: number) {
    const guest = webContents.fromId(webviewId)
    if (!guest || guest.isDestroyed() || !this.isAgentBrowserGuest(guest)) return []
    return this.permissions.getPendingPrompts(webviewId)
  }

  autocompleteHistory(prefix: string, limit?: number) {
    return this.history.autocomplete(prefix, limit)
  }

  searchHistory(options: { query?: string; limit?: number; startTime?: number; endTime?: number }) {
    return this.history.search(options)
  }

  listExtensions(webviewId?: number) {
    return this.extensions.list(webviewId)
  }

  installUnpackedExtension(dirPath: string) {
    return this.extensions.installUnpacked(dirPath)
  }

  installCrxExtension(crxPath: string) {
    return this.extensions.installCrx(crxPath)
  }

  pickAndInstallUnpackedExtension(parentWindow: BrowserWindow) {
    return this.extensions.pickAndInstallUnpacked(parentWindow)
  }

  pickAndInstallCrxExtension(parentWindow: BrowserWindow) {
    return this.extensions.pickAndInstallCrx(parentWindow)
  }

  setExtensionEnabled(extensionId: string, enabled: boolean) {
    return this.extensions.setEnabled(extensionId, enabled)
  }

  removeExtension(extensionId: string) {
    return this.extensions.remove(extensionId)
  }

  triggerExtensionAction(extensionId: string, webviewId: number) {
    return this.extensions.triggerAction(extensionId, webviewId)
  }

  setExtensionCleanMode(active: boolean) {
    return this.extensions.setCleanMode(active)
  }

  registerExtensionShellTab(shellTabId: string, webviewId: number, senderWindowId?: string | null): void {
    const guest = this.ordinaryGuests.get(webviewId) ?? webContents.fromId(webviewId)
    if (!guest || guest.isDestroyed()) return
    const resolvedWindowId =
      senderWindowId ??
      (guest.hostWebContents && !guest.hostWebContents.isDestroyed()
        ? application.get('WindowManager').getWindowIdByWebContents(guest.hostWebContents)
        : undefined)
    if (resolvedWindowId) {
      this.shellTabOwners.set(webviewId, { shellTabId, windowId: resolvedWindowId })
    }
    const waiter = this.pendingExtensionTabWaiters.get(shellTabId)
    if (waiter) {
      this.pendingExtensionTabWaiters.delete(shellTabId)
      clearTimeout(waiter.timer)
      waiter.resolve(webviewId > 0 ? webviewId : -1)
    }
  }

  private dispatchTabHostAction(action: 'close' | 'activate', tabId: number): boolean {
    const guest = this.ordinaryGuests.get(tabId)
    if (!guest || guest.isDestroyed()) return false
    const shellOwner = this.shellTabOwners.get(tabId)
    const claim = this.guestClaims.get(guest)
    if (!shellOwner && !claim) return false

    const targetWindowId = shellOwner?.windowId ?? claim?.windowId
    if (!targetWindowId) return false

    if (action === 'activate') {
      guest.focus()
      this.extensions.setActiveTab(tabId)
    }
    try {
      application.get('IpcApiService').send(targetWindowId, 'browser.tab.action', {
        action,
        webviewId: tabId,
        ...(shellOwner ? { shellTabId: shellOwner.shellTabId } : {}),
        ...(claim
          ? {
              sessionId: claim.sessionId,
              scope:
                this.agentBrowser.get({ ownerId: claim.ownerId, sessionId: claim.sessionId }, claim.tabId)?.guest ===
                guest
                  ? 'agent'
                  : 'topic',
              pageId: claim.pageId
            }
          : {})
      })
      return true
    } catch {
      return false
    }
  }

  setActiveExtensionTab(webviewId: number, index?: number) {
    this.extensions.setActiveTab(webviewId, index)
  }

  isAllowedExtensionPopupUrl(url: string): boolean {
    return this.extensions.isAllowedExtensionPopupUrl(url)
  }

  listPasswords(origin?: string) {
    return this.passwords.listSummaries(origin)
  }

  savePassword(entry: { origin: string; username: string; password: string; displayName?: string }) {
    return this.passwords.saveCredential(entry)
  }

  removePassword(id: string) {
    return this.passwords.removeCredential(id)
  }

  revealPasswordSecret(id: string) {
    return this.passwords.revealSecret(id, 'reveal a saved browser password')
  }

  generatePassword(length?: number) {
    return this.passwords.generatePassword(length)
  }

  async importPasswordsCsv(csvPath: string) {
    const content = await readFile(csvPath, 'utf8')
    return this.passwords.parseAndImportCsv(content)
  }

  async pickAndImportPasswordsCsv(parentWindow: BrowserWindow) {
    const picked = await dialog.showOpenDialog(parentWindow, {
      properties: ['openFile'],
      filters: [{ name: 'CSV Passwords', extensions: ['csv'] }]
    })
    if (picked.canceled || !picked.filePaths[0]) {
      return { cancelled: true, imported: 0, skipped: 0, failed: 0 }
    }
    return this.importPasswordsCsv(picked.filePaths[0])
  }

  respondToPasswordSavePrompt(promptId: string, action: 'accept' | 'reject' | 'never'): boolean {
    return this.passwords.respondToSavePrompt(promptId, action)
  }

  respondToPasswordAutofill(requestId: string, action: 'select' | 'dismiss', itemId?: string): boolean {
    return this.passwords.respondToAutofillSuggestion(requestId, action, itemId)
  }

  release(guest: Electron.WebContents, owner: string): void {
    const entry = this.sessions.get(guest.id)
    const count = entry?.owners.get(owner)
    if (!entry || !count) return
    if (count === 1) entry.owners.delete(owner)
    else entry.owners.set(owner, count - 1)
    if (!entry.owners.size && entry.ownership.ownership === 'borrowed') this.remove(guest.id, false)
  }

  endTurn(owner: string): void {
    for (const [id, entry] of this.sessions) {
      if (entry.ownership.ownership !== 'managed' || entry.creator !== owner) continue
      if (entry.session.retention === 'temporary' && !entry.session.busy) this.remove(id, true)
      else entry.session.retention = 'temporary'
    }
  }

  private makeRoom(owner: string): void {
    const managed = [...this.sessions.values()].filter((entry) => entry.ownership.ownership === 'managed')
    const own = managed.filter((entry) => entry.creator === owner)
    const candidates = own.length >= MAX_GUESTS_PER_OWNER ? own : managed.length >= MAX_GUESTS_GLOBAL ? managed : []
    if (!candidates.length) return
    const candidate = candidates
      .filter(
        (entry) =>
          !entry.session.busy &&
          entry.session.retention !== 'deliverable' &&
          (own.length < MAX_GUESTS_PER_OWNER || entry.session.retention === 'temporary')
      )
      .sort(
        (a, b) =>
          Number(a.session.retention === 'handoff') - Number(b.session.retention === 'handoff') ||
          a.session.lastActive - b.session.lastActive
      )[0]
    if (!candidate) throw new BrowserSessionError('budget_exceeded')
    this.remove(candidate.session.guest.id, true)
  }

  private sweep(): void {
    for (const [id, entry] of this.sessions) {
      if (
        entry.ownership.ownership === 'managed' &&
        entry.session.retention === 'temporary' &&
        !entry.session.busy &&
        Date.now() - entry.session.lastActive >= TEMPORARY_IDLE_MS
      )
        this.remove(id, true)
    }
  }

  private remove(id: number, close: boolean): void {
    const entry = this.sessions.get(id)
    if (!entry) return
    this.sessions.delete(id)
    entry.session.guest.removeListener('destroyed', entry.onDestroyed)
    entry.session.dispose()
    const cleanup = entry.session.settleWebTools().finally(() => this.guestCleanup.delete(id))
    this.guestCleanup.set(id, cleanup)
    if (close && entry.ownership.ownership === 'managed' && !entry.session.guest.isDestroyed()) {
      try {
        entry.ownership.close()
      } catch (error) {
        logger.warn('Failed to close managed browser tab', { error })
      }
    }
  }

  protected async onStop(): Promise<void> {
    this.shutdown.abort()
    for (const waiter of this.pendingExtensionTabWaiters.values()) {
      clearTimeout(waiter.timer)
      waiter.resolve(-1)
    }
    this.pendingExtensionTabWaiters.clear()
    this.shellTabOwners.clear()
    for (const pending of this.pendingDownloadApprovals.values()) {
      pending.cancel.abort()
    }
    this.pendingDownloadApprovals.clear()
    for (const pending of this.pendingCredentialApprovals.values()) {
      pending.cancel.abort()
    }
    this.pendingCredentialApprovals.clear()
    await Promise.allSettled([...this.faviconTasks, ...(this.dataOperation ? [this.dataOperation] : [])])
    const results = await Promise.allSettled([...this.servers].map((server) => server.close()))
    this.servers.clear()
    this.agentServers.clear()
    this.agentBrowser.clear()
    this.topicBrowser.clear()
    for (const id of this.sessions.keys()) this.remove(id, true)
    await Promise.all(this.guestCleanup.values())
    const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    if (errors.length) {
      logger.warn('Browser server shutdown failed', { errors })
      throw new AggregateError(errors, 'Failed to stop browser sessions')
    }
  }

  protected onDestroy(): void {
    this.agentBrowser.dispose()
    this.topicBrowser.dispose()
  }
}
