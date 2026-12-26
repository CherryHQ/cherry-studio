import { randomInt } from 'node:crypto'

import { systemPreferences } from 'electron'

import { loggerService } from '@logger'
import type {
  BrowserAutofillSuggestionRequest,
  BrowserCredentialSummary,
  BrowserPasswordImportResult,
  BrowserPasswordSavePrompt
} from '@shared/ipc/schemas/browser'

import type {
  NativeAutofillSuggestionRequest,
  NativeCredentialSummary,
  NativePasswordSavePrompt,
  NativeSessionPasswords
} from '../native/browserApiContract'
import {
  enableNativePasswords,
  fillWebContentsSavedCredential,
  subscribeWebContentsAutofillSuggestions,
  subscribeWebContentsPasswordSavePrompt
} from '../native/nativePasswordsAdapter'
import { getWebContentsSecurityState } from '../native/nativeSecurityAdapter'

const logger = loggerService.withContext('BrowserPasswordManager')

export interface BrowserPasswordAttachOptions {
  onSavePrompt?: (prompt: BrowserPasswordSavePrompt, guest: Electron.WebContents) => boolean
  onSavePromptCleared?: (info: { promptId: string; webviewId: number }) => void
  onAutofillSuggestions?: (request: BrowserAutofillSuggestionRequest, guest: Electron.WebContents) => boolean
  onAutofillSuggestionsCleared?: (info: { requestId: string; webviewId: number }) => void
}

interface PendingSavePromptEntry {
  webviewId: number
  prompt: NativePasswordSavePrompt
}

interface PendingAutofillEntry {
  webviewId: number
  request: NativeAutofillSuggestionRequest
}

function toCredentialSummaryDto(item: NativeCredentialSummary): BrowserCredentialSummary {
  return {
    id: item.id,
    origin: item.origin,
    username: item.username,
    ...(item.displayName ? { displayName: item.displayName } : {}),
    createdAt: item.createdAt,
    ...(item.lastUsedAt !== undefined ? { lastUsedAt: item.lastUsedAt } : {}),
    blockedByUser: Boolean(item.blockedByUser)
  }
}

function normalizeHttpOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

function fallbackGeneratePassword(length = 20): string {
  const targetLen = Math.max(12, Math.min(64, Math.floor(length)))
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const lower = 'abcdefghijkmnopqrstuvwxyz'
  const digits = '23456789'
  const symbols = '!@#$%^&*()-_=+[]{}'
  const all = upper + lower + digits + symbols
  const pick = (chars: string) => chars[randomInt(chars.length)]
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)]
  while (chars.length < targetLen) {
    chars.push(pick(all))
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join('')
}

/** Parse RFC-4180 CSV into rows of string fields, handling quoted commas, escaped quotes, and newlines. */
export function parseRfc4180Csv(content: string): string[][] {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      if (text[i + 1] === '\n') i++
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }

  if (inQuotes || field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }

  return rows.filter((cells) => cells.some((cell) => cell.length > 0))
}

function findHeaderColumn(headers: string[], aliases: readonly string[]): number {
  const normalized = headers.map((h) =>
    h
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, '')
  )
  for (const alias of aliases) {
    const idx = normalized.indexOf(alias)
    if (idx !== -1) return idx
  }
  return -1
}

export class BrowserPasswordManager {
  private nativePasswords?: NativeSessionPasswords
  private callbacks: BrowserPasswordAttachOptions = {}
  private readonly pendingSavePrompts = new Map<string, PendingSavePromptEntry>()
  private readonly pendingAutofillRequests = new Map<string, PendingAutofillEntry>()
  private readonly credentialPopulatedGuests = new Set<number>()
  private readonly guestCleanups = new Set<() => void>()

  get isSupported(): boolean {
    return Boolean(this.nativePasswords)
  }

  isGuestCredentialPopulated(guest: Electron.WebContents): boolean {
    return !guest.isDestroyed() && this.credentialPopulatedGuests.has(guest.id)
  }

