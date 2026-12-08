import { randomUUID } from 'node:crypto'

import { application } from '@application'
import type {
  BrowserPermissionPrompt,
  BrowserSitePermissionDecision,
  BrowserSitePermissionKey,
  BrowserSitePermissionsSummary
} from '@shared/ipc/schemas/browser'

export const BROWSER_SITE_PERMISSION_KEYS: readonly BrowserSitePermissionKey[] = [
  'clipboard',
  'notifications',
  'geolocation',
  'camera',
  'microphone'
]

const MAX_PERMISSION_ORIGINS = 256
const DEFAULT_PROMPT_TIMEOUT_MS = 60_000

type StoredPermissionsMap = Record<string, Partial<Record<BrowserSitePermissionKey, 'allow' | 'block'>>>

export type BrowserPermissionPromptDecision = 'allow' | 'block' | 'dismiss'

export interface BrowserPermissionAttachOptions {
  onPrompt?: (prompt: BrowserPermissionPrompt, guest: Electron.WebContents) => boolean
  onPromptCleared?: (info: { requestId: string; webviewId: number }) => void
  promptTimeoutMs?: number
}

interface PendingPermissionPrompt {
  requestId: string
  webviewId: number
  origin: string
  permissions: BrowserSitePermissionKey[]
  dedupeKey: string
  callbacks: Array<(granted: boolean) => void>
  timer: ReturnType<typeof setTimeout>
  detachListeners: () => void
  onCleared?: (info: { requestId: string; webviewId: number }) => void
}

