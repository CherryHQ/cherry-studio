import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { AccountsPortalError, type CherryAccount } from '@cherryinternal/accounts-portal/client'
import { app, clipboard, net, shell } from 'electron'
import { retry } from 'es-toolkit'
import type { infer as Infer, ZodType } from 'zod'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { loggerService } from '@logger'
import { SignatureClient, type SignatureHeaders, type SignatureOptions } from '@main/ai/provider/cherryai'
import { tryGzipJsonBody } from '@main/ai/utils/gzipRequestBody'
import {
  BaseService,
  DependsOn,
  Emitter,
  type Event,
  Injectable,
  Phase,
  ServicePhase,
  Signal
} from '@main/core/lifecycle'
import { t } from '@main/i18n'
import { bindAccount, clearAccount } from '@main/services/analytics/attribution'
import { desktopRegionService } from '@main/services/DesktopRegionService'
import {
  CHERRY_CLOUD_AUTO_MODEL_ID,
  CHERRY_CLOUD_MODEL_GROUP,
  CHERRY_CLOUD_PROVIDER_ID
} from '@shared/data/presets/cherryai'
import {
  createUniqueModelId,
  type EndpointType,
  type ModelCapability,
  parseUniqueModelId
} from '@shared/data/types/model'
import {
  type CherryCloudAccountReceipt,
  type CherryCloudAmdStatus,
  cherryCloudAmdStatusSchema,
  type CherryCloudAutoPolicy,
  type CherryCloudEndpointFact,
  type CherryCloudAccountRefreshResult,
  type CherryCloudLoginResult,
  type CherryCloudRefreshReason,
  type CherryCloudModelSyncResult,
  type CherryCloudPublicPlanCatalog,
  cherryCloudPublicPlanCatalogSchema,
  type CherryCloudStatus
} from '@shared/ipc/schemas/cherryCloud'
import type { WindowId } from '@shared/ipc/types'
import { Sequencer } from '@shared/utils/async'

import { registerCherryCloudAutoRouter } from './auto'
import {
  AUTO_MODEL_POLICY_PATH,
  autoModelRow,
  DEFAULT_AUTO_POLICY_REFRESH_MS,
  type ParsedAutoModelPolicy,
  parseAutoModelPolicy,
  retryAfterMs,
  sameAutoPolicy,
  withAutoModelEntry
} from './autoModelPolicy'
import { cherryAccountCredentialStore } from './CherryAccountCredentialStore'
import { CherryCloudLoopbackCallback } from './CherryCloudLoopbackCallback'
import {
  CLOUD_API_ORIGINS,
  getAccountEdition,
  getTrustedStoredCloudOrigin,
  resolveConfiguredCloudOrigin
} from './cloudOrigin'
import {
  accountSnapshotSchema,
  accountPlansSchema,
  amdDesktopEntryResponseSchema,
  cloudGatewayModelListSchema,
  cloudModelListSchema,
  exchangeDesktopAuthorizationResponseSchema,
  refreshProductSessionResponseSchema
} from './contracts'
import { createDeviceKeyPair, createDeviceSignature, createIdempotencyKey } from './crypto'
import { getMachineCode } from './machineCode'
import { createPortalSignIn } from './portalSignIn'

const logger = loggerService.withContext('CherryCloudService')
const ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000
const CLOUD_CONTROL_REQUEST_TIMEOUT_MS = 30_000
// For 60 seconds after a rotation the server returns the same tokens to the refresh token it consumed.
// A retry sent later is refused and signs the user out, so the last one must start well before that.
const REFRESH_RETRY_WINDOW_MS = 45_000
const REFRESH_ATTEMPT_TIMEOUT_MS = 10_000
const CLOUD_MODEL_SYNC_CACHE_TTL_MS = 60_000
const PORTAL_SIGN_IN_TTL_MS = 10 * 60_000
// `catalog=full` asks for every published model; servers keep the legacy entitled-only list for older clients.
const CLOUD_MODEL_CATALOG_PATH = '/v1/models?limit=1000&catalog=full'
const CLOUD_GATEWAY_CATALOG_PATH = '/v1/gateway/models'
// Aligned with cherry-studio-cloud-api PR #359: only these POST routes accept Content-Encoding: gzip.
const CLOUD_MODEL_INFERENCE_PATHS = new Set(['/v1/messages', '/v1/chat/completions'])
const CLOUD_SIGNED_GZIP_MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024
const CLOUD_GUEST_GZIP_MAX_UNCOMPRESSED_BYTES = 4 * 1024 * 1024
const isCloudModelInferencePost = (method: string, pathname: string) =>
  method === 'POST' && CLOUD_MODEL_INFERENCE_PATHS.has(pathname)
// The gateway catalog is optional: it waits at most 5 s and settles as null 1 s before the sync deadline,
// so a stalled read never fails the entitlement sync in-app use needs.
const CLOUD_GATEWAY_CATALOG_TIMEOUT_MS = 5_000
const CLOUD_GATEWAY_CATALOG_DEADLINE_MARGIN_MS = 1_000
const AMD_MODEL_PROVIDER = 'amd'
type CloudCatalogModel = Infer<typeof cloudModelListSchema>['data'][number]
const isAmdModel = (model: CloudCatalogModel) => model.provider === AMD_MODEL_PROVIDER
const isStandaloneModel = (model: CloudCatalogModel) => model.standalone === true && !isAmdModel(model)
// A refusal without a usable Retry-After holds the model only for the server's one-minute recheck window;
// no hold outlasts a day, so a bogus header cannot block the model, and a later refusal marks it again.
const STANDALONE_QUOTA_FALLBACK_MS = 60_000
const STANDALONE_QUOTA_MAX_MS = 24 * 60 * 60_000
const toModelPreview = (model: CloudCatalogModel) => ({
  id: model.id,
  display_name: model.display_name,
  capabilities: model.capabilities,
  available_features: model.available_features,
  activation_endpoint: model.activation_endpoint ?? undefined
})
// Refusals that change what the account may use; AMD credential rejections are not sign-out signals.
const SYNC_INVALIDATING_FORBIDDEN_CODES = new Set([
  'ENTITLEMENT_INACTIVE',
  'AMD_ACTIVATION_REQUIRED',
  'AMD_CREDENTIAL_INVALID'
])

type CherryCloudRequestInit = Omit<RequestInit, 'body'> & { body?: string }
type CherryCloudDevice = ReturnType<typeof createDeviceKeyPair>
type AuthorizationOperation = {
  controller: AbortController
  cancelled: boolean
  completion: Signal<LoginSettlement>
}
type LoginSettlement = CherryCloudLoginResult | { outcome: 'failed'; error: unknown }
type PendingAuthorization = {
  authorizationId: string
  /** Holds the sign-in state for every region the browser may return from. */
  signIn: CherryAccount
  /** Issuer origins the browser may return from; any other callback belongs to another sign-in. */
  issuers: ReadonlySet<string>
  expiresAt: string
  operation: AuthorizationOperation
  /** Stays in main: windows copy or reopen it through IPC and never read it. */
  authorizationUrl: string
  browserOpenFailed: boolean
}
type ProductSession = {
  apiOrigin: string
  accessToken: string
  accessExpiresAt: number
  refreshToken: string
  sessionId: string
  sessionExpiresAt: number
  deviceId: string
  accountId: string
  displayName: string | null
}
type CherryCloudState = {
  device: CherryCloudDevice | null
  pending: PendingAuthorization | null
  session: ProductSession | null
}
function emptyState(): CherryCloudState {
  return { device: null, pending: null, session: null }
}

export function resolveCherryCloudApiOrigin(): string {
  return resolveConfiguredCloudOrigin() ?? CLOUD_API_ORIGINS[desktopRegionService.getEdition()]
}

/** Maps accounts-portal SDK errors to the login errors the UI already reports. */
function cloudSignInError(error: unknown): unknown {
  if (!(error instanceof AccountsPortalError)) return error
  if (error.code === 'CLIENT_UPGRADE_REQUIRED') return new CherryCloudUpgradeRequiredError()
  if (error.code === 'AUTHORIZATION_INVALID') return new CherryCloudAuthorizationRejectedError()
  if (
    error.code === 'network_error' ||
    error.code === 'config_unavailable' ||
    error.code === 'region_unavailable' ||
    error.status >= 500
  ) {
    return new CherryCloudLoginUnavailableError()
  }
  return error
}

/** Issuers a sign-in may return from: its authorization page, plus the switch target's on `/app/start`. */
function signInIssuers(startUrl: string): ReadonlySet<string> {
  const start = new URL(startUrl)
  const pages = start.pathname.endsWith('/app/start')
    ? [start.searchParams.get('authorize'), start.searchParams.get('switch')]
    : [startUrl]
  return new Set(pages.flatMap((page) => (page && URL.canParse(page) ? [new URL(page).origin] : [])))
}

function platformName(): 'darwin' | 'windows' | 'linux' {
  if (process.platform === 'darwin' || process.platform === 'linux') return process.platform
  if (process.platform === 'win32') return 'windows'
  throw new Error(`Cherry Cloud login is not supported on ${process.platform}`)
}

function accessExpiresAt(expiresIn: number): number {
  return Date.now() + expiresIn * 1000
}

/** The server refused a browser sign-in: expired, already used, or the account cannot sign in. */
class CherryCloudAuthorizationRejectedError extends Error {
  constructor() {
    super('Cherry Cloud rejected the desktop authorization')
    this.name = 'CherryCloudAuthorizationRejectedError'
  }
}

export class CherryCloudLoginUnavailableError extends Error {
  constructor() {
    super('Cherry Cloud login service is unavailable')
    this.name = 'CherryCloudLoginUnavailableError'
  }
}

export class CherryCloudUpgradeRequiredError extends Error {
  constructor() {
    super('Update Cherry Studio to sign in to Cherry Cloud')
    this.name = 'CherryCloudUpgradeRequiredError'
  }
}

export class CherryCloudPortalOpenError extends Error {
  constructor(cause: unknown) {
    super('Cherry Cloud account portal could not be opened', { cause })
    this.name = 'CherryCloudPortalOpenError'
  }
}

export class CherryCloudAmdEntryError extends Error {
  constructor(reason: string) {
    super(`AMD entry could not be opened: ${reason}`)
    this.name = 'CherryCloudAmdEntryError'
  }
}

class CherryCloudSessionRequiredError extends Error {
  constructor() {
    super('Cherry Cloud account is not signed in')
    this.name = 'CherryCloudSessionRequiredError'
  }
}

class CherryCloudRefreshError extends Error {
  constructor(readonly response: Response) {
    super(`Cherry Cloud session refresh failed (${response.status})`)
    this.name = 'CherryCloudRefreshError'
  }
}

/** Why the client signed the user out without being asked to; each reason gets its own notice. */
type SignOutReason = 'expired' | 'revoked' | 'disabled'

function signOutReason(response: Response): SignOutReason {
  return response.headers.get('Cherry-Error-Code') === 'SESSION_EXPIRED' ? 'expired' : 'revoked'
}

function isAccountDisabled(response: Response): boolean {
  return response.headers.get('Cherry-Error-Code') === 'ACCOUNT_DISABLED'
}

function requiresLogin(response: Response): boolean {
  const code = response.headers.get('Cherry-Error-Code')
  return response.status === 401 && (code === 'SESSION_EXPIRED' || code === 'REAUTH_REQUIRED')
}

function isQuotaRefusal(response: Response): boolean {
  return response.status === 429 && response.headers.get('Cherry-Error-Code') === 'QUOTA_EXHAUSTED'
}

function quotaRetryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'))
  return Number.isInteger(seconds) && seconds > 0
    ? Math.min(seconds * 1000, STANDALONE_QUOTA_MAX_MS)
    : STANDALONE_QUOTA_FALLBACK_MS
}

function requestedModelId(body: string | undefined): string | null {
  try {
    const model = (JSON.parse(body ?? '') as { model?: unknown } | null)?.model
    return typeof model === 'string' ? model : null
  } catch {
    return null
  }
}

/** The longest wait before each retry: none, then 1, 2, 4, 8 and 16 seconds. */
function refreshRetryDelayMs(attempt: number): number {
  return attempt === 0 ? 0 : 1000 * 2 ** (attempt - 1)
}

