import { randomUUID } from 'node:crypto'

import { type BrowserWindow, type Rectangle, screen, session, type WebContents, webContents } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'
import { WindowType } from '@main/core/window/types'
import { isAllowedAgentDevPreviewEntryUrl, isAllowedAgentHtmlArtifactEntryUrl } from '@main/utils/agentWebviewRequest'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { BrowserEventSchemas } from '@shared/ipc/schemas/browser'
import type { InputFor, OutputFor, WindowId } from '@shared/ipc/types'
import type { BrowserPopoutSecurityProfile, SubWindowBrowserPopoutData } from '@shared/types/subWindow'
import { normalizeBrowserEntryUrl, normalizeBrowserUrl } from '@shared/utils/browserUrl'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { normalizePopoutBounds, recordPopoutDisplayBounds, resolvePopoutRestoreBounds } from './browserPopoutBounds'
import { BrowserSessionError } from './session/BrowserSessionError'

const logger = loggerService.withContext('BrowserPopoutManager')
const BOUNDS_KEY = 'browser.popout.bounds'
const profiles = [
  WebviewSecurityProfile.AgentBrowser,
  WebviewSecurityProfile.AgentDevPreview,
  WebviewSecurityProfile.AgentHtmlArtifact
] as const

type OpenInput = InputFor<'browser.popout.open'>
type ShareResult = OutputFor<'browser.popout.share'>
type SharePayload = BrowserEventSchemas['browser.popout.shared']['payload']

interface BrowserPopoutRecord extends SubWindowBrowserPopoutData {
  sourceWindowId: WindowId
  url: string
  title?: string
  lastNormalBounds: Rectangle
  lastDisplayId: string
  isMaximized: boolean
  guest?: WebContents
  untrackGuest?: () => void
  untrackWindow?: () => void
  redockIntent?: { focusSource: boolean }
}

function resolveEntryUrl(url: string, profile: BrowserPopoutSecurityProfile): string {
  if (url === 'about:blank') return url
  if (profile === WebviewSecurityProfile.AgentHtmlArtifact && isAllowedAgentHtmlArtifactEntryUrl(url)) {
    return normalizeBrowserEntryUrl(url)
  }
  if (
    profile === WebviewSecurityProfile.AgentBrowser ||
    (profile === WebviewSecurityProfile.AgentDevPreview && isAllowedAgentDevPreviewEntryUrl(url))
  ) {
    return normalizeBrowserUrl(url)
  }
  throw new BrowserSessionError('not_allowed')
}

export class BrowserPopoutManager {
  private readonly records = new Map<WindowId, BrowserPopoutRecord>()

  constructor(private readonly validateSource: (input: OpenInput, windowId: WindowId, guest?: WebContents) => void) {}

  init() {
    return application.get('WindowManager').onWindowDestroyed(({ id }) => this.completeRedock(id))
  }

  dispose(): void {
    // Shutdown may stop services before WindowManager destroys its remaining windows.
    for (const record of this.records.values()) {
      if (application.isQuitting) this.saveBounds(record)
      record.untrackWindow?.()
      record.untrackGuest?.()
    }
    this.records.clear()
  }

  open(input: OpenInput, senderId: WindowId | null): OutputFor<'browser.popout.open'> {
    const wm = application.get('WindowManager')
    const sourceWindow = senderId ? wm.getWindow(senderId) : undefined
    const sourceType = senderId ? wm.getWindowType(senderId) : undefined
    if (
      !senderId ||
      !sourceWindow ||
      sourceWindow.isDestroyed() ||
      (sourceType !== WindowType.Main && sourceType !== WindowType.SubWindow) ||
      this.isPopoutWindow(senderId)
    ) {
      throw new BrowserSessionError('not_allowed')
    }

    for (const [windowId, record] of this.records) {
      if (
        record.sourceWindowId === senderId &&
        record.scope === input.scope &&
        record.sessionId === input.sessionId &&
        record.pageId === input.pageId
      ) {
        const window = wm.getWindow(windowId)
        if (window && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore()
          window.show()
          window.focus()
          return { windowId, reused: true }
        }
      }
    }

    const { scope, sessionId, pageId, securityProfile, previewKey, webviewId } = input
    const guest = webviewId === undefined ? undefined : webContents.fromId(webviewId)
    if (
      webviewId !== undefined &&
      (!guest ||
        guest.isDestroyed() ||
        guest.getType() !== 'webview' ||
        guest.hostWebContents !== sourceWindow.webContents ||
        guest.session !== session.fromPartition(getWebviewPartition(securityProfile)))
    ) {
      throw new BrowserSessionError('not_allowed')
    }
    this.validateSource(input, senderId, guest)

    const requestedUrl = resolveEntryUrl(input.url, securityProfile)
    const guestUrl = guest?.getURL()
    const url = guestUrl && guestUrl !== 'about:blank' ? resolveEntryUrl(guestUrl, securityProfile) : requestedUrl
    const title = (guestUrl === url ? guest?.getTitle().slice(0, 512) : undefined) || input.title
    const sourceBounds = normalizePopoutBounds(sourceWindow.getBounds())
    const sourceDisplay = sourceBounds ? screen.getDisplayMatching(sourceBounds) : screen.getPrimaryDisplay()
    const restored = resolvePopoutRestoreBounds(
      application.get('CacheService').getPersist(BOUNDS_KEY),
      screen.getAllDisplays(),
      sourceDisplay
    )
    const browserPopout = { scope, sessionId, pageId, securityProfile, previewKey }
    const record: BrowserPopoutRecord = {
      ...browserPopout,
      sourceWindowId: senderId,
      url,
      title,
      lastNormalBounds: restored.bounds,
      lastDisplayId: restored.displayId,
      isMaximized: false
    }

    let openedWindowId: WindowId | undefined
    try {
      const windowId = application.get('SubWindowService').createWindow({
        id: randomUUID(),
        type: 'route',
        url: `/app/browser?${new URLSearchParams({ url })}`,
        title,
        browserPopout,
        beforeShow: (window, id) => {
          openedWindowId = id
          application.get('MainWindowService').attachBrowserWebviewSecurityProfiles(window)
          window.setBounds(restored.bounds)
          // Electron can round the first placement using the previous screen's DPI.
          if (isWin) window.setBounds(restored.bounds)
          this.records.set(id, record)
          this.trackWindow(window, record)
        },
        afterShow: (window) => {
          if (restored.isMaximized) window.maximize()
        }
      })
      if (!this.records.has(windowId)) throw new BrowserSessionError('not_found')
      return { windowId, reused: false }
    } catch (error) {
      if (openedWindowId) {
        this.records.delete(openedWindowId)
        record.untrackWindow?.()
        record.untrackGuest?.()
        wm.close(openedWindowId)
      }
      throw error
    }
  }

