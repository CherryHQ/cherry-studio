import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

import { shell, webContents } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import type { BrowserDownloadSummary } from '@shared/ipc/schemas/browser'

import type { NativeDownloadPolicyDecision, NativeDownloadPolicyDetails } from '../native/browserApiContract'
import {
  attachMaxBytesWatcher,
  installDownloadPolicyHandler,
  readNativeDownloadMetadata,
  startWebContentsDownload
} from '../native/nativeDownloadAdapter'
import { getWebContentsSecurityState } from '../native/nativeSecurityAdapter'
import { BrowserSessionError } from '../session/BrowserSessionError'
import { evaluateAgentDownloadPolicy, validateDownloadUrlPreRequest } from './AgentDownloadPolicy'

const logger = loggerService.withContext('BrowserDownloadManager')
const PROGRESS_THROTTLE_MS = 120
const PRE_APPROVAL_TTL_MS = 60_000
const TRACKED_REQUEST_TTL_MS = 5 * 60_000

function normalizeTrackedUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).href
  } catch {
    return rawUrl
  }
}

function hasAttachmentDisposition(responseHeaders?: Record<string, string[]>): boolean {
  if (!responseHeaders) return false
  for (const [headerName, values] of Object.entries(responseHeaders)) {
    if (headerName.toLowerCase() !== 'content-disposition') continue
    if (values.some((value) => /^\s*attachment(?:\s*;|$)/i.test(value))) {
      return true
    }
  }
  return false
}

export interface DownloadApprovalRequest {
  url: string
  filename: string
  mimeType: string
  totalBytes: number
  sourceUrl?: string
  reason: string
  webContentsId?: number
  signal?: AbortSignal
}

export type DownloadApprovalCallback = (request: DownloadApprovalRequest) => Promise<boolean>

interface ManagedDownloadRecord {
  summary: BrowserDownloadSummary
  webContentsId?: number
  item?: Electron.DownloadItem
  cleanup?: () => void
}

export class BrowserDownloadManager {
  private readonly records = new Map<string, ManagedDownloadRecord>()
  private readonly guidIndex = new Map<string, string>()
  private readonly allocatedPaths = new Set<string>()
  private readonly webContentsById = new Map<number, Electron.WebContents>()
  private readonly listeners = new Set<(downloads: BrowserDownloadSummary[]) => void>()
  private readonly preApprovedUrls = new Map<string, number>()
  private readonly activeDownloadUrls = new Map<number, Set<string>>()
  private readonly trackedDownloadRequestIds = new Map<number, number>()
  private isAgentControlledGuest?: (wc: Electron.WebContents) => boolean
  private throttleTimer: ReturnType<typeof setTimeout> | undefined
  private sessionUsedBytes = 0

  constructor(
    private readonly getDownloadsDir: () => string = () => application.getPath('feature.browser.downloads'),
    private readonly requestApproval?: DownloadApprovalCallback
  ) {}

  attachSession(ses: Electron.Session, isAgentControlledGuest: (wc: Electron.WebContents) => boolean): () => void {
    this.isAgentControlledGuest = isAgentControlledGuest
    const onWillDownload = (_event: Electron.Event, item: Electron.DownloadItem, wc: Electron.WebContents) => {
      if (!wc || wc.isDestroyed()) return
      this.webContentsById.set(wc.id, wc)
      this.trackDownloadItem(item, wc.id, undefined, isAgentControlledGuest(wc))
    }

    ses.on('will-download', onWillDownload)
    const disposePolicy = installDownloadPolicyHandler(ses, (details) =>
      this.handlePolicyRequest(details, isAgentControlledGuest)
    )

    return () => {
      ses.removeListener('will-download', onWillDownload)
      disposePolicy()
      if (this.throttleTimer !== undefined) {
        clearTimeout(this.throttleTimer)
        this.throttleTimer = undefined
      }
      for (const record of this.records.values()) {
        record.cleanup?.()
      }
      this.webContentsById.clear()
      this.preApprovedUrls.clear()
      this.activeDownloadUrls.clear()
      this.trackedDownloadRequestIds.clear()
      this.isAgentControlledGuest = undefined
      this.listeners.clear()
    }
  }