function discardResponse(response: Response): void {
  void response.body?.cancel().catch(() => undefined)
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function sessionRequiredResponse(error: CherryCloudSessionRequiredError): Response {
  return new Response(
    JSON.stringify({
      type: 'error',
      error: { type: 'authentication_error', message: error.message }
    }),
    { status: 401, headers: { 'Content-Type': 'application/json' } }
  )
}

@Injectable('CherryCloudService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['PowerService'])
export class CherryCloudService extends BaseService {
  private readonly _onStatusChanged = new Emitter<CherryCloudStatus>()
  public readonly onStatusChanged: Event<CherryCloudStatus> = this._onStatusChanged.event
  private readonly _onCredentialsRefreshed = new Emitter<void>()
  public readonly onCredentialsRefreshed: Event<void> = this._onCredentialsRefreshed.event
  private cloudState = emptyState()
  private machineCode: string | null = null
  private lifecycleGeneration = 0
  private authorizationOperation: AuthorizationOperation | null = null
  private loginPromise: { operation: AuthorizationOperation; promise: Promise<CherryCloudLoginResult> } | null = null
  private subscriptionPromise: Promise<void> | null = null
  private amdEntryPromise: Promise<void> | null = null
  private revision = 0
  private readonly accountRefreshQueue = new Sequencer()
  private readonly accountRefreshes = new Set<AbortController>()
  private queuedAccountRefresh: { scopeId: string; promise: Promise<CherryCloudAccountRefreshResult> } | null = null
  private receiptReason: CherryCloudRefreshReason = 'initial'
  private accountFact: CherryCloudAccountReceipt['account'] = { freshness: 'unknown', error: null }
  private modelFact: CherryCloudAccountReceipt['models'] = { freshness: 'unknown', error: null }
  private plansFact: CherryCloudAccountReceipt['plans'] = { freshness: 'unknown', error: null }
  private refreshPromise: { session: ProductSession; promise: Promise<ProductSession> } | null = null
  private modelSyncPromise: {
    controller: AbortController
    generation: number
    promise: Promise<CherryCloudModelSyncResult>
  } | null = null
  private modelSyncCache: {
    generation: number
    syncedAt: number
    result: CherryCloudModelSyncResult
  } | null = null
  /** Counts snapshot drops, so a refresh that was reading during one does not cache what it read. */
  private modelSnapshotDrops = 0
  private autoPolicyCache: {
    generation: number
    origin: string
    fetchedAt: number
    refreshMs: number
    policy: CherryCloudAutoPolicy | null
    /** The read that produced this policy. */
    seq: number
  } | null = null
  private autoPolicyRetry: { generation: number; seq: number; until: number } | null = null
  private autoPolicyRead: { generation: number; controller: AbortController; promise: Promise<unknown> } | null = null
  private autoPolicySeq = 0
  // Reads numbered at or below this never replace the cache: a newer read finished first, or entitlements changed.
  private autoPolicyCommittedSeq = 0
  private autoPolicyEpoch = 0
  // The first policy read numbered at or above this started after the latest plans read answered.
  private autoPolicyPlansFloor = 0
  private sessionGeneration = 0
  private quotaRefusalRefresh: { scopeId: string; promise: Promise<void> } | null = null
  private standaloneModelIds = new Set<string>()
  /** Refused standalone models, by Cloud model ID, until the wall-clock time their own pool recovers. */
  private readonly standaloneQuotaRefusals = new Map<string, number>()
  private standaloneQuotaTimer: ReturnType<typeof setTimeout> | null = null
  private loopbackCallback: CherryCloudLoopbackCallback | null = null
  private pendingExpiryTimer: ReturnType<typeof setTimeout> | null = null
  private sessionExpiryTimer: ReturnType<typeof setTimeout> | null = null
  private exchangePromise: {
    authorizationId: string
    state: string
    promise: Promise<string | null>
  } | null = null

  protected async onInit(): Promise<void> {
    registerCherryCloudAutoRouter()
    this.lifecycleGeneration += 1
    this.registerDisposable(() => {
      this.authorizationOperation?.controller.abort()
      this.authorizationOperation = null
      this.invalidateModelSync()
      this.loopbackCallback?.dispose()
      this.loopbackCallback = null
      this.clearPendingExpiryTimer()
      this.clearSessionExpiryTimer()
    })
    // A plan can end while the machine sleeps, so the snapshot taken before sleep is not reused.
    this.registerDisposable(application.get('PowerService').onResume(() => this.dropModelSnapshots()))
    // The Auto row's name is localized, so a language change renames it without waiting for the next policy read.
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('app.language', () => {
        const policy = this.cachedAutoPolicy()
        if (policy) this.reconcileAutoModel(policy)
      })
    )
    await this.restoreSession()
    if (this.cloudState.session) void this.syncEntitledModels().catch(() => undefined)
  }

  private bindAnalytics(session: ProductSession) {
    if (getAccountEdition(session.apiOrigin) === 'cn') {
      const { sessionId, accountId } = session
      bindAccount('cherryai', accountId, async (request) => {
        if (this.cloudState.session?.sessionId !== sessionId) throw new Error('Session changed')
        return this.authenticatedFetch('/api/v1/account/experiments/bind', request)
      })
    }
  }

  protected onStop(): void {
    const operation = this.authorizationOperation
    if (operation) operation.cancelled = true
    this.lifecycleGeneration += 1
    this.invalidateAccountRefreshes()
    this.revision += 1
    this.exchangePromise = null
    this.refreshPromise = null
    this.invalidateModelSync()
    this.clearPendingExpiryTimer()
    this.clearSessionExpiryTimer()
    this.loopbackCallback?.dispose()
    this.loopbackCallback = null
    if (this.cloudState.session) {
      clearAccount('cherryai')
      this.sessionGeneration += 1
    }
    this.cloudState = emptyState()
    this.machineCode = null
    this.resetAccountFacts()
    if (operation) {
      this.settleAuthorization(operation, { outcome: 'stopped', status: this.currentStatus() })
      operation.controller.abort()
    }
    this.authorizationOperation = null
    this.loginPromise = null
    this.subscriptionPromise = null
    this.amdEntryPromise = null
  }

  protected async onDestroy(): Promise<void> {
    this.settleActiveAuthorization('stopped')
    this._onStatusChanged.dispose()
    this._onCredentialsRefreshed.dispose()
  }

  public async getStatus(): Promise<CherryCloudStatus> {
    await this.pruneExpiredState()
    return this.currentStatus()
  }

  public getApiOrigin(): string {
    return this.cloudState.session?.apiOrigin ?? resolveCherryCloudApiOrigin()
  }

  // The account center must stay on the API origin, where browser sign-in sets its session cookie.
  public getAccountOrigin(): string {
    return this.getApiOrigin()
  }

  public startLogin(): Promise<CherryCloudLoginResult> {
    if (this.loginPromise) return this.loginPromise.promise
    const operation: AuthorizationOperation = {
      controller: new AbortController(),
      cancelled: false,
      completion: new Signal<LoginSettlement>()
    }
    this.authorizationOperation = operation
    const login = Promise.resolve(operation.completion)
      .then((result) => {
        if (result.outcome === 'failed') throw result.error
        return result
      })
      .finally(() => {
        if (this.loginPromise?.promise === login) this.loginPromise = null
        operation.completion.dispose()
      })
    this.loginPromise = { operation, promise: login }
    void this.createLogin(operation)
      .then((status) => {
        if (status.phase === 'signed-in') this.settleAuthorization(operation, { outcome: 'signed-in', status })
      })
      .catch((error) => this.settleAuthorization(operation, { outcome: 'failed', error }))
    return login
  }

  public async cancelLogin(): Promise<CherryCloudStatus> {
    const operation = this.authorizationOperation
    if (!operation) return this.getStatus()
    operation.cancelled = true
    const pending = this.cloudState.pending
    if (pending?.operation === operation) this.clearPendingAuthorization(pending, 'cancelled')
    else {
      this.authorizationOperation = null
      operation.controller.abort()
      this.settleAuthorization(operation, { outcome: 'cancelled', status: this.currentStatus() })
    }
    this.loopbackCallback?.dispose()
    this.loopbackCallback = null
    return this.currentStatus()
  }

  private settleAuthorization(operation: AuthorizationOperation, result: LoginSettlement): void {
    if (operation.completion.isResolved) return
    if (this.loginPromise?.operation === operation) this.loginPromise = null
    operation.completion.resolve(result)
    if (this.authorizationOperation === operation) this.authorizationOperation = null
  }

  private settleActiveAuthorization(outcome: 'stopped'): void {
    const operation = this.authorizationOperation
    if (!operation) return
    operation.cancelled = true
    this.settleAuthorization(operation, { outcome, status: this.currentStatus() })
    operation.controller.abort()
  }

  private async createLogin(operation: AuthorizationOperation): Promise<CherryCloudStatus> {
    const lifecycleGeneration = this.lifecycleGeneration
    const current = await this.getStatus()
    this.assertLifecycleGeneration(lifecycleGeneration)
    this.assertAuthorizationOperation(operation)
    if (current.phase !== 'signed-out') return current

    const machineCode = await getMachineCode()
    this.assertLifecycleGeneration(lifecycleGeneration)
    this.assertAuthorizationOperation(operation)
    this.machineCode = machineCode
    const device = this.getOrCreateDevice()
    // The signed-in region is known only once the browser returns; until then use the device's region.
    const provisionalOrigin = resolveCherryCloudApiOrigin()
    const loopbackCallback = await this.openLoopbackCallback(lifecycleGeneration, operation, provisionalOrigin)
    if (this.lifecycleGeneration !== lifecycleGeneration) {
      loopbackCallback.dispose()
      if (this.loopbackCallback === loopbackCallback) this.loopbackCallback = null
      this.assertLifecycleGeneration(lifecycleGeneration)
    }
    let pending: PendingAuthorization | null = null

    try {
      const signIn = createPortalSignIn(loopbackCallback.port, operation.controller.signal)
      const started = await signIn.beginSignIn().catch((error: unknown) => {
        throw cloudSignInError(error)
      })
      this.assertLifecycleGeneration(lifecycleGeneration)
      this.assertAuthorizationOperation(operation)
      const expiresAt = new Date(Date.now() + PORTAL_SIGN_IN_TTL_MS).toISOString()
      loopbackCallback.setExpiresAt(expiresAt)
      pending = {
        authorizationId: randomUUID(),
        signIn,
        issuers: signInIssuers(started.url),
        expiresAt,
        operation,
        authorizationUrl: started.url,
        browserOpenFailed: false
      }
      this.cloudState = { ...this.cloudState, device, pending }
      this.schedulePendingExpiry(pending)
      this.emitStatus()

      await this.openLoginBrowser(pending)
      this.assertLifecycleGeneration(lifecycleGeneration)
      if (!operation.completion.isResolved) this.assertAuthorizationOperation(operation)
    } catch (error) {
      if (operation.completion.isResolved) return this.currentStatus()
      loopbackCallback.dispose()
      if (this.loopbackCallback === loopbackCallback) this.loopbackCallback = null
      if (pending) this.clearPendingAuthorization(pending, null)
      else {
        operation.controller.abort()
        if (this.authorizationOperation === operation) this.authorizationOperation = null
      }
      this.assertLifecycleGeneration(lifecycleGeneration)
      throw error
    }

    return this.currentStatus()
  }

  /** A browser that will not open leaves the sign-in waiting: its link works in any browser on this machine. */
  private async openLoginBrowser(pending: PendingAuthorization): Promise<boolean> {
    const opened = await abortable(
      shell.openExternal(pending.authorizationUrl),
      AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)
    ).then(
      () => true,
      (error: unknown) => {
        logger.warn('Cherry Cloud sign-in could not open the browser', {
          reason: error instanceof Error ? error.name : typeof error
        })
        return false
      }
    )
    if (this.cloudState.pending === pending && pending.browserOpenFailed === opened) {
      pending.browserOpenFailed = !opened
      this.emitStatus()
    }
    return opened
  }

  public async copyLoginLink(): Promise<{ outcome: 'copied' | 'inactive' }> {
    await this.pruneExpiredState()
    const pending = this.cloudState.pending
    if (!pending) return { outcome: 'inactive' }
    await clipboard.writeText(pending.authorizationUrl)
    return { outcome: 'copied' }
  }

  public async reopenLoginBrowser(): Promise<{ outcome: 'opened' | 'failed' | 'inactive' }> {
    await this.pruneExpiredState()
    const pending = this.cloudState.pending
    if (!pending) return { outcome: 'inactive' }
    return { outcome: (await this.openLoginBrowser(pending)) ? 'opened' : 'failed' }
  }

  private async openLoopbackCallback(
    lifecycleGeneration: number,
    operation: AuthorizationOperation,
    apiOrigin: string
  ): Promise<CherryCloudLoopbackCallback> {
    this.loopbackCallback?.dispose()
    const receiver = await CherryCloudLoopbackCallback.open(async (url) => {
      const accountId = await this.handleCallback(url)
      if (this.loopbackCallback === receiver) this.loopbackCallback = null
      return accountId
    }, apiOrigin)
    if (this.lifecycleGeneration !== lifecycleGeneration) {
      receiver.dispose()
      this.assertLifecycleGeneration(lifecycleGeneration)
    }
    if (!this.isAuthorizationOperationActive(operation)) {
      receiver.dispose()
      throw new Error('Cherry Cloud authorization is no longer active')
    }
    this.loopbackCallback = receiver
    return receiver
  }

  private getOrCreateDevice(): CherryCloudDevice {
    if (this.cloudState.device) return this.cloudState.device

    const stored = cherryAccountCredentialStore.get()
    if (stored) {
      const device = { publicKey: stored.devicePublicKey, privateKey: stored.devicePrivateKey }
      this.cloudState = { ...this.cloudState, device }
      return device
    }

    const device = createDeviceKeyPair()
    cherryAccountCredentialStore.replace({
      version: 1,
      devicePublicKey: device.publicKey,
      devicePrivateKey: device.privateKey,
      session: null
    })
    this.cloudState = { ...this.cloudState, device }
    return device
  }

  /** Resolves to the account this callback signed in, or null when it signed nobody in. */
  private async handleCallback(url: URL): Promise<string | null> {
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/cloud-auth/callback') {
      throw new Error('Invalid Cherry Cloud callback')
    }

    const pending = this.cloudState.pending
    const callbackState = url.searchParams.get('state')
    const issuer = url.searchParams.get('iss')
    if (
      !pending ||
      !callbackState ||
      (issuer && !pending.issuers.has(URL.canParse(issuer) ? new URL(issuer).origin : issuer))
    ) {
      throw new Error('Cherry Cloud callback does not match an active authorization')
    }

    if (this.exchangePromise?.authorizationId === pending.authorizationId) {
      if (this.exchangePromise.state === callbackState) return this.exchangePromise.promise
      // Another callback is being checked; a stray one must not cancel the sign-in it belongs to.
      await this.exchangePromise.promise.catch(() => undefined)
      return this.handleCallback(url)
    }

    if (Date.parse(pending.expiresAt) <= Date.now()) {
      this.clearPendingAuthorization(pending, 'expired')
      throw new Error('Cherry Cloud authorization has expired')
    }

    const exchange = this.exchangeCallback(pending, url).finally(() => {
      if (this.exchangePromise?.promise === exchange) this.exchangePromise = null
    })
    this.exchangePromise = {
      authorizationId: pending.authorizationId,
      state: callbackState,
      promise: exchange
    }
    return exchange
  }

  private async exchangeCallback(pending: PendingAuthorization, callback: URL): Promise<string | null> {
    try {
      await pending.signIn.completeSignIn(callback.toString())
    } catch (error) {
      // The SDK checked the OIDC state: a result for another sign-in leaves this one pending.
      if (
        error instanceof AccountsPortalError &&
        (error.code === 'state_mismatch' || error.code === 'no_pending_sign_in')
      ) {
        throw new Error('Cherry Cloud callback does not match an active authorization')
      }
      if (callback.searchParams.has('error')) {
        this.clearPendingAuthorization(pending)
        return null
      }
      this.failAuthorization(pending, cloudSignInError(error))
      return null
    }
    try {
      // A sign-in cancelled while its tokens were being redeemed never reaches Cloud.
      if (!this.isPendingAuthorizationActive(pending)) throw new Error('Cherry Cloud authorization is no longer active')
      // config-service names the region's Cloud API; identity tokens go only to an origin this build trusts.
      const apiOrigin = getTrustedStoredCloudOrigin(pending.signIn.getRegion()?.endpoints.cloudApiOrigin)
      if (!apiOrigin) throw new Error('Cherry Cloud region is not trusted by this build')
      this.loopbackCallback?.setCompletionOrigin(apiOrigin)
      const device = this.cloudState.device
      if (!device || !this.machineCode) throw new Error('Cherry Cloud device credentials are unavailable')
      const entry = await pending.signIn
        .enterCloud({
          publicKey: device.publicKey,
          machineCode: this.machineCode,
          platform: platformName(),
          clientVersion: app.getVersion().replace(/^v/, '')
        })
        .catch((error: unknown) => {
          throw cloudSignInError(error)
        })
      const exchanged = exchangeDesktopAuthorizationResponseSchema.parse({
        token_set: entry.tokenSet,
        account: entry.account
      })
      if (!this.isPendingAuthorizationActive(pending)) throw new Error('Cherry Cloud authorization is no longer active')

      const tokenSet = exchanged.token_set
      const session = {
        apiOrigin,
        accessToken: tokenSet.access_token,
        accessExpiresAt: accessExpiresAt(tokenSet.expires_in),
        refreshToken: tokenSet.refresh_token,
        sessionId: tokenSet.session_id,
        sessionExpiresAt: Date.parse(tokenSet.session_expires_at),
        deviceId: exchanged.account.device.id,
        accountId: exchanged.account.account.id,
        displayName: exchanged.account.account.display_name ?? null
      }
      this.persistSession(device, session)
      this.applyAccountRegion(session.apiOrigin)
      this.clearPendingExpiryTimer()
      if (this.authorizationOperation === pending.operation) this.authorizationOperation = null
      this.invalidateModelSync()
      this.sessionGeneration += 1
      this.invalidateAccountRefreshes()
      this.resetAccountFacts()
      this.cloudState = {
        ...this.cloudState,
        pending: null,
        session
      }
      this.scheduleSessionExpiry(session)
      this.emitStatus()
      this.settleAuthorization(pending.operation, { outcome: 'signed-in', status: this.currentStatus() })
      application.get('MainWindowService').showMainWindow()
      void application
        .get('ApiGatewayService')
        .start()
        .catch((error) => {
          logger.warn('API Gateway did not start after Cherry Cloud login', {
            reason: error instanceof Error ? error.message : String(error)
          })
        })
      void this.syncEntitledModels().catch(() => undefined)
      this.bindAnalytics(session)
      return session.accountId
    } catch (error) {
      this.failAuthorization(pending, error)
      return null
    }
  }

  private isPendingAuthorizationActive(pending: PendingAuthorization): boolean {
    return (
      this.isAuthorizationOperationActive(pending.operation) &&
      this.cloudState.pending === pending &&
      Date.parse(pending.expiresAt) > Date.now()
    )
  }

  /** Ends a sign-in that could not be completed; a cancelled one ends quietly. */
  private failAuthorization(pending: PendingAuthorization, error: unknown): void {
    this.clearPendingAuthorization(pending, null)
    if (pending.operation.cancelled) return
    this.settleAuthorization(
      pending.operation,
      error instanceof CherryCloudAuthorizationRejectedError
        ? { outcome: 'rejected', status: this.currentStatus() }
        : { outcome: 'failed', error }
    )
    if (error instanceof CherryCloudAuthorizationRejectedError) this.reportSignOut('login_rejected')
    throw error
  }

  private clearPendingAuthorization(
    pending: PendingAuthorization,
    outcome: 'cancelled' | 'expired' | 'rejected' | null = 'rejected'
  ): void {
    const current = this.cloudState.pending
    if (!current || current.authorizationId !== pending.authorizationId) return

    this.clearPendingExpiryTimer()
    current.operation.controller.abort()
    if (this.authorizationOperation === current.operation) this.authorizationOperation = null
    this.cloudState = { ...this.cloudState, pending: null }
    this.emitStatus()
    if (outcome) this.settleAuthorization(current.operation, { outcome, status: this.currentStatus() })
  }

  private schedulePendingExpiry(pending: PendingAuthorization): void {
    this.clearPendingExpiryTimer()
    const remaining = Date.parse(pending.expiresAt) - Date.now()
    const timer = setTimeout(
      () => {
        if (this.cloudState.pending !== pending) return
        if (Date.parse(pending.expiresAt) > Date.now()) {
          this.schedulePendingExpiry(pending)
          return
        }
        this.loopbackCallback?.dispose()
        this.loopbackCallback = null
        this.clearPendingAuthorization(pending, 'expired')
      },
      Math.max(0, Math.min(remaining, 2_147_483_647))
    )
    timer.unref()
    this.pendingExpiryTimer = timer
  }

  private clearPendingExpiryTimer(): void {
    if (!this.pendingExpiryTimer) return
    clearTimeout(this.pendingExpiryTimer)
    this.pendingExpiryTimer = null
  }

  private scheduleSessionExpiry(session: ProductSession): void {
    this.clearSessionExpiryTimer()
    const remaining = session.sessionExpiresAt - Date.now()
    const timer = setTimeout(
      () => {
        if (this.cloudState.session !== session) return
        if (session.sessionExpiresAt > Date.now()) {
          this.scheduleSessionExpiry(session)
          return
        }
        void this.clearSession(session, 'expired').catch((error) => {
          logger.warn('Cherry Cloud Session expiry cleanup failed', {
            reason: error instanceof Error ? error.message : String(error)
          })
        })
      },
      Math.max(0, Math.min(remaining, 2_147_483_647))
    )
    timer.unref()
    this.sessionExpiryTimer = timer
  }

  private clearSessionExpiryTimer(): void {
    if (!this.sessionExpiryTimer) return
    clearTimeout(this.sessionExpiryTimer)
    this.sessionExpiryTimer = null
  }

  private assertLifecycleGeneration(expected: number): void {
    if (this.lifecycleGeneration !== expected) throw new Error('Cherry Cloud service stopped during login')
  }

  private isAuthorizationOperationActive(operation: AuthorizationOperation): boolean {
    return this.authorizationOperation === operation && !operation.controller.signal.aborted
  }

  private assertAuthorizationOperation(operation: AuthorizationOperation): void {
    if (!this.isAuthorizationOperationActive(operation)) {
      throw new Error('Cherry Cloud authorization is no longer active')
    }
  }

  public getCurrentScopeId(): string {
    return `${this.lifecycleGeneration}:${this.sessionGeneration}`
  }

  public getAccessTokenRefreshAt(): number | null {
    const session = this.cloudState.session
    return session ? session.accessExpiresAt - ACCESS_TOKEN_REFRESH_SKEW_MS : null
  }

  public isCurrentScope(scopeId: string): boolean {
    return scopeId === this.getCurrentScopeId()
  }

  private currentStatus(): CherryCloudStatus {
    const scope = { scopeId: this.getCurrentScopeId(), revision: this.revision }
    if (this.cloudState.session) {
      const { accountId, displayName } = this.cloudState.session
      return { ...scope, phase: 'signed-in', accountId, displayName }
    }
    if (this.cloudState.pending) {
      const browserOpenFailed = this.cloudState.pending.browserOpenFailed ? { browserOpenFailed: true } : {}
      return { ...scope, phase: 'authorizing', accountId: null, displayName: null, ...browserOpenFailed }
    }
    return { ...scope, phase: 'signed-out', accountId: null, displayName: null }
  }

  private emitStatus(): void {
    this.revision += 1
    const status = this.currentStatus()
    application.get('IpcApiService').broadcast('cherry_cloud.status_changed', status)
    this._onStatusChanged.fire(status)
    application.get('IpcApiService').broadcast('cherry_cloud.account_changed', this.getAccountReceipt())
  }

  public getAccountReceipt(): CherryCloudAccountReceipt {
    return {
      status: this.currentStatus(),
      reason: this.receiptReason,
      account: this.accountFact,
      models: this.modelFact,
      plans: this.plansFact,
      autoPolicyFollowsPlans: this.autoPolicyFollowsPlans()
    }
  }

  private resetAccountFacts(): void {
    this.accountFact = { freshness: 'unknown', error: null }
    this.modelFact = { freshness: 'unknown', error: null }
    this.plansFact = { freshness: 'unknown', error: null }
    this.receiptReason = 'initial'
    this.standaloneQuotaRefusals.clear()
    this.clearStandaloneQuotaTimer()
  }

  private failedFact<T>(fact: CherryCloudEndpointFact<T>, error: unknown): CherryCloudEndpointFact<T> {
    const message = error instanceof Error ? error.message : String(error)
    return fact.freshness === 'unknown'
      ? { freshness: 'unknown', error: message }
      : { freshness: 'stale', value: fact.value, observedRevision: fact.observedRevision, error: message }
  }

  private publishAccountReceipt(reason: CherryCloudRefreshReason): CherryCloudAccountReceipt {
    this.revision += 1
    this.receiptReason = reason
    const receipt = this.getAccountReceipt()
    application.get('IpcApiService').broadcast('cherry_cloud.account_changed', receipt)
    return receipt
  }

  public async refreshAccount({
    scopeId,
    reason,
    signal
  }: {
    scopeId: string
    reason: Exclude<CherryCloudRefreshReason, 'models'>
    signal?: AbortSignal
  }): Promise<CherryCloudAccountRefreshResult> {
    const interrupted = (): CherryCloudAccountRefreshResult => ({
      outcome: !this.isCurrentScope(scopeId) ? 'superseded' : 'aborted',
      status: this.currentStatus()
    })
    if (signal?.aborted) return interrupted()
    // A late request from a previous account must not take the queued slot from the current one.
    if (!this.isCurrentScope(scopeId)) return interrupted()
    // A refresh that has not started yet reads after every caller asked, so later callers share it.
    const queued = this.queuedAccountRefresh
    const run = queued?.scopeId === scopeId ? queued.promise : this.queueAccountRefresh(scopeId, reason)
    if (!signal) return run
    try {
      return await abortable(run, signal)
    } catch (error) {
      if (signal.aborted) return interrupted()
      throw error
    }
  }

  private queueAccountRefresh(
    scopeId: string,
    reason: Exclude<CherryCloudRefreshReason, 'models'>
  ): Promise<CherryCloudAccountRefreshResult> {
    const controller = new AbortController()
    this.accountRefreshes.add(controller)
    let deadline = controller.signal
    const interrupted = (): CherryCloudAccountRefreshResult => ({
      outcome: !this.isCurrentScope(scopeId) ? 'superseded' : 'aborted',
      status: this.currentStatus()
    })
    const task = this.accountRefreshQueue.queue(async (): Promise<CherryCloudAccountRefreshResult> => {
      if (this.queuedAccountRefresh?.promise === run) this.queuedAccountRefresh = null
      if (!this.isCurrentScope(scopeId)) return { outcome: 'superseded', status: this.currentStatus() }
      if (controller.signal.aborted) return interrupted()
      // The budget starts at the head of the queue, so waiting behind a slow Cloud read cannot spend it.
      const deadlineAt = performance.now() + CLOUD_CONTROL_REQUEST_TIMEOUT_MS
      deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)])
      await this.pruneExpiredState()
      if (!this.isCurrentScope(scopeId)) return { outcome: 'superseded', status: this.currentStatus() }
      if (!this.cloudState.session) return { outcome: 'signed-out', status: this.currentStatus() }
      const generation = this.sessionGeneration
      const snapshotDrops = this.modelSnapshotDrops
      const plansRead = this.getAuthenticatedJson('/api/v1/account/plans', accountPlansSchema, { signal: deadline })
      // The policy is read again once the plans answer, so it sees any plan they show. Only the policy waits for
      // them; this refresh and the syncs queued behind it never wait for the policy.
      void plansRead
        .catch(() => undefined)
        .then(() => {
          if (!this.isCurrentScope(scopeId)) return
          this.autoPolicyPlansFloor = this.autoPolicySeq + 1
          void this.readAutoPolicy(true)
        })
      const results = await abortable(
        Promise.allSettled([
          this.getAuthenticatedJson('/api/v1/account', accountSnapshotSchema, { signal: deadline }),
          this.getAuthenticatedJson(CLOUD_MODEL_CATALOG_PATH, cloudModelListSchema, {
            headers: { 'anthropic-version': '2023-06-01' },
            signal: deadline
          }),
          plansRead,
          this.getGatewayCatalog(deadline, deadlineAt)
        ]),
        deadline
      )
      if (!this.isCurrentScope(scopeId)) return { outcome: 'superseded', status: this.currentStatus() }
      deadline.throwIfAborted()
      const [account, catalog, plans, gatewayCatalog] = results
      const nextRevision = this.revision + 1
      const nextAccount: CherryCloudAccountReceipt['account'] =
        account.status === 'fulfilled'
          ? { freshness: 'fresh' }
          : {
              freshness: this.accountFact.freshness === 'unknown' ? 'unknown' : 'stale',
              error: account.reason instanceof Error ? account.reason.message : String(account.reason)
            }
      let nextModels: CherryCloudAccountReceipt['models']
      let nextCache: typeof this.modelSyncCache = null
      let succeeded = results.every((result) => result.status === 'fulfilled')
      if (account.status === 'fulfilled' && catalog.status === 'fulfilled') {
        try {
          const value = withAutoModelEntry(
            this.projectEntitledModels(
              account.value,
              catalog.value,
              gatewayCatalog.status === 'fulfilled' ? gatewayCatalog.value : null
            ),
            this.cachedAutoPolicy(generation)
          )
          nextCache = { generation, syncedAt: performance.now(), result: value }
          nextModels = { freshness: 'fresh', value, observedRevision: nextRevision }
        } catch (error) {
          nextModels = this.failedFact(this.modelFact, error)
          succeeded = false
        }
      } else {
        nextModels = this.failedFact(
          this.modelFact,
          account.status === 'rejected'
            ? account.reason
            : catalog.status === 'rejected'
              ? catalog.reason
              : 'Model catalog unavailable'
        )
      }
      const nextPlans: CherryCloudAccountReceipt['plans'] =
        plans.status === 'fulfilled'
          ? { freshness: 'fresh', value: plans.value, observedRevision: nextRevision }
          : this.failedFact(this.plansFact, plans.reason)
      this.accountFact = nextAccount
      this.modelFact = nextModels
      this.plansFact = nextPlans
      // A refusal or a resume dropped the snapshot while these reads ran, so the next check reads again.
      this.modelSyncCache = snapshotDrops === this.modelSnapshotDrops ? nextCache : null
      const receipt = this.publishAccountReceipt(reason)
      return { outcome: succeeded ? 'refreshed' : 'failed', receipt }
    })
    const run = (async (): Promise<CherryCloudAccountRefreshResult> => {
      try {
        return await abortable(task, controller.signal)
      } catch (error) {
        if (deadline.aborted || !this.isCurrentScope(scopeId)) return interrupted()
        throw error
      } finally {
        this.accountRefreshes.delete(controller)
      }
    })()
    this.queuedAccountRefresh = { scopeId, promise: run }
    return run
  }

  public async startSubscription(senderId: WindowId | null): Promise<void> {
    const generation = this.lifecycleGeneration
    const status = await this.getStatus()
    const sender = senderId ? application.get('WindowManager').getWindow(senderId) : undefined
    if (
      !sender ||
      sender.isDestroyed() ||
      generation !== this.lifecycleGeneration ||
      !this.isCurrentScope(status.scopeId)
    )
      return
    if (!this.subscriptionPromise) {
      const subscription = this.startSubscriptionOnce(senderId, status).finally(() => {
        if (this.subscriptionPromise === subscription) this.subscriptionPromise = null
      })
      this.subscriptionPromise = subscription
    }
    return this.subscriptionPromise
  }

  private async startSubscriptionOnce(senderId: WindowId | null, status: CherryCloudStatus): Promise<void> {
    if (status.phase !== 'signed-in') {
      const result = await this.startLogin()
      if (result.outcome !== 'signed-in') return
      status = result.status
    }
    try {
      await this.openAccountPortal({ scopeId: status.scopeId }, senderId)
    } catch (error) {
      throw new CherryCloudPortalOpenError(error)
    }
  }

  public async openAccountPortal(
    input: { scopeId: string },
    senderId: WindowId | null
  ): Promise<{ outcome: 'opened' | 'superseded' }> {
    await this.pruneExpiredState()
    const sender = senderId ? application.get('WindowManager').getWindow(senderId) : undefined
    if (!sender || sender.isDestroyed() || !this.isCurrentScope(input.scopeId) || !this.cloudState.session)
      return { outcome: 'superseded' }
    // The browser is signed in at accounts-portal, not on Cloud; /account/login enters the account
    // center for this profile through the portal instead of asking the user to sign in again.
    const url = new URL('/account/login', this.getAccountOrigin())
    url.searchParams.set('profile', this.cloudState.session.accountId)
    url.searchParams.set('return_to', '/account/plans')
    await abortable(shell.openExternal(url.toString()), AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS))
    return { outcome: 'opened' }
  }

  /** Signs in when required, then opens the single-use AMD entry the server issues for the model. */
  public async openAmdEntry(senderId: WindowId | null, modelId: string): Promise<void> {
    if (!this.amdEntryPromise) {
      const entry = this.openAmdEntryOnce(senderId, modelId).finally(() => {
        if (this.amdEntryPromise === entry) this.amdEntryPromise = null
      })
      this.amdEntryPromise = entry
    }
    return this.amdEntryPromise
  }

  private async openAmdEntryOnce(senderId: WindowId | null, modelId: string): Promise<void> {
    const generation = this.lifecycleGeneration
    let status = await this.getStatus()
    if (status.phase !== 'signed-in') {
      const result = await this.startLogin()
      if (result.outcome !== 'signed-in') return
      status = result.status
    }
    const isSenderCurrent = () => {
      const sender = senderId ? application.get('WindowManager').getWindow(senderId) : undefined
      return (
        !!sender &&
        !sender.isDestroyed() &&
        generation === this.lifecycleGeneration &&
        this.isCurrentScope(status.scopeId)
      )
    }
    if (!isSenderCurrent()) return
    const models = await this.syncEntitledModelsIfStale()
    // Signing in may reveal the account already authorized AMD; the refreshed picker then offers the model.
    if (models.entitledModelIds.includes(createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, modelId))) return
    const endpoint = models.amdActivationRequiredModels.find((model) => model.id === modelId)?.activation_endpoint
    if (!endpoint) throw new CherryCloudAmdEntryError('the model offers no activation entry')
    if (!isSenderCurrent()) return
    // authenticatedFetch refuses any endpoint outside the Cloud API origin.
    const response = await this.authenticatedFetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) {
      discardResponse(response)
      throw new CherryCloudAmdEntryError(`request failed (${response.status})`)
    }
    const payload = amdDesktopEntryResponseSchema.safeParse(await response.json())
    // The entry URL is a bearer credential: never log it or the response body.
    if (!payload.success) throw new CherryCloudAmdEntryError('invalid response')
    const entryUrl = payload.data.entry_url
    if (new URL(entryUrl).origin !== new URL(this.getApiOrigin()).origin) {
      throw new CherryCloudAmdEntryError('entry is not on the Cherry Cloud API origin')
    }
    if (!isSenderCurrent()) return
    await abortable(shell.openExternal(entryUrl), AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS))
  }

  private invalidateAccountRefreshes(): void {
    for (const controller of this.accountRefreshes) controller.abort()
    this.accountRefreshes.clear()
    this.queuedAccountRefresh = null
  }

  private invalidateModelSync(): void {
    this.modelSyncPromise?.controller.abort()
    this.modelSyncPromise = null
    this.dropModelSnapshots()
  }

  /**
   * Entitlements may have changed, so the model snapshot is read again and the Auto policy is due. The
   * policy stays as the identity's last known value until a newer read answers.
   */
  private dropModelSnapshots(): void {
    // A pending read can no longer commit, so the next sync must not join it.
    this.autoPolicyRead?.controller.abort()
    this.autoPolicyRead = null
    this.modelSyncCache = null
    this.modelSnapshotDrops += 1
    if (this.autoPolicyCache) this.autoPolicyCache = { ...this.autoPolicyCache, fetchedAt: Number.NEGATIVE_INFINITY }
    this.autoPolicyCommittedSeq = this.autoPolicySeq
  }

  /**
   * Counts the Auto policy withdrawals this process has read. Per-conversation Auto memory recorded before a
   * withdrawal is not reused, even when the policy is enabled again before the next turn.
   */
  public getAutoPolicyEpoch(): number {
    return this.autoPolicyEpoch
  }

  /** Whether the identity's cached policy comes from a read started after the latest plans read answered. */
  private autoPolicyFollowsPlans(generation = this.sessionGeneration): boolean {
    const cache = this.autoPolicyCache
    return (
      cache?.generation === generation && cache.origin === this.getApiOrigin() && cache.seq >= this.autoPolicyPlansFloor
    )
  }

  /** The current identity's last known Auto policy, without a network read. */
  private cachedAutoPolicy(generation = this.sessionGeneration): CherryCloudAutoPolicy | null {
    const cache = this.autoPolicyCache
    return cache?.generation === generation && cache.origin === this.getApiOrigin() ? cache.policy : null
  }

  /**
   * Reads the Auto policy when it is due, sharing one read per identity. It never rejects: a failed read
   * keeps the identity's last policy and honours `Retry-After`, even for a forced read.
   */
  private readAutoPolicy(force = false): Promise<CherryCloudAutoPolicy | null> {
    const generation = this.sessionGeneration
    const cache = this.autoPolicyCache
    const now = performance.now()
    if (
      !force &&
      cache?.generation === generation &&
      cache.origin === this.getApiOrigin() &&
      now - cache.fetchedAt < cache.refreshMs
    ) {
      return Promise.resolve(cache.policy)
    }
    if (this.autoPolicyRetry?.generation === generation && now < this.autoPolicyRetry.until) {
      return Promise.resolve(this.cachedAutoPolicy(generation))
    }
    if (!force && this.autoPolicyRead?.generation === generation) {
      return this.autoPolicyRead.promise as Promise<CherryCloudAutoPolicy | null>
    }
    const controller = new AbortController()
    const promise = this.fetchAutoPolicy(generation, ++this.autoPolicySeq, controller.signal).finally(() => {
      if (this.autoPolicyRead?.promise === promise) this.autoPolicyRead = null
    })
    this.autoPolicyRead = { generation, controller, promise }
    return promise
  }

  private async fetchAutoPolicy(
    generation: number,
    seq: number,
    abort: AbortSignal
  ): Promise<CherryCloudAutoPolicy | null> {
    const origin = this.getApiOrigin()
    const lifecycle = this.lifecycleGeneration
    const signal = AbortSignal.any([abort, AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)])
    const isCurrent = () =>
      generation === this.sessionGeneration && lifecycle === this.lifecycleGeneration && origin === this.getApiOrigin()
    let parsed: ParsedAutoModelPolicy
    try {
      const response = this.cloudState.session
        ? await this.authenticatedFetch(AUTO_MODEL_POLICY_PATH, { method: 'GET', signal })
        : await this.guestFetch(AUTO_MODEL_POLICY_PATH, { method: 'GET', signal })
      if (response.status === 404) {
        // A server without client-side routing keeps the plain model list.
        discardResponse(response)
        parsed = { policy: null, refreshMs: DEFAULT_AUTO_POLICY_REFRESH_MS }
      } else if (!response.ok) {
        const delay = retryAfterMs(response)
        if (delay > 0 && isCurrent() && seq > this.autoPolicyCommittedSeq) {
          this.autoPolicyRetry = { generation, seq, until: performance.now() + delay }
        }
        discardResponse(response)
        throw new Error(`request failed (${response.status})`)
      } else {
        parsed = parseAutoModelPolicy(await response.json())
      }
    } catch (error) {
      if (!signal.aborted) {
        logger.warn('Cherry Cloud Auto policy unavailable', {
          reason: error instanceof Error ? error.message : String(error)
        })
      }
      return this.cachedAutoPolicy(generation)
    }
    if (isCurrent() && seq > this.autoPolicyCommittedSeq) {
      this.autoPolicyCommittedSeq = seq
      // Messages and agents reference the Auto row by foreign key, so a policy whose row is missing offers no Auto.
      const policy = parsed.policy && this.reconcileAutoModel(parsed.policy) ? parsed.policy : null
      if (policy === null && this.cachedAutoPolicy(generation) !== null) this.autoPolicyEpoch += 1
      const followedPlans = this.autoPolicyFollowsPlans(generation)
      this.autoPolicyCache = {
        generation,
        origin,
        fetchedAt: performance.now(),
        seq,
        refreshMs: parsed.refreshMs,
        policy
      }
      // An older read that answers late keeps the backoff a newer read was told to honour.
      if (this.autoPolicyRetry && this.autoPolicyRetry.seq < seq) this.autoPolicyRetry = null
      // Only a receipt with plans needs to say that the policy has caught up with them.
      const caughtUp =
        !followedPlans && this.autoPolicyFollowsPlans(generation) && this.plansFact.freshness !== 'unknown'
      this.publishAutoPolicy(generation, caughtUp)
    }
    return this.cachedAutoPolicy(generation)
  }

  /**
   * Carries a newly read policy into the model snapshot and the receipt without waiting for the next sync,
   * including a receipt whose models are stale because their own read failed. `caughtUpWithPlans` republishes
   * an unchanged policy with the receipt's current reason, so the receipt shows that it now follows the plans.
   */
  private publishAutoPolicy(generation: number, caughtUpWithPlans = false): void {
    const autoPolicy = this.cachedAutoPolicy(generation)
    if (this.modelSyncCache?.generation === generation) {
      this.modelSyncCache = {
        ...this.modelSyncCache,
        result: withAutoModelEntry(this.modelSyncCache.result, autoPolicy)
      }
    }
    const fact = this.modelFact
    if (fact.freshness === 'unknown') return
    if (!sameAutoPolicy(fact.value.autoPolicy, autoPolicy)) {
      this.modelFact = { ...fact, value: withAutoModelEntry(fact.value, autoPolicy) }
      this.publishAccountReceipt('models')
    } else if (caughtUpWithPlans) {
      this.publishAccountReceipt(this.receiptReason)
    }
  }

  private async syncEntitledModels(): Promise<CherryCloudModelSyncResult> {
    const generation = this.sessionGeneration
    const scopeId = this.getCurrentScopeId()
    await this.pruneExpiredState()
    if (!this.isCurrentScope(scopeId)) throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
    if (this.modelSyncPromise?.generation === generation) return this.modelSyncPromise.promise
    const controller = new AbortController()
    const requestedAt = performance.now()
    const task = this.accountRefreshQueue.queue(async () => {
      controller.signal.throwIfAborted()
      if (!this.isCurrentScope(scopeId)) throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
      // A full refresh that ran ahead in the queue has just read the same account and catalog.
      const cached = this.modelSyncCache
      if (cached?.generation === generation && cached.syncedAt > requestedAt) return cached.result
      // The budget starts at the head of the queue, so waiting behind a slow Cloud read cannot spend it.
      const deadlineAt = performance.now() + CLOUD_CONTROL_REQUEST_TIMEOUT_MS
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)])
      try {
        const models = await abortable(this.syncEntitledModelsOnce(generation, signal, deadlineAt), signal)
        signal.throwIfAborted()
        if (!this.isCurrentScope(scopeId))
          throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
        // The policy is read beside the sync, never inside it, so a slow policy endpoint cannot hold back models.
        const result = withAutoModelEntry(models, this.cachedAutoPolicy(generation))
        void this.readAutoPolicy()
        this.modelSyncCache = { generation, syncedAt: performance.now(), result }
        const nextAccountFact: CherryCloudAccountReceipt['account'] = this.cloudState.session
          ? { freshness: 'fresh' }
          : { freshness: 'unknown', error: null }
        const unchanged =
          this.modelFact.freshness === 'fresh' &&
          isDeepStrictEqual(this.modelFact.value, result) &&
          isDeepStrictEqual(this.accountFact, nextAccountFact)
        if (!unchanged) {
          this.modelFact = { freshness: 'fresh', value: result, observedRevision: this.revision + 1 }
          this.accountFact = nextAccountFact
          this.publishAccountReceipt('models')
        }
        return result
      } catch (error) {
        if (!controller.signal.aborted && this.isCurrentScope(scopeId)) {
          // A failed model read must not hold back a policy that is due, such as a withdrawal.
          void this.readAutoPolicy()
          this.modelFact = this.failedFact(this.modelFact, error)
          this.publishAccountReceipt('models')
          logger.warn('Cherry Cloud entitled model sync failed', {
            reason: error instanceof Error ? error.message : String(error)
          })
        }
        throw error
      }
    })
    const sync = abortable(task, controller.signal).finally(() => {
      if (this.modelSyncPromise?.promise === sync) this.modelSyncPromise = null
    })
    this.modelSyncPromise = { controller, generation, promise: sync }
    return sync
  }

  public async syncEntitledModelsIfStale(): Promise<CherryCloudModelSyncResult> {
    await this.pruneExpiredState()
    const cached = this.modelSyncCache
    // Monotonic time, so moving the system clock back cannot keep a snapshot alive.
    if (
      cached?.generation === this.sessionGeneration &&
      performance.now() - cached.syncedAt < CLOUD_MODEL_SYNC_CACHE_TTL_MS
    ) {
      // The policy keeps its own interval; a due read updates this snapshot when it answers.
      void this.readAutoPolicy()
      return cached.result
    }
    return this.syncEntitledModels()
  }

  /** The plan catalog needs no session, so the model picker can offer paid models before sign-in. */
  public async getPublicPlans(): Promise<CherryCloudPublicPlanCatalog> {
    const response = await net.fetch(`${this.getApiOrigin()}/api/v1/public/plans`, {
      redirect: 'error',
      signal: AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) throw new Error(`Cherry Cloud plan catalog request failed (${response.status})`)
    return cherryCloudPublicPlanCatalogSchema.parse(await response.json())
  }

  /** The signed-in account's AMD activation state; null while signed out. */
  public async getAmdStatus(): Promise<CherryCloudAmdStatus | null> {
    if (!this.cloudState.session) return null
    return this.getAuthenticatedJson('/api/v1/amd/desktop/status', cherryCloudAmdStatusSchema, {
      signal: AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)
    })
  }

  /** The pre-login catalog, signed with the client HMAC; null when refused, leaving plan previews only. */
  private async getGuestCatalog(signal: AbortSignal): Promise<Infer<typeof cloudModelListSchema> | null> {
    try {
      const response = await this.guestFetch(CLOUD_MODEL_CATALOG_PATH, {
        method: 'GET',
        headers: { 'anthropic-version': '2023-06-01' },
        signal
      })
      if (!response.ok) {
        discardResponse(response)
        throw new Error(`request failed (${response.status})`)
      }
      return cloudModelListSchema.parse(await response.json())
    } catch (error) {
      if (signal.aborted) throw error
      logger.warn('Cherry Cloud pre-login model catalog unavailable', {
        reason: error instanceof Error ? error.message : String(error)
      })
      return null
    }
  }

  /**
   * The models the server opens to the API gateway; null when unreadable, so the gateway offers no Cloud model.
   * Settles before `deadlineAt` (a `performance.now()` time) so the required reads of the same sync can publish.
   */
  private async getGatewayCatalog(
    signal: AbortSignal,
    deadlineAt: number
  ): Promise<Infer<typeof cloudGatewayModelListSchema> | null> {
    // AbortSignal.timeout throws RangeError on fractional delays, and performance.now() is fractional.
    const budgetMs = Math.floor(
      Math.min(
        CLOUD_GATEWAY_CATALOG_TIMEOUT_MS,
        deadlineAt - CLOUD_GATEWAY_CATALOG_DEADLINE_MARGIN_MS - performance.now()
      )
    )
    if (budgetMs < 1) {
      logger.warn('Cherry Cloud gateway model catalog skipped', { reason: 'no time left before the sync deadline' })
      return null
    }
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)])
    try {
      if (this.cloudState.session) {
        return await abortable(
          this.getAuthenticatedJson(CLOUD_GATEWAY_CATALOG_PATH, cloudGatewayModelListSchema, {
            signal: requestSignal
          }),
          requestSignal
        )
      }
      const response = await abortable(
        this.guestFetch(CLOUD_GATEWAY_CATALOG_PATH, { method: 'GET', signal: requestSignal }),
        requestSignal
      )
      if (!response.ok) {
        discardResponse(response)
        throw new Error(`request failed (${response.status})`)
      }
      return cloudGatewayModelListSchema.parse(await abortable(response.json(), requestSignal))
    } catch (error) {
      if (signal.aborted) throw error
      logger.warn('Cherry Cloud gateway model catalog unavailable', {
        reason: error instanceof Error ? error.message : String(error)
      })
      return null
    }
  }

  private async syncEntitledModelsOnce(
    sessionGeneration: number,
    signal: AbortSignal,
    deadlineAt: number
  ): Promise<Omit<CherryCloudModelSyncResult, 'autoPolicy'>> {
    if (!this.cloudState.session) {
      const [catalog, gatewayCatalog] = await Promise.all([
        this.getGuestCatalog(signal),
        this.getGatewayCatalog(signal, deadlineAt)
      ])
      signal.throwIfAborted()
      if (this.sessionGeneration !== sessionGeneration || this.cloudState.session) {
        throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
      }
      const result = this.projectEntitledModels(
        { entitlements: [], quota_pools: [] },
        catalog ?? { data: [] },
        gatewayCatalog,
        false
      )
      return catalog ? result : { ...result, catalogModelIds: null }
    }

    const [account, catalog, gatewayCatalog] = await Promise.all([
      this.getAuthenticatedJson('/api/v1/account', accountSnapshotSchema, { signal }),
      this.getAuthenticatedJson(CLOUD_MODEL_CATALOG_PATH, cloudModelListSchema, {
        headers: { 'anthropic-version': '2023-06-01' },
        signal
      }),
      this.getGatewayCatalog(signal, deadlineAt)
    ])
    signal.throwIfAborted()
    if (this.sessionGeneration !== sessionGeneration || !this.cloudState.session) {
      throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
    }

    return this.projectEntitledModels(account, catalog, gatewayCatalog)
  }

  private projectEntitledModels(
    account: Pick<Infer<typeof accountSnapshotSchema>, 'entitlements' | 'quota_pools'>,
    catalog: Infer<typeof cloudModelListSchema>,
    gatewayCatalog: Infer<typeof cloudGatewayModelListSchema> | null,
    signedIn = true
  ): Omit<CherryCloudModelSyncResult, 'autoPolicy'> {
    const activeEntitlements = account.entitlements.filter((entitlement) => entitlement.status === 'active')
    const entitledModelIds = new Set(activeEntitlements.flatMap((entitlement) => entitlement.model_ids))
    const freeApiModelIds = new Set(
      activeEntitlements.filter((entitlement) => entitlement.is_free).flatMap((entitlement) => entitlement.model_ids)
    )
    const paidApiModelIds = new Set(
      activeEntitlements.filter((entitlement) => !entitlement.is_free).flatMap((entitlement) => entitlement.model_ids)
    )
    // The catalog lists every published model; plans grant plan models, AMD authorization grants AMD models,
    // and standalone models need only a sign-in, or nothing when `requires_login` is false.
    const usable = (model: CloudCatalogModel) =>
      isAmdModel(model)
        ? model.activation_required !== true
        : model.standalone === true
          ? signedIn || model.requires_login === false
          : entitledModelIds.has(model.id)
    this.standaloneModelIds = new Set(catalog.data.filter(isStandaloneModel).map((model) => model.id))
    const lockedAmdModels = catalog.data.filter((model) => isAmdModel(model) && model.activation_required === true)
    const signInRequiredModels = catalog.data.filter((model) => model.standalone === true && !usable(model))
    const models = catalog.data.filter(usable)
    // Activation writes it to the chat and translate defaults, so it must be offered there.
    const defaultModel = models.find(
      (model) =>
        model.is_default === true &&
        model.available_features.includes('chat') &&
        model.available_features.includes('translate')
    )
    const quotaAvailableByModelId = new Map<string, boolean>()
    for (const pool of account.quota_pools) {
      // Settled usage only: remaining_units also subtracts in-flight reservations, which free up within seconds.
      const poolAvailable = pool.windows.every((window) => window.used_units < window.limit_units)
      for (const modelId of pool.model_ids) {
        quotaAvailableByModelId.set(modelId, (quotaAvailableByModelId.get(modelId) ?? false) || poolAvailable)
      }
    }
    const now = Date.now()
    // Standalone pools never appear in the account snapshot, so only their own refusal reports them.
    const quotaExhaustedModelIds = [
      ...new Set(
        models
          .filter(
            (model) =>
              quotaAvailableByModelId.get(model.id) === false ||
              (isStandaloneModel(model) && (this.standaloneQuotaRefusals.get(model.id) ?? 0) > now)
          )
          .map((model) => createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, model.id))
      )
    ]
    const agentModelIds: CherryCloudModelSyncResult['availableModelIds']['agent'] = []
    const generalModelIds: CherryCloudModelSyncResult['availableModelIds']['general'] = []
    const gatewayIds = new Set(gatewayCatalog?.data.map((model) => model.id))
    const gatewayAvailableModelIds: CherryCloudModelSyncResult['entitledModelIds'] = []
    const freeModelIds: CherryCloudModelSyncResult['freeModelIds'] = []
    for (const model of models) {
      const uniqueModelId = createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, model.id)
      if (gatewayIds.has(model.id)) gatewayAvailableModelIds.push(uniqueModelId)
      if (
        isAmdModel(model) ||
        model.standalone === true ||
        (freeApiModelIds.has(model.id) && !paidApiModelIds.has(model.id))
      ) {
        freeModelIds.push(uniqueModelId)
      }
      const features = new Set(model.available_features)
      if (features.has('agent')) agentModelIds.push(uniqueModelId)
      if (features.has('chat') && features.has('translate')) {
        generalModelIds.push(uniqueModelId)
      } else if (features.has('chat') || features.has('translate')) {
        // Chat and translate are granted together; fail closed on a model that breaks that contract.
        logger.warn('Cherry Cloud model grants chat and translate separately; offering it in neither', {
          modelId: model.id,
          features: model.available_features
        })
      }
    }
    this.reconcileEntitledModels(models)
    return {
      entitledModelIds: models.map((model) => createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, model.id)),
      freeModelIds: [...new Set(freeModelIds)],
      defaultModelId: defaultModel ? createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, defaultModel.id) : null,
      availableModelIds: {
        agent: [...new Set(agentModelIds)],
        general: [...new Set(generalModelIds)]
      },
      quotaExhaustedModelIds,
      amdActivationRequiredModels: lockedAmdModels.map(toModelPreview),
      signInRequiredModels: signInRequiredModels.map(toModelPreview),
      catalogModelIds: catalog.data.map((model) => createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, model.id)),
      gatewayAvailableModelIds: gatewayCatalog ? gatewayAvailableModelIds : null
    }
  }

  /** Tells the user why they were signed out, or why a browser sign-in did not finish. */
  private reportSignOut(reason: SignOutReason | 'login_rejected'): void {
    const notices = {
      expired: [
        t('notification.cherry_cloud.session_expired_title'),
        t('notification.cherry_cloud.session_expired_message')
      ],
      revoked: [t('notification.cherry_cloud.signed_out_title'), t('notification.cherry_cloud.signed_out_message')],
      disabled: [
        t('notification.cherry_cloud.account_disabled_title'),
        t('notification.cherry_cloud.account_disabled_message')
      ],
      login_rejected: [
        t('notification.cherry_cloud.login_rejected_title'),
        t('notification.cherry_cloud.login_rejected_message')
      ]
    }
    logger.warn('Cherry Cloud sign-in ended', { reason })
    const [title, message] = notices[reason]
    const now = Date.now()
    try {
      void application
        .get('NotificationService')
        .publish({
          eventKey: `cherry-cloud:sign-out:${reason}:${now}`,
          // Usage notices pop up in the app and as system notifications; system ones only fill the list.
          category: 'usage',
          createdAt: now,
          kind: 'cherry-cloud-account',
          title,
          message,
          target: { kind: 'settings', tab: 'profile' }
        })
        .catch((error) => logger.warn('Failed to report a Cherry Cloud sign-out', error as Error))
    } catch (error) {
      // A sign-out found while restoring at startup can run before the notification service is up.
      logger.warn('Failed to report a Cherry Cloud sign-out', error as Error)
    }
  }

  /**
   * Keeps the Auto row in step with the policy; the row stays after a withdrawal, like a delisted model.
   * Returns whether the row exists afterwards.
   */
  private reconcileAutoModel(policy: CherryCloudAutoPolicy): boolean {
    // The server names the entry "auto"; users see a localized name in the app language at the latest read.
    const row = {
      ...autoModelRow(policy),
      name: t('chat.cherry_cloud.auto_model_name'),
      group: CHERRY_CLOUD_MODEL_GROUP,
      supportsStreaming: true
    }
    const modelId = parseUniqueModelId(CHERRY_CLOUD_AUTO_MODEL_ID).modelId
    let exists = false
    try {
      const current = modelService
        .list({ providerId: CHERRY_CLOUD_PROVIDER_ID })
        .find((model) => model.id === CHERRY_CLOUD_AUTO_MODEL_ID)
      exists = current !== undefined
      if (!current) {
        modelService.create([{ dto: { providerId: CHERRY_CLOUD_PROVIDER_ID, modelId, ...row } }])
        exists = true
      } else {
        const unchanged =
          current.isEnabled &&
          current.supportsStreaming &&
          isDeepStrictEqual(
            { ...row, capabilities: [...row.capabilities].sort() },
            {
              name: current.name,
              description: current.description,
              group: current.group,
              supportsStreaming: current.supportsStreaming,
              capabilities: [...current.capabilities].sort(),
              endpointTypes: current.endpointTypes,
              contextWindow: current.contextWindow,
              maxOutputTokens: current.maxOutputTokens
            }
          )
        if (unchanged) return true
        modelService.bulkUpdate([{ providerId: CHERRY_CLOUD_PROVIDER_ID, modelId, patch: { ...row, isEnabled: true } }])
      }
      // The detail endpoint too: a selected model reads its own row, such as its localized name.
      notifyDataApiDataChange([{ endpoint: '/models', kind: 'membership' }, { endpoint: '/models/:uniqueModelId*' }])
    } catch (error) {
      logger.warn('Failed to store the Cherry Cloud Auto model', {
        reason: error instanceof Error ? error.message : String(error)
      })
    }
    return exists
  }

  private reconcileEntitledModels(
    models: Array<{
      id: string
      display_name: string
      endpoint_type: EndpointType
      context_window: number
      max_output_tokens: number
      capabilities?: ModelCapability[]
    }>
  ): void {
    const current = modelService.list({ providerId: CHERRY_CLOUD_PROVIDER_ID })
    const currentByModelId = new Map(current.map((model) => [parseUniqueModelId(model.id).modelId, model]))
    const missingCapabilityModelIds = models
      .filter((model) => model.capabilities === undefined)
      .map((model) => model.id)
    const registryCapabilitiesByModelId = new Map<string, ModelCapability[]>()

    if (missingCapabilityModelIds.length > 0) {
      try {
        for (const model of providerRegistryService.resolveModels(
          CHERRY_CLOUD_PROVIDER_ID,
          missingCapabilityModelIds
        )) {
          if (!model.presetModelId) continue
          const modelId = model.apiModelId ?? parseUniqueModelId(model.id).modelId
          registryCapabilitiesByModelId.set(modelId, model.capabilities)
        }
      } catch (error) {
        logger.warn('Cherry Cloud registry capability fallback failed', {
          modelCount: missingCapabilityModelIds.length,
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }

    const reconciledModels = models.map((model) => ({
      ...model,
      capabilities:
        model.capabilities ??
        registryCapabilitiesByModelId.get(model.id) ??
        currentByModelId.get(model.id)?.capabilities ??
        []
    }))
    const remoteByModelId = new Map(reconciledModels.map((model) => [model.id, model]))
    const missing = reconciledModels.filter((model) => !currentByModelId.has(model.id))
    const updates = current.flatMap((model) => {
      const modelId = parseUniqueModelId(model.id).modelId
      const remote = remoteByModelId.get(modelId)
      if (!remote) return []
      if (
        model.name === remote.display_name &&
        model.group === CHERRY_CLOUD_MODEL_GROUP &&
        model.endpointTypes?.length === 1 &&
        model.endpointTypes[0] === remote.endpoint_type &&
        model.contextWindow === remote.context_window &&
        model.maxOutputTokens === remote.max_output_tokens &&
        model.capabilities.length === remote.capabilities.length &&
        model.capabilities.every((capability) => remote.capabilities.includes(capability)) &&
        model.supportsStreaming &&
        model.isEnabled
      ) {
        return []
      }
      return [
        {
          modelId,
          patch: {
            name: remote.display_name,
            group: CHERRY_CLOUD_MODEL_GROUP,
            endpointTypes: [remote.endpoint_type],
            contextWindow: remote.context_window,
            maxOutputTokens: remote.max_output_tokens,
            capabilities: remote.capabilities,
            supportsStreaming: true,
            isEnabled: true
          }
        }
      ]
    })

    if (missing.length > 0) {
      modelService.create(
        missing.map((model) => ({
          dto: {
            providerId: CHERRY_CLOUD_PROVIDER_ID,
            modelId: model.id,
            name: model.display_name,
            group: CHERRY_CLOUD_MODEL_GROUP,
            endpointTypes: [model.endpoint_type],
            contextWindow: model.context_window,
            maxOutputTokens: model.max_output_tokens,
            capabilities: model.capabilities,
            supportsStreaming: true
          }
        }))
      )
    }
    if (updates.length > 0) {
      modelService.bulkUpdate(
        updates.map(({ modelId, patch }) => ({ providerId: CHERRY_CLOUD_PROVIDER_ID, modelId, patch }))
      )
    }
    if (missing.length > 0 || updates.length > 0) {
      notifyDataApiDataChange([{ endpoint: '/models', kind: 'membership' }])
    }
  }

  public async authenticatedFetch(path: string, init?: CherryCloudRequestInit): Promise<Response> {
    init?.signal?.throwIfAborted()
    const initialSession = this.cloudState.session
    let session: ProductSession
    try {
      session = await abortable(this.activeSession(), init?.signal)
    } catch (error) {
      init?.signal?.throwIfAborted()
      if (error instanceof CherryCloudRefreshError) return error.response.clone()
      if (!(error instanceof CherryCloudSessionRequiredError)) throw error
      return sessionRequiredResponse(error)
    }
    const url = this.resolveRequestUrl(path, session.apiOrigin)
    const headers = new Headers(init?.headers)
    const idempotencyKey = CLOUD_MODEL_INFERENCE_PATHS.has(url.pathname)
      ? (headers.get('Idempotency-Key') ?? createIdempotencyKey())
      : undefined
    const generation = this.sessionGeneration
    let response: Response
    try {
      response = await this.signedFetch(url, init, session, {
        bearer: true,
        idempotencyKey,
        expectedSessionGeneration: generation
      })
    } catch (error) {
      if (error instanceof CherryCloudSessionRequiredError) return sessionRequiredResponse(error)
      throw error
    }
    if (isAccountDisabled(response)) {
      await this.clearSession(session, 'disabled')
      return response
    }
    if (requiresLogin(response)) {
      await this.clearSession(session, signOutReason(response))
      return response
    }
    const currentSession = this.cloudState.session
    if (generation !== this.sessionGeneration || !currentSession) return response

    // Cloud strips upstream Cherry-* headers, so upstream 401 bodies cannot invalidate the login.
    const code = response.headers.get('Cherry-Error-Code')
    // The snapshot let this request through, so the next check asks the server again.
    if (
      (response.status === 403 && code !== null && SYNC_INVALIDATING_FORBIDDEN_CODES.has(code)) ||
      isQuotaRefusal(response)
    ) {
      this.dropModelSnapshots()
    }
    if (idempotencyKey && isQuotaRefusal(response)) {
      this.markStandaloneQuotaRefusal(init?.body, response)
      this.refreshAfterQuotaRefusal()
      return response
    }
    const refreshRequired = response.status === 401 && code === 'AUTH_REQUIRED'
    const replayed = response.status === 409 && code === 'REQUEST_REPLAYED'
    if (!refreshRequired && !replayed) return response
    if (refreshRequired && session !== initialSession) return response
    if (replayed) session = currentSession

    try {
      init?.signal?.throwIfAborted()
      if (refreshRequired) {
        session = await abortable(this.activeSession(currentSession === session, currentSession), init?.signal)
      }
      init?.signal?.throwIfAborted()
    } catch (error) {
      if (error instanceof CherryCloudSessionRequiredError) return response
      discardResponse(response)
      init?.signal?.throwIfAborted()
      if (error instanceof CherryCloudRefreshError) return error.response.clone()
      throw error
    }
    if (generation !== this.sessionGeneration || !this.cloudState.session) return response
    session = this.cloudState.session

    discardResponse(response)
    try {
      response = await this.signedFetch(url, init, session, {
        bearer: true,
        idempotencyKey,
        expectedSessionGeneration: generation
      })
    } catch (error) {
      if (error instanceof CherryCloudSessionRequiredError) return sessionRequiredResponse(error)
      throw error
    }
    if (requiresLogin(response)) await this.clearSession(session, signOutReason(response))
    if (
      idempotencyKey &&
      isQuotaRefusal(response) &&
      generation === this.sessionGeneration &&
      this.cloudState.session
    ) {
      this.dropModelSnapshots()
      this.markStandaloneQuotaRefusal(init?.body, response)
      this.refreshAfterQuotaRefusal()
    }
    return response
  }

  /**
   * A standalone model spends one unit of its own pool per request, so its refusal means that pool is empty.
   * A shared plan pool may refuse only an oversized reservation; the account snapshot decides those.
   */
  private markStandaloneQuotaRefusal(body: string | undefined, response: Response): void {
    const modelId = requestedModelId(body)
    if (!modelId || !this.standaloneModelIds.has(modelId)) return
    this.standaloneQuotaRefusals.set(modelId, Date.now() + quotaRetryAfterMs(response))
    this.publishStandaloneQuotaRefusals('quota_refusal')
  }

  /** Drops lapsed refusals, republishes the model fact with those in force, and wakes when the next one lapses. */
  private publishStandaloneQuotaRefusals(reason: CherryCloudRefreshReason): void {
    const now = Date.now()
    const lapsed = [...this.standaloneQuotaRefusals].filter(([, until]) => until <= now).map(([modelId]) => modelId)
    for (const modelId of lapsed) this.standaloneQuotaRefusals.delete(modelId)
    this.clearStandaloneQuotaTimer()
    if (this.standaloneQuotaRefusals.size > 0) {
      const next = Math.min(...this.standaloneQuotaRefusals.values())
      this.standaloneQuotaTimer = setTimeout(() => this.publishStandaloneQuotaRefusals('models'), next - now)
    }
    if (reason !== 'quota_refusal' && lapsed.length === 0) return
    this.modelSyncCache = null
    const fact = this.modelFact
    if (fact.freshness === 'unknown') return
    const exhausted = new Set(fact.value.quotaExhaustedModelIds)
    for (const modelId of lapsed) exhausted.delete(createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, modelId))
    for (const modelId of this.standaloneQuotaRefusals.keys()) {
      exhausted.add(createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, modelId))
    }
    this.modelFact = {
      ...fact,
      value: { ...fact.value, quotaExhaustedModelIds: [...exhausted] },
      observedRevision: this.revision + 1
    }
    this.publishAccountReceipt(reason)
  }

  private clearStandaloneQuotaTimer(): void {
    if (!this.standaloneQuotaTimer) return
    clearTimeout(this.standaloneQuotaTimer)
    this.standaloneQuotaTimer = null
  }

  /** The refusal itself is the server's verdict; the refresh only updates the snapshot, so nothing waits on it. */
  private refreshAfterQuotaRefusal(): void {
    const scopeId = this.getCurrentScopeId()
    if (this.quotaRefusalRefresh?.scopeId === scopeId) return
    const promise: Promise<void> = this.refreshAccount({ scopeId, reason: 'quota_refusal' })
      .then((result) => {
        if (result.outcome === 'refreshed') return
        const causes =
          result.outcome === 'failed'
            ? {
                account: 'error' in result.receipt.account ? result.receipt.account.error : null,
                models: 'error' in result.receipt.models ? result.receipt.models.error : null,
                plans: 'error' in result.receipt.plans ? result.receipt.plans.error : null
              }
            : {}
        logger.warn('Cherry Cloud account refresh after a quota refusal did not complete', {
          outcome: result.outcome,
          ...causes
        })
      })
      .catch((error) => logger.warn('Cherry Cloud account refresh after a quota refusal failed', error as Error))
      .finally(() => {
        if (this.quotaRefusalRefresh?.promise === promise) this.quotaRefusalRefresh = null
      })
    this.quotaRefusalRefresh = { scopeId, promise }
  }

  public async revokeCurrentSession(): Promise<CherryCloudStatus> {
    await this.pruneExpiredState()
    const session = this.cloudState.session
    if (!session) return this.currentStatus()
    await this.clearSession(session)

    const url = this.resolveRequestUrl('/api/v1/product-sessions/current', session.apiOrigin)
    void this.signedFetch(
      url,
      {
        method: 'DELETE',
        signal: AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)
      },
      session,
      { bearer: true }
    )
      .then((response) => {
        if (response.ok || response.status === 401) return
        logger.warn('Cherry Cloud remote Session revocation failed after local logout', {
          reason: `Cherry Cloud logout failed (${response.status})`
        })
      })
      .catch((error) => {
        logger.warn('Cherry Cloud remote Session revocation failed after local logout', {
          reason: error instanceof Error ? error.message : String(error)
        })
      })

    return this.currentStatus()
  }

  private async getAuthenticatedJson<T>(
    path: string,
    schema: ZodType<T>,
    init?: Pick<CherryCloudRequestInit, 'headers' | 'signal'>
  ): Promise<T> {
    const generation = this.sessionGeneration
    const response = await this.authenticatedFetch(path, { method: 'GET', ...init })
    if (!response.ok) {
      const code = response.headers.get('Cherry-Error-Code')
      throw new Error(`Cherry Cloud request failed (${response.status}${code ? ` ${code}` : ''})`)
    }
    const body = await response.json()
    // A response that outlived its session belongs to another account; never hand it to the caller.
    if (generation !== this.sessionGeneration) {
      throw new DOMException('Cherry Cloud request was superseded by a session change', 'AbortError')
    }
    return schema.parse(body)
  }

  private async activeSession(forceRefresh = false, expectedSession?: ProductSession): Promise<ProductSession> {
    const generation = this.sessionGeneration
    await this.pruneExpiredState()
    const session = this.cloudState.session
    if (!session || generation !== this.sessionGeneration) throw new CherryCloudSessionRequiredError()
    if (expectedSession && session !== expectedSession) return session
    if (!forceRefresh && session.accessExpiresAt - ACCESS_TOKEN_REFRESH_SKEW_MS > Date.now()) return session
    if (this.refreshPromise?.session === session) return this.refreshPromise.promise

    const refresh = this.refreshSession(session).finally(() => {
      if (this.refreshPromise?.promise === refresh) this.refreshPromise = null
    })
    this.refreshPromise = { session, promise: refresh }
    return refresh
  }

  /**
   * Asks for new tokens until an answer arrives. The server may have rotated them even though its answer was
   * lost: the connection dropped, or the transport resent the request and the copy was refused as a replay.
   * Every attempt is signed anew, so the next one collects that result. Left to a later request, the old
   * refresh token would be refused and the user signed out.
   */
  private async requestRefresh(session: ProductSession): Promise<Response> {
    const body = JSON.stringify({ session_id: session.sessionId, refresh_token: session.refreshToken })
    const url = new URL('/api/v1/product-sessions/refresh', session.apiOrigin)
    const startedAt = Date.now()
    // Nothing can be lost while the device is offline, and waiting would only delay the error.
    const online = net.isOnline()
    return retry(
      async () => {
        if (this.cloudState.session !== session) throw new Error('Cherry Cloud session changed during refresh')
        const response = await this.signedFetch(
          url,
          {
            method: 'POST',
            body,
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(REFRESH_ATTEMPT_TIMEOUT_MS)
          },
          session,
          { bearer: false }
        )
        if (response.status === 409 && response.headers.get('Cherry-Error-Code') === 'REQUEST_REPLAYED') {
          throw new CherryCloudRefreshError(response)
        }
        return response
      },
      {
        delay: (attempt) => refreshRetryDelayMs(attempt) * (1 - Math.random() / 5),
        shouldRetry: (error, attempt) => {
          const nextAttemptAt = Date.now() - startedAt + refreshRetryDelayMs(attempt)
          const retrying = online && this.cloudState.session === session && nextAttemptAt < REFRESH_RETRY_WINDOW_MS
          logger.warn('Cherry Cloud session refresh got no answer', {
            retrying,
            reason: error instanceof Error ? error.message : String(error)
          })
          return retrying
        }
      }
    )
  }

  private async refreshSession(session: ProductSession): Promise<ProductSession> {
    const response = await this.requestRefresh(session)
    if (!response.ok) {
      if (isAccountDisabled(response)) {
        await this.clearSession(session, 'disabled')
        throw new CherryCloudRefreshError(response)
      }
      if (
        requiresLogin(response) ||
        (response.status === 401 && response.headers.get('Cherry-Error-Code') === 'AUTH_REQUIRED')
      ) {
        await this.clearSession(session, signOutReason(response))
      }
      throw new CherryCloudRefreshError(response)
    }
    const refreshPayload = refreshProductSessionResponseSchema.safeParse(await response.json())
    if (!refreshPayload.success) {
      logger.warn('Cherry Cloud session refresh response is invalid', {
        issues: refreshPayload.error.issues.map((issue) => ({ code: issue.code, path: issue.path.join('.') }))
      })
      throw new Error('Cherry Cloud session refresh returned an invalid response')
    }
    const refreshed = refreshPayload.data.token_set
    const next = {
      ...session,
      accessToken: refreshed.access_token,
      accessExpiresAt: accessExpiresAt(refreshed.expires_in),
      refreshToken: refreshed.refresh_token,
      sessionId: refreshed.session_id,
      sessionExpiresAt: Date.parse(refreshed.session_expires_at)
    }
    if (this.cloudState.session !== session) {
      throw new Error('Cherry Cloud session changed while refresh was in progress')
    }
    const device = this.cloudState.device
    if (!device) throw new Error('Cherry Cloud device credentials are unavailable')
    try {
      this.persistSession(device, next)
    } catch (error) {
      try {
        await this.clearSession(session)
      } catch (clearError) {
        logger.warn('Cherry Cloud Session cleanup failed after persistence failure', {
          reason: clearError instanceof Error ? clearError.message : String(clearError)
        })
      }
      throw error
    }
    this.cloudState = { ...this.cloudState, session: next }
    this.scheduleSessionExpiry(next)
    this._onCredentialsRefreshed.fire()
    return next
  }

  private async clearSession(expectedSession?: ProductSession, reason?: SignOutReason): Promise<void> {
    const currentSession = this.cloudState.session
    if (!currentSession || (expectedSession && currentSession !== expectedSession)) return
    clearAccount('cherryai')
    if (reason) this.reportSignOut(reason)

    cherryAccountCredentialStore.clearSession()
    this.invalidateModelSync()
    this.cloudState = { ...this.cloudState, session: null }
    this.sessionGeneration += 1
    this.subscriptionPromise = null
    this.amdEntryPromise = null
    this.invalidateAccountRefreshes()
    this.resetAccountFacts()
    this.clearSessionExpiryTimer()
    try {
      desktopRegionService.resetToSystemEdition()
    } catch (error) {
      logger.warn('Failed to reset the desktop region after sign-out', { error })
    }
    this.finishSessionCleanup()
  }

  private finishSessionCleanup(): void {
    try {
      this.emitStatus()
    } catch (error) {
      logger.warn('Cherry Cloud status broadcast failed after Session removal', {
        reason: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private resolveRequestUrl(path: string, origin = resolveCherryCloudApiOrigin()): URL {
    const url = new URL(path, `${origin}/`)
    if (url.origin !== new URL(origin).origin) {
      throw new Error('Cherry Cloud signed requests must stay on the configured API origin')
    }
    return url
  }

  private async signedFetch(
    url: URL,
    init: CherryCloudRequestInit | undefined,
    session: ProductSession,
    options: { bearer: boolean; idempotencyKey?: string; expectedSessionGeneration?: number }
  ): Promise<Response> {
    init?.signal?.throwIfAborted()
    if (url.origin !== new URL(session.apiOrigin).origin) throw new Error('Cherry Cloud session origin mismatch')
    const device = this.cloudState.device
    if (!device) throw new Error('Cherry Cloud device credentials are unavailable')
    const ensureSessionActive = () => {
      if (
        options.expectedSessionGeneration !== undefined &&
        (this.sessionGeneration !== options.expectedSessionGeneration || this.cloudState.session !== session)
      ) {
        throw new CherryCloudSessionRequiredError()
      }
    }
    const machineCode = this.machineCode ?? (await getMachineCode())
    init?.signal?.throwIfAborted()
    if (this.cloudState.device !== device) throw new Error('Cherry Cloud device credentials changed')
    ensureSessionActive()
    this.machineCode = machineCode
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    for (const name of [
      'Cherry-Device-ID',
      'Cherry-Machine-Code',
      'Cherry-Request-ID',
      'Cherry-Timestamp',
      'Cherry-Body-SHA256',
      'Cherry-Signature-Version',
      'Cherry-Signature'
    ]) {
      headers.delete(name)
    }
    headers.delete('Content-Encoding')
    const rawBytes = Buffer.from(init?.body ?? '', 'utf8')
    let body: Uint8Array<ArrayBuffer> = rawBytes
    if (isCloudModelInferencePost(method, url.pathname) && rawBytes.byteLength > 0) {
      // Reuse rawBytes to avoid encoding large JSON bodies twice during compression.
      const compressed = await tryGzipJsonBody(rawBytes, {
        maxUncompressedBytes: CLOUD_SIGNED_GZIP_MAX_UNCOMPRESSED_BYTES,
        signal: init?.signal
      })
      init?.signal?.throwIfAborted()
      if (this.cloudState.device !== device) throw new Error('Cherry Cloud device credentials changed')
      ensureSessionActive()
      if (compressed !== null) {
        body = compressed
        headers.set('Content-Encoding', 'gzip')
        headers.delete('Content-Length')
      }
    }
    headers.set('Cherry-Device-ID', session.deviceId)
    if (options.bearer) headers.set('Authorization', `Bearer ${session.accessToken}`)
    else headers.delete('Authorization')
    if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey)
    const requestTarget = `${url.pathname}${url.search}`
    const signature = createDeviceSignature({
      privateKey: device.privateKey,
      machineCode,
      method,
      requestTarget,
      body,
      idempotencyKey: options.idempotencyKey
    })
    for (const [name, value] of Object.entries(signature)) headers.set(name, value)

    return net.fetch(url.toString(), {
      ...init,
      method,
      redirect: 'error',
      headers,
      body: body.byteLength > 0 ? body : undefined
    })
  }

  private async pruneExpiredState(): Promise<void> {
    const now = Date.now()
    const pending = this.cloudState.pending
    const session = this.cloudState.session
    if (pending && Date.parse(pending.expiresAt) <= now) this.clearPendingAuthorization(pending, 'expired')
    if (session && session.sessionExpiresAt <= now) await this.clearSession(session, 'expired')
  }

  private async restoreSession(): Promise<void> {
    const stored = desktopRegionService.takeStartupCredentials()
    if (!stored) return

    const device = { publicKey: stored.devicePublicKey, privateKey: stored.devicePrivateKey }
    const session = stored.session
    const apiOrigin = getTrustedStoredCloudOrigin(session?.apiOrigin)

    this.cloudState = {
      device,
      pending: null,
      session:
        session && apiOrigin
          ? {
              apiOrigin,
              accessToken: '',
              accessExpiresAt: 0,
              refreshToken: session.refreshToken,
              sessionId: session.sessionId,
              sessionExpiresAt: session.sessionExpiresAt,
              deviceId: session.deviceId,
              accountId: session.accountId,
              displayName: session.displayName
            }
          : null
    }
    if (this.cloudState.session) this.sessionGeneration += 1
    if (this.cloudState.session) this.scheduleSessionExpiry(this.cloudState.session)
    await this.pruneExpiredState()
  }

  private applyAccountRegion(origin: string): void {
    const edition = getAccountEdition(origin)
    if (!edition) return
    try {
      desktopRegionService.setEdition(edition)
    } catch (error) {
      logger.warn('Failed to apply desktop account region', { error })
    }
  }

  private persistSession(device: CherryCloudDevice, session: ProductSession): void {
    cherryAccountCredentialStore.replace({
      version: 1,
      devicePublicKey: device.publicKey,
      devicePrivateKey: device.privateKey,
      session: {
        apiOrigin: session.apiOrigin,
        refreshToken: session.refreshToken,
        sessionId: session.sessionId,
        sessionExpiresAt: session.sessionExpiresAt,
        deviceId: session.deviceId,
        accountId: session.accountId,
        displayName: session.displayName
      }
    })
  }

  /** Model requests go out with the session when there is one, otherwise as a guest. */
  public async modelFetch(path: string, init: CherryCloudRequestInit): Promise<Response> {
    return this.cloudState.session ? this.authenticatedFetch(path, init) : this.guestFetch(path, init)
  }

  /** A pre-login request: the client HMAC over method, path, query and exact body, with no session headers. */
  private async guestFetch(path: string, init: CherryCloudRequestInit): Promise<Response> {
    const url = this.resolveRequestUrl(path)
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = new Headers(init.headers)
    headers.delete('Authorization')
    headers.delete('Content-Encoding')
    for (const name of [...headers.keys()]) if (name.toLowerCase().startsWith('cherry-')) headers.delete(name)
    let wireBody: Uint8Array<ArrayBuffer> | null = null
    if (isCloudModelInferencePost(method, url.pathname) && init.body) {
      wireBody = await tryGzipJsonBody(init.body, {
        maxUncompressedBytes: CLOUD_GUEST_GZIP_MAX_UNCOMPRESSED_BYTES,
        signal: init.signal
      })
      init.signal?.throwIfAborted()
      if (wireBody !== null) {
        headers.set('Content-Encoding', 'gzip')
        headers.delete('Content-Length')
      }
    }
    const signature = this.clientSignature({
      method,
      path: url.pathname,
      query: url.search.slice(1),
      body: wireBody ?? init.body ?? ''
    })
    for (const [name, value] of Object.entries(signature)) headers.set(name, value)
    return net.fetch(url.toString(), {
      ...init,
      method,
      headers,
      body: wireBody ?? init.body,
      redirect: 'error'
    })
  }

  /** The pre-login client HMAC; it gates unauthenticated requests but never identifies a user. */
  private clientSignature(options: SignatureOptions): SignatureHeaders {
    const clientSecret = import.meta.env.MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET
    if (!clientSecret) {
      logger.warn('Cherry Cloud client secret is not configured')
      throw new CherryCloudLoginUnavailableError()
    }
    return new SignatureClient('cherry-studio', clientSecret).generateSignature(options)
  }
}