  redock(senderId: WindowId | null, focusSource: boolean): void {
    const record = senderId ? this.records.get(senderId) : undefined
    if (!senderId || !record) throw new BrowserSessionError('not_allowed')
    record.redockIntent = { focusSource }
    application.get('WindowManager').close(senderId)
  }

  isPopoutWindow(windowId: WindowId): boolean {
    return this.records.has(windowId)
  }

  resolveCaptureOrigin(windowId: WindowId): { windowId: WindowId; conversationKey: string } | undefined {
    const record = this.records.get(windowId)
    if (!record) return undefined
    return { windowId: record.sourceWindowId, conversationKey: this.conversationKey(record) }
  }

  getSelectionContext(guest: WebContents): { enabled: boolean } | undefined {
    const record = this.getGuestRecord(guest)
    return record && { enabled: this.hasMatchingTarget(record) }
  }

  shareSelection(guest: WebContents, selectionText: string): void {
    const text = selectionText.trim()
    const record = text && this.getGuestRecord(guest)
    if (record && this.hasMatchingTarget(record)) this.sendShared(record, { kind: 'quote', text })
  }

  async share(senderId: WindowId | null, input: InputFor<'browser.popout.share'>): Promise<ShareResult> {
    const record = senderId ? this.records.get(senderId) : undefined
    if (!senderId || !record) throw new BrowserSessionError('not_allowed')
    if (input.kind === 'screenshot' && !application.get('PreferenceService').get('feature.screenshot.enabled')) {
      return { status: 'unavailable', reason: 'screenshot_disabled' }
    }
    if (!this.hasMatchingTarget(record)) return { status: 'unavailable', reason: 'target_unavailable' }
    if (input.kind === 'annotation') {
      this.sendShared(record, input)
      return { status: 'delivered' }
    }

    const guest = record.guest
    if (!guest || guest.isDestroyed() || !guest.getURL()) return { status: 'unavailable', reason: 'guest_unavailable' }
    let pngBytes: Buffer
    try {
      const image = await guest.capturePage()
      if (this.records.get(senderId)?.guest !== guest || guest.isDestroyed() || image.isEmpty()) {
        return { status: 'unavailable', reason: 'guest_unavailable' }
      }
      pngBytes = image.toPNG()
    } catch (error) {
      logger.debug('Could not capture browser pop-out', { error })
      return { status: 'unavailable', reason: 'guest_unavailable' }
    }
    try {
      const delivered = await application
        .get('ScreenshotChatService')
        .deliverPngToTarget(record.sourceWindowId, this.conversationKey(record), pngBytes, '', {
          focusTargetWindow: false
        })
      if (delivered) return { status: 'delivered' }
    } catch (error) {
      logger.debug('Could not deliver browser pop-out screenshot', { error })
    }
    return { status: 'unavailable', reason: 'target_unavailable' }
  }

  private conversationKey(record: BrowserPopoutRecord): string {
    return record.scope === 'agent' ? buildAgentSessionTopicId(record.sessionId) : record.sessionId
  }

  private getGuestRecord(guest: WebContents): BrowserPopoutRecord | undefined {
    if (guest.isDestroyed()) return undefined
    return [...this.records.values()].find((record) => record.guest === guest)
  }

