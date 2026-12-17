import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { type BrowserWindow, dialog, webContents } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { sanitizeRemoteUrl } from '@main/utils/remoteUrlSafety'
import type { BrowserExtensionSummary } from '@shared/ipc/schemas/browser'

import {
  getNativeExtensionActionState,
  getNativeExtensionPermissions,
  installCrxExtension,
  installNativeExtensionDelegate,
  isNativeExtensionEnabled,
  isNativeExtensionsPhase3Supported,
  loadUnpackedExtension,
  registerExtensionTab,
  removeNativeExtension,
  setNativeExtensionEnabled,
  triggerNativeExtensionAction,
  unregisterExtensionTab
} from '../native/nativeExtensionsAdapter'

const logger = loggerService.withContext('BrowserExtensionManager')

export interface PersistedExtensionRecord {
  id: string
  path: string
  sourceType: 'unpacked' | 'crx'
  crxArchivePath?: string
  enabled: boolean
  installedAt: number
}

export interface BrowserExtensionSessionCallbacks {
  openTab?: (options: { url: string; active?: boolean }) => void | number | Promise<void | number>
  closeTab?: (tabId: number) => boolean | Promise<boolean>
  activateTab?: (tabId: number) => boolean | Promise<boolean>
}

export type BrowserExtensionListener = (payload: {
  extensions: BrowserExtensionSummary[]
  webviewId?: number
  cleanMode: boolean
}) => void

function isExtensionInternalUrl(rawUrl: string): boolean {
  return /^chrome-extension:\/\//i.test(rawUrl)
}

export class BrowserExtensionManager {
  private session: Electron.Session | null = null
  private callbacks: BrowserExtensionSessionCallbacks = {}
  private memoryRecords: PersistedExtensionRecord[] = []
  private persistQueue: Promise<void> = Promise.resolve()
  private readonly guestTabs = new Set<Electron.WebContents>()
  private readonly listeners = new Set<BrowserExtensionListener>()
  private readonly cleanModeDisabledIds = new Set<string>()
  private cleanMode = false
  private activeWebviewId: number | undefined
  private restoreGeneration = 0

  private getManifestPath(): string {
    return application.getPath('feature.browser.extensions_manifest_file')
  }

  private async readCrxArchiveFallback(): Promise<PersistedExtensionRecord[]> {
    try {
      const archiveDir = application.getPath('feature.browser.extensions_crx')
      if (!existsSync(archiveDir)) return []
      const entries = await readdir(archiveDir, { withFileTypes: true })
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.crx'))
        .map((entry) => {
          const id = path.basename(entry.name, '.crx')
          const crxArchivePath = path.join(archiveDir, entry.name)
          return {
            id,
            path: crxArchivePath,
            sourceType: 'crx' as const,
            crxArchivePath,
            enabled: true,
            installedAt: 0
          }
        })
    } catch {
      return []
    }
  }