function normalizeHttpOrigin(rawUrl: string): string | null {
  if (!rawUrl) return null
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

export function mapElectronPermissionKeys(
  electronPermission: string,
  mediaTypes?: readonly string[]
): BrowserSitePermissionKey[] {
  switch (electronPermission) {
    case 'clipboard-read':
    case 'clipboard-sanitized-write':
      return ['clipboard']
    case 'notifications':
      return ['notifications']
    case 'geolocation':
      return ['geolocation']
    case 'video_capture':
      return ['camera']
    case 'audio_capture':
      return ['microphone']
    case 'media': {
      if (!mediaTypes?.length) return ['camera', 'microphone']
      const keys = new Set<BrowserSitePermissionKey>()
      for (const type of mediaTypes) {
        if (type === 'video') keys.add('camera')
        else if (type === 'audio') keys.add('microphone')
      }
      return keys.size > 0 ? [...keys] : ['camera', 'microphone']
    }
    default:
      return []
  }
}

export class BrowserPermissionManager {
  private memoryStore: StoredPermissionsMap = {}
  private readonly pendingPrompts = new Map<string, PendingPermissionPrompt>()

  private readStore(): StoredPermissionsMap {
    try {
      const cache = application.get('CacheService')
      return { ...cache.getPersist('browser.site_permissions') }
    } catch {
      return { ...this.memoryStore }
    }
  }

  private writeStore(store: StoredPermissionsMap): void {
    const entries = Object.entries(store).slice(-MAX_PERMISSION_ORIGINS)
    const bounded: StoredPermissionsMap = Object.fromEntries(entries)
    this.memoryStore = bounded
    try {
      application.get('CacheService').setPersist('browser.site_permissions', bounded)
    } catch {
      // Minimal test environments may omit CacheService registration.
    }
  }

  private buildSummary(origin: string, store: StoredPermissionsMap): BrowserSitePermissionsSummary {
    const originRecord = store[origin]
    return {
      origin,
      permissions: BROWSER_SITE_PERMISSION_KEYS.map((permission) => ({
        permission,
        decision: originRecord?.[permission] ?? 'default'
      }))
    }
  }

  private writeDecisions(
    origin: string,
    permissions: readonly BrowserSitePermissionKey[],
    decision: BrowserSitePermissionDecision
  ): StoredPermissionsMap {
    const store = this.readStore()
    const current = { ...store[origin] }
    for (const permission of permissions) {
      if (decision === 'default') delete current[permission]
      else current[permission] = decision
    }
    // Re-insert so recently updated origins stay at the tail of the bounded LRU map.
    delete store[origin]
    if (Object.keys(current).length > 0) {
      store[origin] = current
    }
    this.writeStore(store)
    return store
  }

  private resolvePendingEntry(entry: PendingPermissionPrompt, granted: boolean, emitCleared = true): void {
    if (!this.pendingPrompts.delete(entry.requestId)) return
    clearTimeout(entry.timer)
    entry.detachListeners()
    for (const callback of entry.callbacks) {
      callback(granted)
    }
    if (emitCleared) {
      entry.onCleared?.({ requestId: entry.requestId, webviewId: entry.webviewId })
    }
  }

  private reconcilePendingPrompts(origin: string, store: StoredPermissionsMap): void {
    const originRecord = store[origin]
    if (!originRecord) return
    for (const entry of [...this.pendingPrompts.values()]) {
      if (entry.origin !== origin) continue
      if (entry.permissions.every((key) => originRecord[key] === 'allow')) {
        this.resolvePendingEntry(entry, true)
      } else if (entry.permissions.some((key) => originRecord[key] === 'block')) {
        this.resolvePendingEntry(entry, false)
      }
    }
  }

  getPermissions(rawUrl: string): BrowserSitePermissionsSummary | null {
    const origin = normalizeHttpOrigin(rawUrl)
    if (!origin) return null
    return this.buildSummary(origin, this.readStore())
  }

  setPermission(
    rawUrl: string,
    permission: BrowserSitePermissionKey,
    decision: BrowserSitePermissionDecision
  ): BrowserSitePermissionsSummary | null {
    const origin = normalizeHttpOrigin(rawUrl)
    if (!origin) return null
    const store = this.writeDecisions(origin, [permission], decision)
    this.reconcilePendingPrompts(origin, store)
    return this.buildSummary(origin, store)
  }

  resetPermissions(rawUrl: string): BrowserSitePermissionsSummary | null {
    const origin = normalizeHttpOrigin(rawUrl)
    if (!origin) return null

    const store = this.readStore()
    if (origin in store) {
      delete store[origin]
      this.writeStore(store)
    }
    return this.buildSummary(origin, store)
  }

  clearAll(): void {
    this.memoryStore = {}
    try {
      application.get('CacheService').deletePersist('browser.site_permissions')
    } catch {
      // Minimal test environments may omit CacheService registration.
    }
  }

  isAllowed(rawUrl: string, electronPermission: string, mediaTypes?: readonly string[]): boolean {
    const origin = normalizeHttpOrigin(rawUrl)
    if (!origin) return false
    const requiredKeys = mapElectronPermissionKeys(electronPermission, mediaTypes)
    if (!requiredKeys.length) return false

    const originRecord = this.readStore()[origin]
    if (!originRecord) return false
    return requiredKeys.every((key) => originRecord[key] === 'allow')
  }

  respondToPrompt(requestId: string, decision: BrowserPermissionPromptDecision): boolean {
    const entry = this.pendingPrompts.get(requestId)
    if (!entry) return false
    if (decision === 'allow' || decision === 'block') {
      this.writeDecisions(entry.origin, entry.permissions, decision)
    }
    this.resolvePendingEntry(entry, decision === 'allow')
    return true
  }

  getPendingPrompts(webviewId: number): BrowserPermissionPrompt[] {
    const prompts: BrowserPermissionPrompt[] = []
    for (const entry of this.pendingPrompts.values()) {
      if (entry.webviewId === webviewId) {
        prompts.push({
          requestId: entry.requestId,
          webviewId: entry.webviewId,
          origin: entry.origin,
          permissions: entry.permissions
        })
      }
    }
    return prompts
  }

  private enqueuePrompt(
    wc: Electron.WebContents,
    origin: string,
    requiredKeys: BrowserSitePermissionKey[],
    callback: (granted: boolean) => void,
    options: BrowserPermissionAttachOptions
  ): void {
    if (!options.onPrompt || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
      callback(false)
      return
    }
    const dedupeKey = `${wc.id}:${origin}:${[...requiredKeys].sort().join(',')}`
    for (const existing of this.pendingPrompts.values()) {
      if (existing.dedupeKey === dedupeKey) {
        existing.callbacks.push(callback)
        return
      }
    }

    const requestId = randomUUID()
    const timeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    let detached = false
    const onDestroyed = () => this.resolvePendingEntry(entry, false)
    const onNavigate = (
      details?: { isSameDocument?: boolean; isMainFrame?: boolean },
      _url?: string,
      legacyIsInPlace?: boolean,
      legacyIsMainFrame?: boolean
    ) => {
      const isMainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : Boolean(legacyIsMainFrame)
      const isSameDocument =
        typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : Boolean(legacyIsInPlace)
      if (isMainFrame && !isSameDocument) {
        this.resolvePendingEntry(entry, false)
      }
    }

    const entry: PendingPermissionPrompt = {
      requestId,
      webviewId: wc.id,
      origin,
      permissions: requiredKeys,
      dedupeKey,
      callbacks: [callback],
      timer: setTimeout(() => this.resolvePendingEntry(entry, false), timeoutMs),
      onCleared: options.onPromptCleared,
      detachListeners: () => {
        if (detached) return
        detached = true
        if (typeof wc.removeListener === 'function') {
          wc.removeListener('destroyed', onDestroyed)
          wc.removeListener('did-start-navigation', onNavigate as (...args: unknown[]) => void)
        }
      }
    }

    if (typeof wc.once === 'function') wc.once('destroyed', onDestroyed)
    if (typeof wc.on === 'function') wc.on('did-start-navigation', onNavigate as (...args: unknown[]) => void)

    this.pendingPrompts.set(requestId, entry)
    const delivered = options.onPrompt(
      {
        requestId,
        webviewId: wc.id,
        origin,
        permissions: requiredKeys
      },
      wc
    )
    if (!delivered) {
      this.resolvePendingEntry(entry, false, false)
    }
  }

  attachSession(ses: Electron.Session, options: BrowserPermissionAttachOptions = {}): () => void {
    ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      const targetUrl = requestingOrigin || details?.securityOrigin || (wc && !wc.isDestroyed() ? wc.getURL() : '')
      const mediaTypes =
        details?.mediaType === 'video' || details?.mediaType === 'audio' ? [details.mediaType] : undefined
      return this.isAllowed(targetUrl, permission, mediaTypes)
    })

    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      const targetUrl = details?.requestingUrl || (!wc.isDestroyed() ? wc.getURL() : '')
      const origin = normalizeHttpOrigin(targetUrl)
      const mediaTypes =
        details && 'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined
      const requiredKeys = origin ? mapElectronPermissionKeys(permission, mediaTypes) : []
      if (!origin || !requiredKeys.length) {
        callback(false)
        return
      }

      const originRecord = this.readStore()[origin]
      if (requiredKeys.every((key) => originRecord?.[key] === 'allow')) {
        callback(true)
        return
      }
      if (requiredKeys.some((key) => originRecord?.[key] === 'block')) {
        callback(false)
        return
      }

      this.enqueuePrompt(wc, origin, requiredKeys, callback, options)
    })

    return () => {
      for (const entry of [...this.pendingPrompts.values()]) {
        this.resolvePendingEntry(entry, false)
      }
      ses.setPermissionCheckHandler(() => false)
      ses.setPermissionRequestHandler((_, __, callback) => callback(false))
    }
  }
}
