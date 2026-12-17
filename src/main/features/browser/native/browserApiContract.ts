import type * as z from 'zod'

import { loggerService } from '@logger'
import type {
  BrowserCertStatusFlagSchema,
  BrowserCredentialSummarySchema,
  BrowserExtensionActionStateSchema,
  BrowserExtensionPermissionsSchema,
  BrowserHistoryItemSchema,
  BrowserMaliciousContentStatusSchema,
  BrowserSecurityLevelSchema
} from '@shared/ipc/schemas/browser'

const logger = loggerService.withContext('BrowserNativeApi')

export const MIN_CHERRY_BROWSER_API_VERSION = '1.0.0'

export type NativeSecurityLevel = 'none' | 'secure' | 'warning' | 'dangerous'

export type NativeCertStatusFlag =
  | 'common-name-invalid'
  | 'date-invalid'
  | 'authority-invalid'
  | 'revoked'
  | 'weak-signature'
  | 'weak-key'
  | 'pinned-key-missing'
  | 'unknown'

export type NativeMaliciousContentStatus = 'none' | 'malware' | 'phishing' | 'unwanted' | 'billing'

export interface NativeSecurityState {
  level: NativeSecurityLevel
  schemeIsCryptographic: boolean
  certStatus: NativeCertStatusFlag[]
  displayedMixedContent: boolean
  ranMixedContent: boolean
  maliciousContentStatus: NativeMaliciousContentStatus
  certificate?: Electron.Certificate
}

export interface NativeNavigationSafetyDetails {
  url: string
  redirectChain: string[]
  webContentsId: number
  isMainFrame: boolean
  initiatorOrigin?: string
}

export interface NativeNavigationSafetyDecision {
  action: 'allow' | 'block' | 'warn'
  threatType?: Exclude<NativeMaliciousContentStatus, 'none'>
}

export interface NativeDownloadPolicyDetails {
  guid: string
  url: string
  urlChain: string[]
  suggestedFilename: string
  mimeType: string
  totalBytes: number
  webContentsId?: number
  dangerType: string
  insecureStatus: string
}

export type NativeDownloadPolicyDecision =
  | { action: 'allow'; savePath?: string; maxBytes?: number }
  | { action: 'prompt'; defaultPath?: string; maxBytes?: number }
  | { action: 'cancel'; reason?: string }

export interface NativeDownloadOptions {
  url: string
  headers?: Record<string, string>
  savePath?: string
  prompt?: boolean
  maxBytes?: number
}

export interface NativeSessionDownloads {
  getAll(): Electron.DownloadItem[]
  getByGuid(guid: string): Electron.DownloadItem | null
}

export interface NativeHistoryItem {
  id: string
  url: string
  title: string
  lastVisitTime: number
  visitCount: number
  typedCount: number
}

export interface NativeHistoryVisit {
  visitId: string
  visitTime: number
  transition: string
  referringVisitId?: string
}

export interface NativeHistoryQueryOptions {
  text?: string
  startTime?: number
  endTime?: number
  maxResults?: number
}

export interface NativeHistoryAddUrlOptions {
  url: string
  title?: string
  visitTime?: number
  transition?: 'link' | 'typed' | 'imported'
}

export interface NativeSessionHistory {
  enable(options?: { recordWebviews?: boolean }): void
  query(options?: NativeHistoryQueryOptions): Promise<NativeHistoryItem[]>
  autocomplete(prefix: string, maxResults?: number): Promise<NativeHistoryItem[]>
  getVisits(url: string): Promise<NativeHistoryVisit[]>
  addUrl(entry: NativeHistoryAddUrlOptions): Promise<void>
  deleteUrl(url: string): Promise<void>
  deleteRange(startTime: number, endTime: number): Promise<void>
  deleteAll(): Promise<void>
  on(event: 'visited', listener: (event: Electron.Event, item: NativeHistoryItem) => void): unknown
  on(
    event: 'visit-removed',
    listener: (event: Electron.Event, info: { allHistory: boolean; urls: string[] }) => void
  ): unknown
  removeListener(event: 'visited', listener: (event: Electron.Event, item: NativeHistoryItem) => void): unknown
  removeListener(
    event: 'visit-removed',
    listener: (event: Electron.Event, info: { allHistory: boolean; urls: string[] }) => void
  ): unknown
}

export interface NativeExtensionActionState {
  title: string
  badgeText: string
  badgeBgColor: string
  badgeTextColor: string
  enabled: boolean
  popupUrl?: string
  iconDataUrl?: string
}

export interface NativeExtensionPermissions {
  apis: string[]
  hosts: string[]
}

export interface NativeExtensionTabMeta {
  windowId?: number
  index?: number
  active?: boolean
}

export interface NativeExtensionBrowserDelegate {
  onActionUpdated?: (extensionId: string, tabId: number | null, state: NativeExtensionActionState) => void
  createTab?: (details: { url?: string; windowId?: number; active: boolean }) => Promise<number> | number
  closeTab?: (tabId: number) => Promise<boolean> | boolean
  activateTab?: (tabId: number) => Promise<boolean> | boolean
}