  private async loadPersistedRecords(): Promise<PersistedExtensionRecord[]> {
    try {
      const manifestPath = this.getManifestPath()
      if (existsSync(manifestPath)) {
        const raw = await readFile(manifestPath, 'utf8')
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) {
          this.memoryRecords = parsed as PersistedExtensionRecord[]
          return [...this.memoryRecords]
        }
      }
    } catch (error) {
      logger.warn('Failed to read persisted browser extension manifest; checking CRX archive fallback', { error })
    }
    const fallback = await this.readCrxArchiveFallback()
    if (fallback.length > 0) {
      this.memoryRecords = fallback
      return [...fallback]
    }
    return [...this.memoryRecords]
  }

  private async writeRecordsAtomic(records: PersistedExtensionRecord[]): Promise<void> {
    this.memoryRecords = [...records]
    const task = this.persistQueue.then(async () => {
      const manifestPath = this.getManifestPath()
      await mkdir(path.dirname(manifestPath), { recursive: true })
      const tempPath = `${manifestPath}.${randomUUID()}.tmp`
      await writeFile(tempPath, JSON.stringify(records, null, 2), 'utf8')
      await rename(tempPath, manifestPath)
    })
    this.persistQueue = task.catch(() => {})
    await task
  }

  private async upsertRecord(next: PersistedExtensionRecord): Promise<void> {
    const existing = await this.loadPersistedRecords()
    const records = existing.filter((item) => item.id !== next.id)
    records.push(next)
    await this.writeRecordsAtomic(records)
  }

  attachSession(ses: Electron.Session, callbacks: BrowserExtensionSessionCallbacks = {}): () => void {
    this.session = ses
    this.callbacks = callbacks
    const generation = ++this.restoreGeneration

    if (!isNativeExtensionsPhase3Supported(ses)) {
      logger.debug('Native Phase 3 extension APIs are unavailable on this runtime')
      return () => {
        if (this.session === ses) {
          this.session = null
          this.callbacks = {}
          this.guestTabs.clear()
        }
      }
    }

    const releaseDelegate = installNativeExtensionDelegate(ses, {
      onActionUpdated: (_extensionId, tabId) => {
        this.notify(tabId ?? this.activeWebviewId)
      },
      createTab: async ({ url, active }) => {
        try {
          const trimmed = url?.trim() ?? ''
          let targetUrl: string
          if (!trimmed || trimmed === 'about:blank') {
            targetUrl = 'about:blank'
          } else if (isExtensionInternalUrl(trimmed)) {
            if (!this.isAllowedExtensionPopupUrl(trimmed)) {
              logger.warn('Blocked extension tabs.create navigation to disallowed extension URL', { url })
              return -1
            }
            targetUrl = new URL(trimmed).toString()
          } else {
            targetUrl = sanitizeRemoteUrl(trimmed, undefined, true)
          }
          const created = await this.callbacks.openTab?.({ url: targetUrl, active })
          return typeof created === 'number' && created > 0 ? created : -1
        } catch (error) {
          logger.warn('Blocked extension tabs.create navigation', { error, url })
          return -1
        }
      },
      closeTab: (tabId) => Boolean(this.callbacks.closeTab?.(tabId)),
      activateTab: (tabId) => Boolean(this.callbacks.activateTab?.(tabId))
    })

    const onChanged = () => {
      this.notify(this.activeWebviewId)
    }

    ses.extensions.on('extension-loaded', onChanged)
    ses.extensions.on('extension-unloaded', onChanged)
    ses.extensions.on('extension-ready', onChanged)

    void this.restorePersistedExtensions(ses, generation)

    return () => {
      this.restoreGeneration++
      releaseDelegate()
      ses.extensions.removeListener('extension-loaded', onChanged)
      ses.extensions.removeListener('extension-unloaded', onChanged)
      ses.extensions.removeListener('extension-ready', onChanged)
      if (this.session === ses) {
        this.session = null
        this.callbacks = {}
        this.guestTabs.clear()
      }
    }
  }

  private async restorePersistedExtensions(ses: Electron.Session, generation: number): Promise<void> {
    const records = await this.loadPersistedRecords()
    for (const record of records) {
      if (generation !== this.restoreGeneration || this.session !== ses) return
      try {
        let loaded: Electron.Extension | null = null
        if (record.sourceType === 'crx') {
          if (!record.crxArchivePath || !existsSync(record.crxArchivePath)) continue
          loaded = await installCrxExtension(ses, record.crxArchivePath)
        } else {
          if (!record.path || !existsSync(record.path)) continue
          loaded = await loadUnpackedExtension(ses, record.path)
        }
        if (!loaded) continue
        if (generation !== this.restoreGeneration || this.session !== ses) return
        if (!record.enabled || this.cleanMode) {
          if (this.cleanMode && record.enabled) {
            this.cleanModeDisabledIds.add(loaded.id)
          }
          await setNativeExtensionEnabled(ses, loaded.id, false)
        }
      } catch (error) {
        logger.warn('Failed to restore browser extension', {
          id: record.id,
          sourceType: record.sourceType,
          path: record.path,
          error
        })
      }
    }
    if (generation === this.restoreGeneration && this.session === ses) {
      this.notify(this.activeWebviewId)
    }
  }

  subscribe(listener: BrowserExtensionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(webviewId?: number): void {
    const { extensions, cleanMode } = this.list(webviewId)
    for (const listener of this.listeners) {
      try {
        listener({ extensions, webviewId, cleanMode })
      } catch (error) {
        logger.debug('Extension subscriber threw', { error })
      }
    }
  }

  registerGuestTab(guest: Electron.WebContents, index?: number, effectiveUrl?: string): void {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) return
    if (guest.isDestroyed() || guest.session !== ses) return
    if (isExtensionInternalUrl(effectiveUrl ?? guest.getURL())) return

    this.guestTabs.add(guest)
    const tabIndex = index ?? Math.max(0, this.guestTabs.size - 1)
    registerExtensionTab(ses, guest, {
      windowId: 1,
      index: tabIndex,
      active: this.activeWebviewId === guest.id
    })
  }

  unregisterGuestTab(guest: Electron.WebContents): void {
    this.guestTabs.delete(guest)
    if (this.activeWebviewId === guest.id) {
      this.activeWebviewId = undefined
    }
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) return
    unregisterExtensionTab(ses, guest)
  }

  setActiveTab(webviewId: number, index?: number): void {
    this.activeWebviewId = webviewId
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) return

    let guest = [...this.guestTabs].find((item) => !item.isDestroyed() && item.id === webviewId)
    if (!guest) {
      const candidate = webContents.fromId(webviewId)
      if (
        candidate &&
        !candidate.isDestroyed() &&
        candidate.session === ses &&
        !isExtensionInternalUrl(candidate.getURL())
      ) {
        guest = candidate
        this.guestTabs.add(candidate)
      }
    }
    if (!guest) return

    registerExtensionTab(ses, guest, {
      windowId: 1,
      ...(index !== undefined ? { index } : {}),
      active: true
    })
  }

  isSupported(): boolean {
    return Boolean(this.session && isNativeExtensionsPhase3Supported(this.session))
  }

  isAllowedExtensionPopupUrl(rawUrl: string): boolean {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses) || !rawUrl) return false
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'chrome-extension:' || !parsed.hostname) return false
      const loaded = ses.extensions.getAllExtensions().find((ext) => ext.id === parsed.hostname)
      if (!loaded) return false
      return isNativeExtensionEnabled(ses, loaded.id)
    } catch {
      return false
    }
  }

  private toSummary(ses: Electron.Session, ext: Electron.Extension, webviewId?: number): BrowserExtensionSummary {
    const targetTabId = webviewId ?? this.activeWebviewId
    const enabled = isNativeExtensionEnabled(ses, ext.id)
    return {
      id: ext.id,
      name: ext.name,
      version: ext.version,
      enabled,
      permissions: getNativeExtensionPermissions(ses, ext.id),
      action: getNativeExtensionActionState(ses, ext, targetTabId)
    }
  }

  list(webviewId?: number): { supported: boolean; cleanMode: boolean; extensions: BrowserExtensionSummary[] } {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) {
      return { supported: false, cleanMode: this.cleanMode, extensions: [] }
    }

    const all = ses.extensions.getAllExtensions()
    const summaries = all.map((ext) => this.toSummary(ses, ext, webviewId))
    summaries.sort((a, b) => a.name.localeCompare(b.name))
    return { supported: true, cleanMode: this.cleanMode, extensions: summaries }
  }

  async installUnpacked(dirPath: string): Promise<BrowserExtensionSummary> {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) {
      throw new Error('Native browser extensions are unavailable in this Electron runtime')
    }
    const ext = await loadUnpackedExtension(ses, dirPath)
    if (!ext) {
      throw new Error('Failed to load unpacked extension')
    }
    try {
      await this.upsertRecord({
        id: ext.id,
        path: ext.path,
        sourceType: 'unpacked',
        enabled: true,
        installedAt: Date.now()
      })
    } catch (error) {
      removeNativeExtension(ses, ext.id)
      throw error
    }
    if (this.cleanMode) {
      this.cleanModeDisabledIds.add(ext.id)
      await setNativeExtensionEnabled(ses, ext.id, false)
    }
    const summary = this.toSummary(ses, ext)
    this.notify(this.activeWebviewId)
    return summary
  }

  async installCrx(crxPath: string): Promise<BrowserExtensionSummary> {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) {
      throw new Error('Native browser extensions are unavailable in this Electron runtime')
    }
    const ext = await installCrxExtension(ses, crxPath)
    if (!ext) {
      throw new Error('Failed to install CRX extension')
    }
    let copiedArchivePath: string | undefined
    try {
      const archiveDir = application.getPath('feature.browser.extensions_crx')
      await mkdir(archiveDir, { recursive: true })
      const targetArchive = path.join(archiveDir, `${ext.id}.crx`)
      if (path.resolve(crxPath) !== path.resolve(targetArchive)) {
        await copyFile(crxPath, targetArchive)
        copiedArchivePath = targetArchive
      }
      await this.upsertRecord({
        id: ext.id,
        path: ext.path,
        sourceType: 'crx',
        crxArchivePath: targetArchive,
        enabled: true,
        installedAt: Date.now()
      })
    } catch (error) {
      removeNativeExtension(ses, ext.id)
      if (copiedArchivePath) {
        await rm(copiedArchivePath, { force: true }).catch(() => {})
      }
      throw error
    }
    if (this.cleanMode) {
      this.cleanModeDisabledIds.add(ext.id)
      await setNativeExtensionEnabled(ses, ext.id, false)
    }
    const summary = this.toSummary(ses, ext)
    this.notify(this.activeWebviewId)
    return summary
  }

  async pickAndInstallUnpacked(
    parentWindow: BrowserWindow
  ): Promise<{ cancelled?: boolean; extension?: BrowserExtensionSummary }> {
    const result = await dialog.showOpenDialog(parentWindow, {
      properties: ['openDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { cancelled: true }
    }
    const extension = await this.installUnpacked(result.filePaths[0])
    return { cancelled: false, extension }
  }

  async pickAndInstallCrx(
    parentWindow: BrowserWindow
  ): Promise<{ cancelled?: boolean; extension?: BrowserExtensionSummary }> {
    const result = await dialog.showOpenDialog(parentWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Chrome Extension', extensions: ['crx'] }]
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { cancelled: true }
    }
    const extension = await this.installCrx(result.filePaths[0])
    return { cancelled: false, extension }
  }

  async setEnabled(extensionId: string, enabled: boolean): Promise<{ enabled: boolean }> {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) {
      return { enabled: false }
    }
    const updated = await setNativeExtensionEnabled(ses, extensionId, enabled)
    if (!updated) {
      return { enabled: isNativeExtensionEnabled(ses, extensionId) }
    }
    this.cleanModeDisabledIds.delete(extensionId)
    const records = (await this.loadPersistedRecords()).map((item) =>
      item.id === extensionId ? { ...item, enabled } : item
    )
    await this.writeRecordsAtomic(records)
    const effectiveEnabled = isNativeExtensionEnabled(ses, extensionId)
    this.notify(this.activeWebviewId)
    return { enabled: effectiveEnabled }
  }

  remove(extensionId: string): { removed: boolean } {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) {
      return { removed: false }
    }
    const existed = ses.extensions.getAllExtensions().some((ext) => ext.id === extensionId)
    removeNativeExtension(ses, extensionId)
    this.cleanModeDisabledIds.delete(extensionId)
    const existingRecords = this.memoryRecords
    const removedRecords = existingRecords.filter((item) => item.id === extensionId)
    const nextRecords = existingRecords.filter((item) => item.id !== extensionId)
    void this.writeRecordsAtomic(nextRecords).catch((error) => {
      logger.warn('Failed to persist browser extension removal', { extensionId, error })
    })
    for (const item of removedRecords) {
      if (item.crxArchivePath && existsSync(item.crxArchivePath)) {
        void rm(item.crxArchivePath, { force: true }).catch((error) => {
          logger.debug('Failed to remove archived CRX file', { id: extensionId, error })
        })
      }
    }
    try {
      const archiveFile = path.join(application.getPath('feature.browser.extensions_crx'), `${extensionId}.crx`)
      if (existsSync(archiveFile)) {
        void rm(archiveFile, { force: true }).catch(() => {})
      }
    } catch {
      // Minimal test containers may omit extensions_crx path.
    }
    this.notify(this.activeWebviewId)
    return { removed: existed }
  }

  async triggerAction(extensionId: string, webviewId: number): Promise<{ popupUrl?: string }> {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) return {}
    this.setActiveTab(webviewId)
    const result = await triggerNativeExtensionAction(ses, extensionId, webviewId)
    if (result.popupUrl && !this.isAllowedExtensionPopupUrl(result.popupUrl)) {
      return {}
    }
    return result
  }

  async setCleanMode(active: boolean): Promise<{ cleanMode: boolean }> {
    const ses = this.session
    if (!ses || !isNativeExtensionsPhase3Supported(ses)) return { cleanMode: this.cleanMode }

    if (active) {
      if (this.cleanMode) return { cleanMode: true }
      this.cleanMode = true
      for (const ext of ses.extensions.getAllExtensions()) {
        if (isNativeExtensionEnabled(ses, ext.id)) {
          this.cleanModeDisabledIds.add(ext.id)
          await setNativeExtensionEnabled(ses, ext.id, false)
        }
      }
      this.notify(this.activeWebviewId)
      return { cleanMode: true }
    }

    if (!this.cleanMode) return { cleanMode: false }
    this.cleanMode = false
    const recordMap = new Map((await this.loadPersistedRecords()).map((item) => [item.id, item]))
    const toRestore = [...this.cleanModeDisabledIds]
    this.cleanModeDisabledIds.clear()
    for (const id of toRestore) {
      const rec = recordMap.get(id)
      if (!rec || rec.enabled) {
        await setNativeExtensionEnabled(ses, id, true)
      }
    }
    this.notify(this.activeWebviewId)
    return { cleanMode: false }
  }
}