  attachSession(ses: Electron.Session, options: BrowserPasswordAttachOptions = {}): () => void {
    this.callbacks = options
    this.nativePasswords = enableNativePasswords(ses)
    return () => {
      for (const cleanup of [...this.guestCleanups]) cleanup()
      this.guestCleanups.clear()
      for (const [promptId, entry] of [...this.pendingSavePrompts]) {
        entry.prompt.reject()
        this.pendingSavePrompts.delete(promptId)
      }
      for (const [requestId, entry] of [...this.pendingAutofillRequests]) {
        entry.request.dismiss()
        this.pendingAutofillRequests.delete(requestId)
      }
      this.nativePasswords = undefined
      this.credentialPopulatedGuests.clear()
      this.callbacks = {}
    }
  }

  trackGuest(guest: Electron.WebContents): () => void {
    if (guest.isDestroyed() || !this.nativePasswords) return () => {}
    const webviewId = guest.id

    const AUTOFILL_STALE_INPUT_DEBOUNCE_MS = 150
    const IGNORED_AUTOFILL_KEYS = new Set([
      'Shift',
      'Control',
      'Alt',
      'Meta',
      'CapsLock',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Enter',
      'Escape',
      'Tab'
    ])
    let staleInputTimer: ReturnType<typeof setTimeout> | undefined

    const cancelStaleInputTimer = () => {
      if (staleInputTimer !== undefined) {
        clearTimeout(staleInputTimer)
        staleInputTimer = undefined
      }
    }

    const clearGuestAutofill = () => {
      cancelStaleInputTimer()
      for (const [requestId, entry] of [...this.pendingAutofillRequests]) {
        if (entry.webviewId !== webviewId) continue
        entry.request.dismiss()
        this.pendingAutofillRequests.delete(requestId)
        this.callbacks.onAutofillSuggestionsCleared?.({ requestId, webviewId })
      }
    }

    const clearGuestSavePrompts = () => {
      for (const [promptId, entry] of [...this.pendingSavePrompts]) {
        if (entry.webviewId !== webviewId) continue
        entry.prompt.reject()
        this.pendingSavePrompts.delete(promptId)
        this.callbacks.onSavePromptCleared?.({ promptId, webviewId })
      }
    }

    const unsubSavePrompt = subscribeWebContentsPasswordSavePrompt(guest, (prompt) => {
      if (guest.isDestroyed()) {
        prompt.reject()
        return
      }
      this.pendingSavePrompts.set(prompt.promptId, { webviewId, prompt })
      const dto: BrowserPasswordSavePrompt = {
        promptId: prompt.promptId,
        webviewId,
        origin: prompt.origin,
        username: prompt.username,
        isUpdate: Boolean(prompt.isUpdate)
      }
      const delivered = this.callbacks.onSavePrompt?.(dto, guest) ?? false
      if (!delivered) {
        this.pendingSavePrompts.delete(prompt.promptId)
        prompt.reject()
      }
    })

    const unsubAutofill = subscribeWebContentsAutofillSuggestions(guest, (request) => {
      clearGuestAutofill()
      if (guest.isDestroyed() || request.items.length === 0) {
        request.dismiss()
        return
      }
      this.pendingAutofillRequests.set(request.requestId, { webviewId, request })
      const dto: BrowserAutofillSuggestionRequest = {
        requestId: request.requestId,
        webviewId,
        frameId: request.frameId,
        ...(typeof request.processId === 'number' ? { processId: request.processId } : {}),
        origin: request.origin,
        bounds: {
          x: request.bounds.x,
          y: request.bounds.y,
          width: request.bounds.width,
          height: request.bounds.height
        },
        kind: request.kind,
        items: request.items.map((item) => ({
          id: item.id,
          label: item.label,
          ...(item.sublabel ? { sublabel: item.sublabel } : {}),
          ...(item.credentialId ? { credentialId: item.credentialId } : {})
        }))
      }
      const delivered = this.callbacks.onAutofillSuggestions?.(dto, guest) ?? false
      if (!delivered) {
        this.pendingAutofillRequests.delete(request.requestId)
        request.dismiss()
      }
    })

    const onNavigate = (_event: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame && !isInPlace) {
        this.credentialPopulatedGuests.delete(webviewId)
      }
      clearGuestAutofill()
    }
    const onBlur = () => clearGuestAutofill()
    const onBeforeInput = (_event: Electron.Event, input: Electron.Input) => {
      if (input.type !== 'keyDown' || IGNORED_AUTOFILL_KEYS.has(input.key)) return
      const hasActive = [...this.pendingAutofillRequests.values()].some((entry) => entry.webviewId === webviewId)
      if (!hasActive) return
      cancelStaleInputTimer()
      // Dismiss stale suggestions if typing narrows past all matches without a fresh event.
      staleInputTimer = setTimeout(() => {
        staleInputTimer = undefined
        clearGuestAutofill()
      }, AUTOFILL_STALE_INPUT_DEBOUNCE_MS)
    }
    guest.on('did-start-navigation', onNavigate)
    guest.on('blur', onBlur)
    guest.on('before-input-event', onBeforeInput)