  /**
   * Enforces DNS-resolved SSRF checks before Chromium connects to an active
   * agent download URL or follows any redirect hop on that request.
   */
  shouldAllowBeforeRequest(details: { id?: number; url: string; webContentsId?: number }): boolean | Promise<boolean> {
    const now = Date.now()
    for (const [id, expiresAt] of this.trackedDownloadRequestIds) {
      if (expiresAt <= now) this.trackedDownloadRequestIds.delete(id)
    }

    const requestId = details.id
    const isTrackedRequest = requestId !== undefined && this.trackedDownloadRequestIds.has(requestId)
    const activeSet =
      details.webContentsId !== undefined ? this.activeDownloadUrls.get(details.webContentsId) : undefined
    const isNewExplicitDownload = activeSet?.has(normalizeTrackedUrl(details.url)) ?? false
    if (!isTrackedRequest && !isNewExplicitDownload) {
      return true
    }

    if (requestId !== undefined) {
      this.trackedDownloadRequestIds.set(requestId, now + TRACKED_REQUEST_TTL_MS)
    }

    return validateDownloadUrlPreRequest(details.url).then((check) => !check.blocked)
  }

  /**
   * Catches page-initiated `Content-Disposition: attachment` downloads from agent guests
   * before Chromium writes them to disk, without blocking human localhost/LAN downloads.
   */
  shouldAllowHeadersReceived(details: {
    id?: number
    url: string
    responseHeaders?: Record<string, string[]>
    webContentsId?: number
  }): boolean | Promise<boolean> {
    if (!hasAttachmentDisposition(details.responseHeaders)) {
      return true
    }
    const isTrackedRequest = details.id !== undefined && this.trackedDownloadRequestIds.has(details.id)
    const wc =
      details.webContentsId !== undefined
        ? (this.webContentsById.get(details.webContentsId) ?? webContents.fromId(details.webContentsId))
        : undefined
    const isAgentGuest = Boolean(wc && !wc.isDestroyed() && this.isAgentControlledGuest?.(wc))
    if (!isTrackedRequest && !isAgentGuest) {
      return true
    }
    if (details.id !== undefined) {
      this.trackedDownloadRequestIds.set(details.id, Date.now() + TRACKED_REQUEST_TTL_MS)
    }
    return validateDownloadUrlPreRequest(details.url).then((check) => !check.blocked)
  }

  private recordPreApproval(webContentsId: number, url: string): void {
    const now = Date.now()
    for (const [key, expiresAt] of this.preApprovedUrls) {
      if (expiresAt <= now) this.preApprovedUrls.delete(key)
    }
    this.preApprovedUrls.set(`${webContentsId}:${normalizeTrackedUrl(url)}`, now + PRE_APPROVAL_TTL_MS)
  }

  private consumePreApproval(webContentsId: number, url: string, urlChain: string[]): boolean {
    const normalizedUrl = normalizeTrackedUrl(url)
    const firstUrl = urlChain[0] ? normalizeTrackedUrl(urlChain[0]) : undefined
    const keys = [`${webContentsId}:${normalizedUrl}`]
    if (firstUrl && firstUrl !== normalizedUrl && urlChain.length <= 1) {
      keys.push(`${webContentsId}:${firstUrl}`)
    }
    const now = Date.now()
    for (const key of keys) {
      const expiresAt = this.preApprovedUrls.get(key)
      if (expiresAt !== undefined) {
        this.preApprovedUrls.delete(key)
        if (expiresAt > now) {
          // Require fresh approval if a cross-origin redirect changed the final URL.
          return urlChain.length <= 1 || firstUrl === normalizedUrl
        }
      }
    }
    return false
  }