export interface NativeCredentialSummary {
  id: string
  origin: string
  username: string
  displayName?: string
  createdAt: number
  lastUsedAt?: number
  blockedByUser: boolean
}

export interface NativeCredentialSecret extends NativeCredentialSummary {
  password: string
}

export interface NativePasswordSavePrompt {
  promptId: string
  origin: string
  username: string
  isUpdate: boolean
  accept: () => void
  reject: () => void
  neverForSite: () => void
}

export interface NativeAutofillSuggestionItem {
  id: string
  label: string
  sublabel?: string
  credentialId?: string
}

export interface NativeAutofillSuggestionRequest {
  requestId: string
  frameId: number
  processId?: number
  origin: string
  bounds: { x: number; y: number; width: number; height: number }
  kind: 'username' | 'password'
  items: NativeAutofillSuggestionItem[]
  select: (itemId: string) => void
  dismiss: () => void
}

export type NativeFillFailureReason = 'origin_mismatch' | 'insecure_context' | 'no_login_form' | 'not_found'

export interface NativeFillCredentialResult {
  filled: boolean
  reason?: NativeFillFailureReason
}

export interface NativeSessionPasswords {
  enable(): void
  listSummaries(filter?: { origin?: string }): Promise<NativeCredentialSummary[]>
  getSecret(id: string): Promise<NativeCredentialSecret | null>
  save(entry: {
    origin: string
    username: string
    password: string
    displayName?: string
  }): Promise<NativeCredentialSummary>
  remove(id: string): Promise<void>
  importEntries(
    entries: Array<{ origin: string; username: string; password: string; displayName?: string }>
  ): Promise<{ imported: number; skipped: number }>
  generatePassword(length?: number): string
}

export interface NativeBrowserCapabilities {
  contractVersion: string | undefined
  versionCompatible: boolean
  hasSecurityState: boolean
  hasCertificateViewer: boolean
  hasNavigationSafetyHandler: boolean
  hasCorrelatedDownload: boolean
  hasDownloadPolicyHandler: boolean
  hasSessionDownloads: boolean
  hasSessionHistory: boolean
  hasExtensionsPhase3: boolean
  hasSessionPasswords: boolean
  hasFillSavedCredential: boolean
  allPhase1Supported: boolean
  allPhase2Supported: boolean
  allPhase3Supported: boolean
  allPhase4Supported: boolean
}

// Compile-time assertions locking Electron fork contract types to shared Zod IPC schemas.
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type BrowserHistoryCore = Omit<z.infer<typeof BrowserHistoryItemSchema>, 'favicon'>
type NativeHistoryVisitedListener = (event: Electron.Event, item: NativeHistoryItem) => void
type NativeHistoryVisitRemovedListener = (event: Electron.Event, info: { allHistory: boolean; urls: string[] }) => void
type ExtractNativeHistoryListeners<T> = T extends {
  (event: 'visited', listener: infer V): unknown
  (event: 'visit-removed', listener: infer R): unknown
}
  ? { visited: V; visitRemoved: R }
  : never
type NativeHistoryListeners = ExtractNativeHistoryListeners<NativeSessionHistory['on']>
const _ASSERT_ALIGNED: [
  AssertExact<NativeSecurityLevel, z.infer<typeof BrowserSecurityLevelSchema>>,
  AssertExact<NativeCertStatusFlag, z.infer<typeof BrowserCertStatusFlagSchema>>,
  AssertExact<NativeMaliciousContentStatus, z.infer<typeof BrowserMaliciousContentStatusSchema>>,
  AssertExact<NativeHistoryItem, BrowserHistoryCore>,
  AssertExact<NativeHistoryListeners['visited'], NativeHistoryVisitedListener>,
  AssertExact<NativeHistoryListeners['visitRemoved'], NativeHistoryVisitRemovedListener>,
  AssertExact<NativeExtensionActionState, z.infer<typeof BrowserExtensionActionStateSchema>>,
  AssertExact<NativeExtensionPermissions, z.infer<typeof BrowserExtensionPermissionsSchema>>,
  AssertExact<NativeCredentialSummary, z.infer<typeof BrowserCredentialSummarySchema>>,
  AssertExact<Omit<NativeCredentialSecret, 'password'>, NativeCredentialSummary>
] = [true, true, true, true, true, true, true, true, true, true]
_ASSERT_ALIGNED