    const cleanup = () => {
      cancelStaleInputTimer()
      unsubSavePrompt()
      unsubAutofill()
      if (!guest.isDestroyed()) {
        guest.removeListener('did-start-navigation', onNavigate)
        guest.removeListener('blur', onBlur)
        guest.removeListener('before-input-event', onBeforeInput)
      }
      clearGuestAutofill()
      clearGuestSavePrompts()
      this.credentialPopulatedGuests.delete(webviewId)
      this.guestCleanups.delete(cleanup)
    }

    this.guestCleanups.add(cleanup)
    return cleanup
  }

  async listSummaries(origin?: string): Promise<{ supported: boolean; credentials: BrowserCredentialSummary[] }> {
    if (!this.nativePasswords) return { supported: false, credentials: [] }
    const filter = origin?.trim() ? { origin: origin.trim() } : undefined
    const items = await this.nativePasswords.listSummaries(filter)
    return {
      supported: true,
      credentials: items.map(toCredentialSummaryDto)
    }
  }

  async saveCredential(entry: {
    origin: string
    username: string
    password: string
    displayName?: string
  }): Promise<BrowserCredentialSummary> {
    if (!this.nativePasswords) {
      throw new Error('Native password manager is unavailable on this Electron runtime')
    }
    const normalized = normalizeHttpOrigin(entry.origin)
    if (!normalized) {
      throw new Error('Password origin must be a valid http or https URL')
    }
    const saved = await this.nativePasswords.save({
      origin: normalized,
      username: entry.username,
      password: entry.password,
      ...(entry.displayName?.trim() ? { displayName: entry.displayName.trim() } : {})
    })
    return toCredentialSummaryDto(saved)
  }

  async removeCredential(id: string): Promise<boolean> {
    if (!this.nativePasswords) return false
    const existing = await this.nativePasswords.listSummaries()
    if (!existing.some((item) => item.id === id)) return false
    await this.nativePasswords.remove(id)
    return true
  }

  generatePassword(length?: number): string {
    if (this.nativePasswords) {
      return this.nativePasswords.generatePassword(length)
    }
    return fallbackGeneratePassword(length)
  }

  async revealSecret(
    id: string,
    reauthReason: string
  ): Promise<{ password: string | null; denied?: boolean; reauthUnavailable?: boolean }> {
    if (!this.nativePasswords) return { password: null }
    if (
      process.platform !== 'darwin' ||
      typeof systemPreferences.canPromptTouchID !== 'function' ||
      !systemPreferences.canPromptTouchID()
    ) {
      return { password: null, denied: true, reauthUnavailable: true }
    }
    try {
      await systemPreferences.promptTouchID(reauthReason)
    } catch (error) {
      logger.debug('OS re-authentication cancelled or denied before revealing password', { error })
      return { password: null, denied: true }
    }
    const secret = await this.nativePasswords.getSecret(id)
    return { password: secret?.password ?? null }
  }

  async parseAndImportCsv(csvContent: string): Promise<BrowserPasswordImportResult> {
    if (!this.nativePasswords) {
      throw new Error('Native password manager is unavailable on this Electron runtime')
    }
    const rows = parseRfc4180Csv(csvContent)
    if (rows.length < 2) {
      return { cancelled: false, imported: 0, skipped: 0, failed: 0 }
    }
    const headers = rows[0]
    const urlCol = findHeaderColumn(headers, ['url', 'origin', 'website', 'loginuri', 'uri', 'site'])
    const userCol = findHeaderColumn(headers, ['username', 'loginusername', 'user', 'email', 'login'])
    const passCol = findHeaderColumn(headers, ['password', 'loginpassword', 'pass'])
    const nameCol = findHeaderColumn(headers, ['name', 'title', 'displayname', 'note'])

    if (urlCol === -1 || passCol === -1) {
      throw new Error('CSV must include URL/origin and password columns')
    }

    const entries: Array<{ origin: string; username: string; password: string; displayName?: string }> = []
    let failed = 0

    for (const row of rows.slice(1)) {
      const rawUrl = row[urlCol] ?? ''
      const username = userCol >= 0 ? (row[userCol] ?? '').trim() : ''
      const password = row[passCol] ?? ''
      const displayName = nameCol >= 0 ? (row[nameCol] ?? '').trim() : ''
      const origin = normalizeHttpOrigin(rawUrl)
      if (!origin || !password) {
        failed++
        continue
      }
      entries.push({
        origin,
        username,
        password,
        ...(displayName ? { displayName } : {})
      })
    }

    if (entries.length === 0) {
      return { cancelled: false, imported: 0, skipped: 0, failed }
    }

    const res = await this.nativePasswords.importEntries(entries)
    return {
      cancelled: false,
      imported: res.imported,
      skipped: res.skipped,
      failed
    }
  }

  respondToSavePrompt(promptId: string, action: 'accept' | 'reject' | 'never'): boolean {
    const entry = this.pendingSavePrompts.get(promptId)
    if (!entry) return false
    this.pendingSavePrompts.delete(promptId)
    if (action === 'accept') {
      entry.prompt.accept()
    } else if (action === 'never') {
      entry.prompt.neverForSite()
    } else {
      entry.prompt.reject()
    }
    this.callbacks.onSavePromptCleared?.({ promptId, webviewId: entry.webviewId })
    return true
  }

  respondToAutofillSuggestion(requestId: string, action: 'select' | 'dismiss', itemId?: string): boolean {
    const entry = this.pendingAutofillRequests.get(requestId)
    if (!entry) return false
    this.pendingAutofillRequests.delete(requestId)
    if (action === 'select' && itemId) {
      entry.request.select(itemId)
      this.credentialPopulatedGuests.add(entry.webviewId)
    } else {
      entry.request.dismiss()
    }
    this.callbacks.onAutofillSuggestionsCleared?.({ requestId, webviewId: entry.webviewId })
    return true
  }

  async fillSavedCredentialForAgent(
    guest: Electron.WebContents,
    options: { credentialId: string; frameId?: number | [number, number]; processId?: number; submit?: boolean }
  ): Promise<{ filled: boolean; reason?: string }> {
    if (guest.isDestroyed() || !this.nativePasswords) {
      return { filled: false, reason: 'not_found' }
    }
    const securityState = getWebContentsSecurityState(guest)
    if (securityState.level !== 'secure') {
      return { filled: false, reason: 'insecure_context' }
    }
    const resolvedFrameId =
      typeof options.processId === 'number' && typeof options.frameId === 'number'
        ? ([options.processId, options.frameId] as [number, number])
        : options.frameId
    const result = await fillWebContentsSavedCredential(guest, {
      credentialId: options.credentialId,
      ...(resolvedFrameId !== undefined ? { frameId: resolvedFrameId } : {}),
      ...(options.submit !== undefined ? { submit: options.submit } : {})
    })
    if (result.filled && !guest.isDestroyed()) {
      this.credentialPopulatedGuests.add(guest.id)
    }
    return {
      filled: result.filled,
      ...(result.reason ? { reason: result.reason } : {})
    }
  }
}