  subscribe(listener: (downloads: BrowserDownloadSummary[]) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitDownloads(): void {
    if (!this.listeners.size) return
    const snapshot = this.listDownloads()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        logger.debug('Download listener failed', { error })
      }
    }
  }

  private notifyListeners(immediate: boolean): void {
    if (!this.listeners.size) return
    if (immediate) {
      if (this.throttleTimer !== undefined) {
        clearTimeout(this.throttleTimer)
        this.throttleTimer = undefined
      }
      this.emitDownloads()
      return
    }
    if (this.throttleTimer !== undefined) return
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = undefined
      this.emitDownloads()
    }, PROGRESS_THROTTLE_MS)
  }

  private async handlePolicyRequest(
    details: NativeDownloadPolicyDetails,
    isAgentControlledGuest: (wc: Electron.WebContents) => boolean
  ): Promise<NativeDownloadPolicyDecision> {
    const wc =
      details.webContentsId !== undefined
        ? (this.webContentsById.get(details.webContentsId) ?? webContents.fromId(details.webContentsId))
        : undefined
    if (!wc || wc.isDestroyed() || !isAgentControlledGuest(wc)) {
      return { action: 'prompt' }
    }

    const sourceUrl = wc.getURL()
    const sourceSecurity = getWebContentsSecurityState(wc)
    const evaluation = evaluateAgentDownloadPolicy({
      url: details.url,
      urlChain: details.urlChain,
      suggestedFilename: details.suggestedFilename,
      mimeType: details.mimeType,
      totalBytes: details.totalBytes,
      sourceUrl,
      sourceSecurityLevel: sourceSecurity.level,
      dangerType: details.dangerType,
      sessionUsedBytes: this.sessionUsedBytes
    })

    if (evaluation.decision === 'block') {
      logger.warn('Blocked agent-triggered download', { url: details.url, reason: evaluation.reason })
      return { action: 'cancel', reason: evaluation.reason }
    }

    const urlsToValidate = [...new Set([details.url, ...details.urlChain].filter(Boolean))]
    for (const hopUrl of urlsToValidate) {
      const preflight = await validateDownloadUrlPreRequest(hopUrl)
      if (preflight.blocked) {
        logger.warn('Blocked agent-triggered download on DNS/SSRF validation', {
          url: hopUrl,
          reason: preflight.reason
        })
        return { action: 'cancel', reason: preflight.reason ?? 'Blocked remote address' }
      }
    }

    if (evaluation.decision === 'require_approval') {
      const alreadyApproved = this.consumePreApproval(wc.id, details.url, details.urlChain)
      const approved = alreadyApproved
        ? true
        : this.requestApproval
          ? await this.requestApproval({
              url: details.url,
              filename: evaluation.sanitizedFilename,
              mimeType: details.mimeType,
              totalBytes: details.totalBytes,
              sourceUrl,
              reason: evaluation.reason,
              webContentsId: wc.id
            })
          : false
      if (!approved) {
        logger.info('Agent-triggered download canceled (approval required)', {
          url: details.url,
          reason: evaluation.reason
        })
        return { action: 'cancel', reason: evaluation.reason }
      }
    }

    const savePath = this.allocateTargetPath(evaluation.sanitizedFilename)
    return {
      action: 'allow',
      savePath,
      maxBytes: evaluation.maxBytes
    }
  }

  private allocateTargetPath(sanitizedFilename: string): string {
    const rootDir = this.getDownloadsDir()
    mkdirSync(rootDir, { recursive: true })
    const parsed = path.parse(sanitizedFilename)
    for (let index = 0; index < 10_000; index++) {
      const suffix = index === 0 ? '' : `-${index}`
      const candidate = path.join(rootDir, `${parsed.name}${suffix}${parsed.ext}`)
      if (!this.allocatedPaths.has(candidate) && !existsSync(candidate) && !existsSync(`${candidate}.crdownload`)) {
        this.allocatedPaths.add(candidate)
        return candidate
      }
    }
    const fallback = path.join(rootDir, `${parsed.name}-${randomUUID().slice(0, 8)}${parsed.ext}`)
    this.allocatedPaths.add(fallback)
    return fallback
  }

  private trackDownloadItem(
    item: Electron.DownloadItem,
    webContentsId?: number,
    preferredSavedPath?: string,
    countTowardAgentBudget = true
  ): string {
    const meta = readNativeDownloadMetadata(item)
    const existingId = this.guidIndex.get(meta.guid)
    if (existingId) return existingId

    const downloadId = randomUUID()
    const summary: BrowserDownloadSummary = {
      downloadId,
      guid: meta.guid,
      url: meta.url,
      filename: meta.filename,
      mimeType: meta.mimeType,
      savedPath: meta.savedPath || preferredSavedPath || '',
      state: meta.state,
      totalBytes: meta.totalBytes,
      receivedBytes: meta.receivedBytes,
      dangerType: meta.dangerType,
      insecureStatus: meta.insecureStatus,
      sha256: meta.sha256
    }

    let previousReceived = summary.receivedBytes
    if (countTowardAgentBudget) this.sessionUsedBytes += previousReceived

    const syncFromItem = () => {
      const latest = readNativeDownloadMetadata(item, meta.guid)
      const delta = Math.max(0, latest.receivedBytes - previousReceived)
      previousReceived = latest.receivedBytes
      if (countTowardAgentBudget) this.sessionUsedBytes += delta

      record.summary = {
        ...record.summary,
        url: latest.url || record.summary.url,
        filename: latest.filename || record.summary.filename,
        mimeType: latest.mimeType || record.summary.mimeType,
        savedPath: latest.savedPath || record.summary.savedPath,
        state: latest.state,
        totalBytes: latest.totalBytes,
        receivedBytes: latest.receivedBytes,
        dangerType: latest.dangerType,
        insecureStatus: latest.insecureStatus,
        sha256: latest.sha256 || record.summary.sha256
      }
    }

    const onUpdated = () => {
      syncFromItem()
      this.notifyListeners(false)
    }
    const onDone = () => {
      syncFromItem()
      cleanup()
      this.notifyListeners(true)
    }
    const cleanup = () => {
      item.removeListener('updated', onUpdated)
      item.removeListener('done', onDone)
    }

    const record: ManagedDownloadRecord = { summary, webContentsId, item, cleanup }
    this.records.set(downloadId, record)
    this.guidIndex.set(meta.guid, downloadId)
    item.on('updated', onUpdated)
    item.once('done', onDone)
    this.notifyListeners(true)
    return downloadId
  }

  async downloadFromGuest(
    guest: Electron.WebContents,
    url: string,
    options?: {
      timeout?: number
      headers?: Record<string, string>
      signal?: AbortSignal
      approved?: boolean
    }
  ): Promise<BrowserDownloadSummary> {
    if (guest.isDestroyed()) throw new BrowserSessionError('debugger_unavailable')
    this.webContentsById.set(guest.id, guest)

    const sourceUrl = guest.getURL()
    const sourceSecurity = getWebContentsSecurityState(guest)
    const evaluation = evaluateAgentDownloadPolicy({
      url,
      sourceUrl,
      sourceSecurityLevel: sourceSecurity.level,
      sessionUsedBytes: this.sessionUsedBytes
    })

    if (evaluation.decision === 'block') {
      throw new BrowserSessionError('download_blocked')
    }

    const preflight = await validateDownloadUrlPreRequest(url, options?.signal)
    if (preflight.blocked) {
      logger.warn('Blocked explicit agent download before request dispatch', { url, reason: preflight.reason })
      throw new BrowserSessionError('download_blocked')
    }

    if (evaluation.decision === 'require_approval' && !options?.approved) {
      const approved = this.requestApproval
        ? await this.requestApproval({
            url,
            filename: evaluation.sanitizedFilename,
            mimeType: '',
            totalBytes: 0,
            sourceUrl,
            reason: evaluation.reason,
            webContentsId: guest.id,
            signal: options?.signal
          })
        : false
      if (!approved) {
        throw new BrowserSessionError('approval_required')
      }
      this.recordPreApproval(guest.id, url)
    } else if (options?.approved) {
      this.recordPreApproval(guest.id, url)
    }

    const savePath = this.allocateTargetPath(evaluation.sanitizedFilename)
    const timeoutMs = options?.timeout ?? 30_000
    const combinedSignal = options?.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)

    this.webContentsById.set(guest.id, guest)
    const trackedUrl = normalizeTrackedUrl(url)
    let guestUrls = this.activeDownloadUrls.get(guest.id)
    if (!guestUrls) {
      guestUrls = new Set()
      this.activeDownloadUrls.set(guest.id, guestUrls)
    }
    guestUrls.add(trackedUrl)

    let item: Electron.DownloadItem
    try {
      item = await startWebContentsDownload(
        guest,
        {
          url,
          headers: options?.headers,
          savePath,
          prompt: false,
          maxBytes: evaluation.maxBytes
        },
        combinedSignal
      )
    } finally {
      guestUrls.delete(trackedUrl)
      if (guestUrls.size === 0) {
        this.activeDownloadUrls.delete(guest.id)
      }
    }

    const detachMax = attachMaxBytesWatcher(item, evaluation.maxBytes)
    const downloadId = this.trackDownloadItem(item, guest.id, savePath)
    const currentState = readNativeDownloadMetadata(item).state
    if (currentState !== 'progressing') {
      detachMax()
      return this.records.get(downloadId)!.summary
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        cleanup()
        item.cancel()
        reject(combinedSignal.reason ?? new BrowserSessionError('timeout'))
      }
      const onDone = () => {
        cleanup()
        resolve()
      }
      const cleanup = () => {
        detachMax()
        item.removeListener('done', onDone)
        combinedSignal.removeEventListener('abort', onAbort)
      }
      item.once('done', onDone)
      combinedSignal.addEventListener('abort', onAbort, { once: true })
      if (combinedSignal.aborted) onAbort()
    })

    return this.records.get(downloadId)!.summary
  }

  listDownloads(webContentsId?: number): BrowserDownloadSummary[] {
    const out: BrowserDownloadSummary[] = []
    for (const record of [...this.records.values()].reverse()) {
      if (webContentsId !== undefined && record.webContentsId !== webContentsId) continue
      out.push(record.summary)
    }
    return out
  }

  cancelDownload(downloadId: string): boolean {
    const record = this.records.get(downloadId)
    if (!record) return false
    if (record.summary.state === 'progressing' && record.item) {
      record.item.cancel()
      record.summary = { ...record.summary, state: 'cancelled' }
      this.notifyListeners(true)
      return true
    }
    return false
  }

  async openDownload(downloadId: string): Promise<boolean> {
    const record = this.records.get(downloadId)
    if (!record || record.summary.state !== 'completed' || !record.summary.savedPath) return false
    const err = await shell.openPath(record.summary.savedPath)
    return err === ''
  }

  showDownloadInFolder(downloadId: string): boolean {
    const record = this.records.get(downloadId)
    if (!record || !record.summary.savedPath) return false
    shell.showItemInFolder(record.summary.savedPath)
    return true
  }

  clearCompletedDownloads(): number {
    let cleared = 0
    for (const [downloadId, record] of this.records) {
      if (record.summary.state === 'progressing') continue
      record.cleanup?.()
      this.records.delete(downloadId)
      this.guidIndex.delete(record.summary.guid)
      cleared++
    }
    if (cleared > 0) this.notifyListeners(true)
    return cleared
  }
}