  private hasMatchingTarget(record: BrowserPopoutRecord): boolean {
    return application
      .get('ScreenshotChatService')
      .hasMatchingTarget(record.sourceWindowId, this.conversationKey(record))
  }

  private sendShared(record: BrowserPopoutRecord, payload: SharePayload): void {
    application.get('IpcApiService').send(record.sourceWindowId, 'browser.popout.shared', {
      scope: record.scope,
      sessionId: record.sessionId,
      payload
    })
  }

  private trackWindow(window: BrowserWindow, record: BrowserPopoutRecord): void {
    const host = window.webContents
    const attachGuest = (_event: Electron.Event, guest: WebContents) => {
      if (guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== host) return
      const profile = profiles.find((profile) => guest.session === session.fromPartition(getWebviewPartition(profile)))
      if (profile) this.trackGuest(record, guest, profile)
    }
    host.on('did-attach-webview', attachGuest)

    const snapshot = () => {
      if (window.isDestroyed()) return
      record.isMaximized = window.isMaximized()
      if (record.isMaximized || window.isMinimized() || window.isFullScreen()) return
      const bounds = normalizePopoutBounds(window.getNormalBounds())
      if (!bounds) return
      record.lastNormalBounds = bounds
      record.lastDisplayId = String(screen.getDisplayMatching(bounds).id)
    }
    window.on('move', snapshot)
    window.on('resize', snapshot)
    window.on('maximize', snapshot)
    window.on('unmaximize', snapshot)
    record.untrackWindow = () => {
      if (!host.isDestroyed()) host.removeListener('did-attach-webview', attachGuest)
      window.removeListener('move', snapshot)
      window.removeListener('resize', snapshot)
      window.removeListener('maximize', snapshot)
      window.removeListener('unmaximize', snapshot)
    }
    snapshot()
  }

  private trackGuest(record: BrowserPopoutRecord, guest: WebContents, profile: BrowserPopoutSecurityProfile): void {
    if (record.guest === guest) return
    record.untrackGuest?.()
    const previousProfile = record.securityProfile
    record.guest = guest
    record.securityProfile = profile
    const updateUrl = (url: string) => {
      if (!url) return
      try {
        record.url = resolveEntryUrl(url, profile)
      } catch (error) {
        logger.debug('Ignored unsupported browser pop-out navigation', { error })
      }
    }
    const onNavigate = (_event: Electron.Event, url: string) => updateUrl(url)
    const onNavigateInPage = (_event: Electron.Event, url: string, isMainFrame: boolean) => {
      if (isMainFrame) updateUrl(url)
    }
    const onTitle = (_event: Electron.Event, title: string) => {
      record.title = title.slice(0, 512)
    }

    if (previousProfile !== profile) {
      record.url = 'about:blank'
      record.title = undefined
    }
    const url = guest.getURL()
    if (url && (url !== 'about:blank' || previousProfile !== profile)) updateUrl(url)
    const title = guest.getTitle()
    if (title) record.title = title.slice(0, 512)

    const dispose = () => {
      guest.removeListener('did-navigate', onNavigate)
      guest.removeListener('did-navigate-in-page', onNavigateInPage)
      guest.removeListener('page-title-updated', onTitle)
      guest.removeListener('destroyed', dispose)
      record.guest = undefined
      record.untrackGuest = undefined
    }
    record.untrackGuest = dispose
    guest.on('did-navigate', onNavigate)
    guest.on('did-navigate-in-page', onNavigateInPage)
    guest.on('page-title-updated', onTitle)
    guest.once('destroyed', dispose)
  }

  private saveBounds(record: BrowserPopoutRecord): void {
    const cache = application.get('CacheService')
    cache.setPersist(
      BOUNDS_KEY,
      recordPopoutDisplayBounds(cache.getPersist(BOUNDS_KEY), record.lastDisplayId, {
        ...record.lastNormalBounds,
        isMaximized: record.isMaximized
      })
    )
  }

  private completeRedock(windowId: WindowId): void {
    const record = this.records.get(windowId)
    if (!record) return
    this.records.delete(windowId)
    record.untrackWindow?.()
    record.untrackGuest?.()
    this.saveBounds(record)
    if (application.isQuitting) return

    const wm = application.get('WindowManager')
    const source = wm.getWindow(record.sourceWindowId)
    const target = source && !source.isDestroyed() ? source : wm.getWindowsByType(WindowType.Main)[0]
    const targetId = target && wm.getWindowId(target)
    if (!targetId) return
    const focusSource = record.redockIntent?.focusSource === true
    if (focusSource) {
      if (target.isMinimized()) target.restore()
      target.show()
      target.focus()
    }
    const { scope, sessionId, pageId, url, title, securityProfile, previewKey } = record
    application.get('IpcApiService').send(targetId, 'browser.popout.redocked', {
      scope,
      sessionId,
      pageId,
      url,
      title,
      securityProfile,
      previewKey,
      focusSource
    })
  }
}