function parseSemver(version: string | undefined): [number, number, number] | undefined {
  if (!version) return undefined
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function isContractVersionCompatible(
  actual: string | undefined,
  minimum = MIN_CHERRY_BROWSER_API_VERSION
): boolean {
  const parsedActual = parseSemver(actual)
  const parsedMin = parseSemver(minimum)
  if (!parsedActual || !parsedMin) return false
  if (parsedActual[0] !== parsedMin[0]) return false
  if (parsedActual[1] !== parsedMin[1]) return parsedActual[1] > parsedMin[1]
  return parsedActual[2] >= parsedMin[2]
}

export function detectNativeBrowserCapabilities(
  ses?: Electron.Session,
  wc?: Electron.WebContents
): NativeBrowserCapabilities {
  const versions = process.versions as Record<string, string | undefined>
  const contractVersion = versions['cherry-browser-api']
  const versionCompatible = isContractVersionCompatible(contractVersion)

  const sesRecord = ses as unknown as Record<string, unknown> | undefined
  const wcRecord = wc as unknown as Record<string, unknown> | undefined
  const extensionsRecord =
    typeof sesRecord?.extensions === 'object' && sesRecord.extensions !== null
      ? (sesRecord.extensions as Record<string, unknown>)
      : undefined

  const hasNavigationSafetyHandler = typeof sesRecord?.setNavigationSafetyHandler === 'function'
  const hasDownloadPolicyHandler = typeof sesRecord?.setDownloadPolicyHandler === 'function'
  const hasSessionDownloads =
    typeof sesRecord?.downloads === 'object' &&
    sesRecord.downloads !== null &&
    typeof (sesRecord.downloads as Record<string, unknown>).getAll === 'function'
  const hasSessionHistory =
    typeof sesRecord?.history === 'object' &&
    sesRecord.history !== null &&
    typeof (sesRecord.history as Record<string, unknown>).enable === 'function' &&
    typeof (sesRecord.history as Record<string, unknown>).autocomplete === 'function'
  const hasExtensionsPhase3 =
    Boolean(extensionsRecord) &&
    typeof extensionsRecord?.setBrowserDelegate === 'function' &&
    typeof extensionsRecord?.isExtensionEnabled === 'function' &&
    typeof extensionsRecord?.getPermissions === 'function' &&
    typeof extensionsRecord?.registerTab === 'function' &&
    typeof extensionsRecord?.unregisterTab === 'function' &&
    typeof extensionsRecord?.setExtensionEnabled === 'function' &&
    typeof extensionsRecord?.getActionState === 'function' &&
    typeof extensionsRecord?.triggerAction === 'function' &&
    typeof extensionsRecord?.installCrx === 'function'

  const passwordsRecord =
    typeof sesRecord?.passwords === 'object' && sesRecord.passwords !== null
      ? (sesRecord.passwords as Record<string, unknown>)
      : undefined
  const hasSessionPasswords =
    Boolean(passwordsRecord) &&
    typeof passwordsRecord?.enable === 'function' &&
    typeof passwordsRecord?.listSummaries === 'function' &&
    typeof passwordsRecord?.getSecret === 'function' &&
    typeof passwordsRecord?.save === 'function' &&
    typeof passwordsRecord?.remove === 'function' &&
    typeof passwordsRecord?.importEntries === 'function' &&
    typeof passwordsRecord?.generatePassword === 'function'

  const hasSecurityState = wcRecord ? typeof wcRecord.getSecurityState === 'function' : versionCompatible
  const hasCertificateViewer = wcRecord ? typeof wcRecord.showCertificateViewer === 'function' : versionCompatible
  const hasCorrelatedDownload = wcRecord ? typeof wcRecord.download === 'function' : versionCompatible
  const hasFillSavedCredential = wcRecord ? typeof wcRecord.fillSavedCredential === 'function' : versionCompatible

  const allPhase1Supported =
    versionCompatible &&
    hasNavigationSafetyHandler &&
    hasDownloadPolicyHandler &&
    hasSessionDownloads &&
    hasSecurityState &&
    hasCorrelatedDownload
  const allPhase2Supported = allPhase1Supported && hasSessionHistory
  const allPhase3Supported = allPhase2Supported && hasExtensionsPhase3
  const allPhase4Supported = allPhase3Supported && hasSessionPasswords && hasFillSavedCredential

  return {
    contractVersion,
    versionCompatible,
    hasSecurityState,
    hasCertificateViewer,
    hasNavigationSafetyHandler,
    hasCorrelatedDownload,
    hasDownloadPolicyHandler,
    hasSessionDownloads,
    hasSessionHistory,
    hasExtensionsPhase3,
    hasSessionPasswords,
    hasFillSavedCredential,
    allPhase1Supported,
    allPhase2Supported,
    allPhase3Supported,
    allPhase4Supported
  }
}

export function reportNativeBrowserApiStatus(ses?: Electron.Session): NativeBrowserCapabilities {
  const capabilities = detectNativeBrowserCapabilities(ses)
  if (!capabilities.contractVersion) {
    logger.info(
      'Running without Cherry Electron fork browser APIs (process.versions["cherry-browser-api"] missing); falling back to upstream Electron degradation mode.',
      { capabilities }
    )
  } else if (!capabilities.versionCompatible) {
    logger.warn('Incompatible Cherry Electron fork browser API version; falling back to degraded adapters.', {
      expectedMinimum: MIN_CHERRY_BROWSER_API_VERSION,
      actual: capabilities.contractVersion,
      capabilities
    })
  } else if (!capabilities.allPhase1Supported) {
    logger.warn('Partial Cherry Electron fork browser API surface detected.', { capabilities })
  }
  return capabilities
}
