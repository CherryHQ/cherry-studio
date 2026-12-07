import { randomUUID } from 'node:crypto'

import { app, net, shell } from 'electron'
import type { infer as Infer, ZodType } from 'zod'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { loggerService } from '@logger'
import { SignatureClient, type SignatureHeaders, type SignatureOptions } from '@main/ai/provider/cherryai'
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
import { desktopRegionService } from '@main/services/DesktopRegionService'
import { CHERRY_CLOUD_MODEL_GROUP, CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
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
import { redactUrlToOrigin } from '@shared/utils/redaction'

// oxlint-disable-next-line barrel/closed -- Reuse the classifier required for Cloud probes within the fix's file scope.
import { classifyNetworkError } from '../network/probes'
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
  cloudModelListSchema,
  createDesktopAuthorizationResponseSchema,
  exchangeDesktopAuthorizationResponseSchema,
  refreshProductSessionResponseSchema
} from './contracts'
import { createAuthorizationSecrets, createDeviceKeyPair, createDeviceSignature, createIdempotencyKey } from './crypto'
import { getMachineCode } from './machineCode'

const logger = loggerService.withContext('CherryCloudService')
const ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000
const CLOUD_CONTROL_REQUEST_TIMEOUT_MS = 30_000
const SESSION_REFRESH_PATH = '/api/v1/product-sessions/refresh'
const CLOUD_MODEL_SYNC_CACHE_TTL_MS = 60_000
// `catalog=full` asks for every published model; servers keep the legacy entitled-only list for older clients.
const CLOUD_MODEL_CATALOG_PATH = '/v1/models?limit=1000&catalog=full'
const AMD_MODEL_PROVIDER = 'amd'
type CloudCatalogModel = Infer<typeof cloudModelListSchema>['data'][number]
const isAmdModel = (model: CloudCatalogModel) => model.provider === AMD_MODEL_PROVIDER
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
type RefreshStage = 'proactive_refresh' | 'reactive_refresh'
type RequestStage = 'initial' | 'retry'
type SignedRequestAttempt = {
  requestId?: string
  networkFailure?: ReturnType<typeof classifyNetworkError>
  signedOut?: boolean
}
type AuthenticatedFetchResult =
  | { stage: 'session_required'; error: CherryCloudSessionRequiredError }
  | { stage: RefreshStage; error: unknown; attempt?: SignedRequestAttempt }
  | ({ stage: RequestStage; refreshed: boolean; attempt: SignedRequestAttempt } & (
      | { response: Response }
      | { error: unknown }
    ))

type CherryCloudDevice = ReturnType<typeof createDeviceKeyPair>
type AuthorizationOperation = {
  controller: AbortController
  cancelled: boolean
  completion: Signal<LoginSettlement>
}
type LoginSettlement = CherryCloudLoginResult | { outcome: 'failed'; error: unknown }
type PendingAuthorization = {
  apiOrigin: string
  authorizationId: string
  state: string
  codeVerifier: string
  expiresAt: string
  operation: AuthorizationOperation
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
  constructor(
    readonly response: Response,
    readonly requestId?: string
  ) {
    super(`Cherry Cloud session refresh failed (${response.status})`)
    this.name = 'CherryCloudRefreshError'
  }
}

class CherryCloudHttpError extends Error {
  constructor(readonly statusCode: number) {
    super(`Cherry Cloud request failed (${statusCode})`)
  }
}

// Only protocol-defined values may leave the service in diagnostics.
const diagnosticEndpoints = new Set([
  '/api/v1/account',
  '/api/v1/account/plans',
  '/api/v1/amd/desktop/entry',
  '/api/v1/amd/desktop/status',
  '/api/v1/notifications',
  '/api/v1/notifications/stream',
  '/api/v1/relay/grants',
  SESSION_REFRESH_PATH,
  '/v1/chat/completions',
  '/v1/messages',
  '/v1/models'
])
function diagnosticErrorCode(response?: Response): string | null {
  const code = response?.headers.get('Cherry-Error-Code') ?? null
  return code !== null && /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/.test(code) ? code : null
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError'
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

@Injectable('CherryCloudService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['PowerService'])
export class CherryCloudService extends BaseService {
  private readonly _onStatusChanged = new Emitter<CherryCloudStatus>()
  public readonly onStatusChanged: Event<CherryCloudStatus> = this._onStatusChanged.event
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
  private receiptReason: CherryCloudRefreshReason = 'initial'
  private accountFact: CherryCloudAccountReceipt['account'] = { freshness: 'unknown', error: null }
  private modelFact: CherryCloudAccountReceipt['models'] = { freshness: 'unknown', error: null }
  private plansFact: CherryCloudAccountReceipt['plans'] = { freshness: 'unknown', error: null }
  private refreshPromise: {
    session: ProductSession
    promise: Promise<ProductSession>
    attempt: SignedRequestAttempt
  } | null = null
  private modelSyncPromise: {
    controller: AbortController
    generation: number
    promise: Promise<CherryCloudModelSyncResult>
    signal: AbortSignal
    refreshAttempt?: SignedRequestAttempt
  } | null = null
  private modelSyncCache: {
    generation: number
    syncedAt: number
    result: CherryCloudModelSyncResult
  } | null = null
  private sessionGeneration = 0
  private quotaRefusalRefresh: { scopeId: string; promise: Promise<void> } | null = null
  private loopbackCallback: CherryCloudLoopbackCallback | null = null
  private pendingExpiryTimer: ReturnType<typeof setTimeout> | null = null
  private sessionExpiryTimer: ReturnType<typeof setTimeout> | null = null
  private exchangePromise: {
    authorizationId: string
    state: string
    promise: Promise<void>
  } | null = null

  protected async onInit(): Promise<void> {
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
    this.registerDisposable(application.get('PowerService').onResume(() => (this.modelSyncCache = null)))
    await this.restoreSession()
    if (this.cloudState.session) void this.syncEntitledModels().catch(() => undefined)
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
    if (this.cloudState.session) this.sessionGeneration += 1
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

    const configuredOrigin = resolveConfiguredCloudOrigin()
    let apiOrigin = configuredOrigin
    if (!apiOrigin) {
      const edition = await desktopRegionService.resolveLoginEdition(operation.controller.signal)
      this.assertLifecycleGeneration(lifecycleGeneration)
      this.assertAuthorizationOperation(operation)
      apiOrigin = CLOUD_API_ORIGINS[edition]
    }

    const machineCode = await getMachineCode()
    this.assertLifecycleGeneration(lifecycleGeneration)
    this.assertAuthorizationOperation(operation)
    this.machineCode = machineCode
    const device = this.getOrCreateDevice()
    const secrets = createAuthorizationSecrets()
    const loopbackCallback = await this.openLoopbackCallback(lifecycleGeneration, operation, apiOrigin)
    if (this.lifecycleGeneration !== lifecycleGeneration) {
      loopbackCallback.dispose()
      if (this.loopbackCallback === loopbackCallback) this.loopbackCallback = null
      this.assertLifecycleGeneration(lifecycleGeneration)
    }
    let pending: PendingAuthorization | null = null

    try {
      const created = await this.postJson(
        '/api/v1/desktop/authorizations',
        {
          state: secrets.state,
          code_challenge: secrets.codeChallenge,
          code_challenge_method: 'S256',
          device_public_key: device.publicKey,
          machine_code: machineCode,
          platform: platformName(),
          client_version: app.getVersion().replace(/^v/, ''),
          ...(loopbackCallback ? { callback_port: loopbackCallback.port } : {})
        },
        createDesktopAuthorizationResponseSchema,
        apiOrigin,
        operation.controller.signal
      )
      this.assertLifecycleGeneration(lifecycleGeneration)
      this.assertAuthorizationOperation(operation)
      loopbackCallback.setExpiresAt(created.expires_at)
      pending = {
        apiOrigin,
        authorizationId: created.authorization_id,
        state: secrets.state,
        codeVerifier: secrets.codeVerifier,
        expiresAt: created.expires_at,
        operation
      }
      this.cloudState = { ...this.cloudState, device, pending }
      this.schedulePendingExpiry(pending)
      this.emitStatus()

      await shell.openExternal(created.authorization_url)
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

  private async openLoopbackCallback(
    lifecycleGeneration: number,
    operation: AuthorizationOperation,
    apiOrigin: string
  ): Promise<CherryCloudLoopbackCallback> {
    this.loopbackCallback?.dispose()
    const receiver = await CherryCloudLoopbackCallback.open(async (url) => {
      await this.handleCallback(url)
      if (this.loopbackCallback === receiver) this.loopbackCallback = null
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

  private async handleCallback(url: URL): Promise<void> {
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/cloud-auth/callback') {
      throw new Error('Invalid Cherry Cloud callback')
    }

    const pending = this.cloudState.pending
    const authorizationId = url.searchParams.get('authorization_id')
    const callbackState = url.searchParams.get('state')
    if (!pending || authorizationId !== pending.authorizationId || callbackState !== pending.state) {
      throw new Error('Cherry Cloud callback does not match an active authorization')
    }

    if (
      this.exchangePromise?.authorizationId === pending.authorizationId &&
      this.exchangePromise.state === pending.state
    ) {
      return this.exchangePromise.promise
    }

    if (Date.parse(pending.expiresAt) <= Date.now()) {
      this.clearPendingAuthorization(pending, 'expired')
      throw new Error('Cherry Cloud authorization has expired')
    }

    if (url.searchParams.has('error')) {
      this.clearPendingAuthorization(pending)
      return
    }

    const handoffCode = url.searchParams.get('handoff_code')
    if (!handoffCode) {
      this.clearPendingAuthorization(pending)
      throw new Error('Cherry Cloud callback is missing the handoff code')
    }

    const exchange = this.exchangeCallback(pending, handoffCode).finally(() => {
      if (this.exchangePromise?.promise === exchange) this.exchangePromise = null
    })
    this.exchangePromise = {
      authorizationId: pending.authorizationId,
      state: pending.state,
      promise: exchange
    }
    return exchange
  }

  private async exchangeCallback(pending: PendingAuthorization, handoffCode: string) {
    try {
      const exchanged = await this.postJson(
        `/api/v1/desktop/authorizations/${encodeURIComponent(pending.authorizationId)}/exchange`,
        {
          state: pending.state,
          handoff_code: handoffCode,
          code_verifier: pending.codeVerifier
        },
        exchangeDesktopAuthorizationResponseSchema,
        pending.apiOrigin,
        pending.operation.controller.signal
      )
      if (
        !this.isAuthorizationOperationActive(pending.operation) ||
        this.cloudState.pending !== pending ||
        Date.parse(pending.expiresAt) <= Date.now()
      ) {
        throw new Error('Cherry Cloud authorization is no longer active')
      }

      const tokenSet = exchanged.token_set
      const session = {
        apiOrigin: pending.apiOrigin,
        accessToken: tokenSet.access_token,
        accessExpiresAt: accessExpiresAt(tokenSet.expires_in),
        refreshToken: tokenSet.refresh_token,
        sessionId: tokenSet.session_id,
        sessionExpiresAt: Date.parse(tokenSet.session_expires_at),
        deviceId: exchanged.account.device.id,
        accountId: exchanged.account.account.id,
        displayName: exchanged.account.account.display_name ?? null
      }
      const device = this.cloudState.device
      if (!device) throw new Error('Cherry Cloud device credentials are unavailable')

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
    } catch (error) {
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
  }

  private clearPendingAuthorization(
    pending: PendingAuthorization,
    outcome: 'cancelled' | 'expired' | 'rejected' | null = 'rejected'
  ): void {
    const current = this.cloudState.pending
    if (!current || current.authorizationId !== pending.authorizationId || current.state !== pending.state) return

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
      return { ...scope, phase: 'authorizing', accountId: null, displayName: null }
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
      plans: this.plansFact
    }
  }

  private resetAccountFacts(): void {
    this.accountFact = { freshness: 'unknown', error: null }
    this.modelFact = { freshness: 'unknown', error: null }
    this.plansFact = { freshness: 'unknown', error: null }
    this.receiptReason = 'initial'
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
    const controller = new AbortController()
    this.accountRefreshes.add(controller)
    const deadline = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS),
      ...(signal ? [signal] : [])
    ])
    const interrupted = (): CherryCloudAccountRefreshResult => ({
      outcome: !this.isCurrentScope(scopeId) ? 'superseded' : 'aborted',
      status: this.currentStatus()
    })
    const task = this.accountRefreshQueue.queue(async (): Promise<CherryCloudAccountRefreshResult> => {
      if (!this.isCurrentScope(scopeId)) return { outcome: 'superseded', status: this.currentStatus() }
      if (deadline.aborted) return interrupted()
      await this.pruneExpiredState()
      if (!this.isCurrentScope(scopeId)) return { outcome: 'superseded', status: this.currentStatus() }
      if (!this.cloudState.session) return { outcome: 'signed-out', status: this.currentStatus() }
      const generation = this.sessionGeneration
      const results = await abortable(
        Promise.allSettled([
          this.getAuthenticatedJson('/api/v1/account', accountSnapshotSchema, { signal: deadline }),
          this.getAuthenticatedJson(CLOUD_MODEL_CATALOG_PATH, cloudModelListSchema, {
            headers: { 'anthropic-version': '2023-06-01' },
            signal: deadline
          }),
          this.getAuthenticatedJson('/api/v1/account/plans', accountPlansSchema, { signal: deadline })
        ]),
        deadline
      )
      if (!this.isCurrentScope(scopeId)) return { outcome: 'superseded', status: this.currentStatus() }
      deadline.throwIfAborted()
      const [account, catalog, plans] = results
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
          const value = this.projectEntitledModels(account.value, catalog.value)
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
      this.modelSyncCache = nextCache
      const receipt = this.publishAccountReceipt(reason)
      return { outcome: succeeded ? 'refreshed' : 'failed', receipt }
    })
    try {
      return await abortable(task, deadline)
    } catch (error) {
      if (deadline.aborted || !this.isCurrentScope(scopeId)) return interrupted()
      throw error
    } finally {
      this.accountRefreshes.delete(controller)
    }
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
    const url = new URL('/account/plans', this.getAccountOrigin())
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
  }

  private invalidateModelSync(abortReason?: CherryCloudHttpError): void {
    this.modelSyncPromise?.controller.abort(abortReason)
    this.modelSyncPromise = null
    this.modelSyncCache = null
  }

  private async syncEntitledModels(): Promise<CherryCloudModelSyncResult> {
    const generation = this.sessionGeneration
    const scopeId = this.getCurrentScopeId()
    await this.pruneExpiredState()
    if (!this.isCurrentScope(scopeId)) throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
    if (this.modelSyncPromise?.generation === generation) return this.modelSyncPromise.promise
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)])
    const task = this.accountRefreshQueue.queue(async () => {
      signal.throwIfAborted()
      if (!this.isCurrentScope(scopeId)) throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
      try {
        const result = await abortable(this.syncEntitledModelsOnce(generation, signal), signal)
        signal.throwIfAborted()
        if (!this.isCurrentScope(scopeId))
          throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
        this.modelSyncCache = { generation, syncedAt: performance.now(), result }
        this.modelFact = { freshness: 'fresh', value: result, observedRevision: this.revision + 1 }
        this.accountFact = this.cloudState.session ? { freshness: 'fresh' } : { freshness: 'unknown', error: null }
        this.publishAccountReceipt('models')
        return result
      } catch (error) {
        if (!controller.signal.aborted && this.isCurrentScope(scopeId)) {
          this.modelFact = this.failedFact(this.modelFact, error)
          this.publishAccountReceipt('models')
          logger.warn('Cherry Cloud entitled model sync failed', {
            reason: error instanceof Error ? error.message : String(error)
          })
        }
        throw error
      }
    })
    const sync = abortable(task, signal).finally(() => {
      if (this.modelSyncPromise?.promise === sync) this.modelSyncPromise = null
    })
    this.modelSyncPromise = { controller, generation, promise: sync, signal }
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

  private async syncEntitledModelsOnce(
    sessionGeneration: number,
    signal: AbortSignal
  ): Promise<CherryCloudModelSyncResult> {
    if (!this.cloudState.session) {
      const catalog = await this.getGuestCatalog(signal)
      signal.throwIfAborted()
      if (this.sessionGeneration !== sessionGeneration || this.cloudState.session) {
        throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
      }
      const result = this.projectEntitledModels({ entitlements: [], quota_pools: [] }, catalog ?? { data: [] }, false)
      return catalog ? result : { ...result, catalogModelIds: null }
    }

    const [account, catalog] = await Promise.all([
      this.getAuthenticatedJson('/api/v1/account', accountSnapshotSchema, { signal }),
      this.getAuthenticatedJson(CLOUD_MODEL_CATALOG_PATH, cloudModelListSchema, {
        headers: { 'anthropic-version': '2023-06-01' },
        signal
      })
    ])
    signal.throwIfAborted()
    if (this.sessionGeneration !== sessionGeneration || !this.cloudState.session) {
      throw new DOMException('Cherry Cloud model sync was superseded', 'AbortError')
    }

    return this.projectEntitledModels(account, catalog)
  }

  private projectEntitledModels(
    account: Pick<Infer<typeof accountSnapshotSchema>, 'entitlements' | 'quota_pools'>,
    catalog: Infer<typeof cloudModelListSchema>,
    signedIn = true
  ): CherryCloudModelSyncResult {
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
    const lockedAmdModels = catalog.data.filter((model) => isAmdModel(model) && model.activation_required === true)
    const signInRequiredModels = catalog.data.filter((model) => model.standalone === true && !usable(model))
    const models = catalog.data.filter(usable)
    const quotaAvailableByModelId = new Map<string, boolean>()
    for (const pool of account.quota_pools) {
      // Settled usage only: remaining_units also subtracts in-flight reservations, which free up within seconds.
      const poolAvailable = pool.windows.every((window) => window.used_units < window.limit_units)
      for (const modelId of pool.model_ids) {
        quotaAvailableByModelId.set(modelId, (quotaAvailableByModelId.get(modelId) ?? false) || poolAvailable)
      }
    }
    const quotaExhaustedModelIds = [
      ...new Set(
        models
          .filter((model) => quotaAvailableByModelId.get(model.id) === false)
          .map((model) => createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, model.id))
      )
    ]
    const agentModelIds: CherryCloudModelSyncResult['availableModelIds']['agent'] = []
    const generalModelIds: CherryCloudModelSyncResult['availableModelIds']['general'] = []
    const freeModelIds: CherryCloudModelSyncResult['freeModelIds'] = []
    for (const model of models) {
      const uniqueModelId = createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, model.id)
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
      availableModelIds: {
        agent: [...new Set(agentModelIds)],
        general: [...new Set(generalModelIds)]
      },
      quotaExhaustedModelIds,
      amdActivationRequiredModels: lockedAmdModels.map(toModelPreview),
      signInRequiredModels: signInRequiredModels.map(toModelPreview),
      catalogModelIds: catalog.data.map((model) => createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, model.id))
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
    const result = await this.executeAuthenticatedFetch(path, init)
    if ('response' in result) return result.response
    if (result.error instanceof CherryCloudRefreshError) return result.error.response.clone()
    if (result.stage !== 'session_required') throw result.error
    return new Response(
      JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: result.error.message } }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    )
  }

  private async executeAuthenticatedFetch(
    path: string,
    init?: CherryCloudRequestInit
  ): Promise<AuthenticatedFetchResult> {
    init?.signal?.throwIfAborted()
    const initialSession = this.cloudState.session
    let refreshAttempt: SignedRequestAttempt | undefined
    const trackRefresh = (attempt: SignedRequestAttempt) => {
      refreshAttempt = attempt
      const modelSync = this.modelSyncPromise
      if (modelSync && modelSync.signal === init?.signal) modelSync.refreshAttempt = attempt
    }
    let session: ProductSession
    try {
      session = await abortable(this.activeSession('proactive_refresh', trackRefresh), init?.signal)
    } catch (error) {
      if (init?.signal?.aborted) {
        return { stage: 'proactive_refresh', attempt: refreshAttempt, error: init.signal.reason }
      }
      if (error instanceof CherryCloudSessionRequiredError) return { stage: 'session_required', error }
      return { stage: 'proactive_refresh', attempt: refreshAttempt, error }
    }
    const url = this.resolveRequestUrl(path, session.apiOrigin)
    const headers = new Headers(init?.headers)
    const idempotencyKey =
      url.pathname === '/v1/messages' || url.pathname === '/v1/chat/completions'
        ? (headers.get('Idempotency-Key') ?? createIdempotencyKey())
        : undefined
    const generation = this.sessionGeneration
    const send = async (stage: RequestStage, refreshed: boolean) => {
      const attempt: SignedRequestAttempt = {}
      try {
        const response = await this.signedFetch(url, init, session, { bearer: true, idempotencyKey }, attempt)
        return { stage, refreshed, attempt, response }
      } catch (error) {
        return { stage, refreshed, attempt, error }
      }
    }
    const initial = await send('initial', session !== initialSession)
    if (!initial.response) return initial
    const { response } = initial
    const finishInitial = () => {
      if (response.status === 401 || initial.attempt.signedOut) {
        this.logAuthFailure(url.pathname, initial.stage, initial.attempt, initial.refreshed, response)
      }
      return initial
    }

    const loginRequired = requiresLogin(response)
    if (isAccountDisabled(response) || loginRequired) {
      const wasCurrent = this.cloudState.session === session
      const abortReason =
        loginRequired && init?.signal && init.signal === this.modelSyncPromise?.signal
          ? new CherryCloudHttpError(401)
          : undefined
      await this.clearSession(session, isAccountDisabled(response) ? 'disabled' : signOutReason(response), abortReason)
      initial.attempt.signedOut = wasCurrent && !this.cloudState.session
      return finishInitial()
    }
    const currentSession = this.cloudState.session
    if (generation !== this.sessionGeneration || !currentSession) return finishInitial()

    // Cloud strips upstream Cherry-* headers, so upstream 401 bodies cannot invalidate the login.
    const code = response.headers.get('Cherry-Error-Code')
    // The snapshot let this request through, so the next check asks the server again.
    if (
      (response.status === 403 && code !== null && SYNC_INVALIDATING_FORBIDDEN_CODES.has(code)) ||
      isQuotaRefusal(response)
    ) {
      this.modelSyncCache = null
    }
    if (idempotencyKey && isQuotaRefusal(response)) {
      this.refreshAfterQuotaRefusal()
      return initial
    }
    const refreshRequired = response.status === 401 && code === 'AUTH_REQUIRED'
    const replayed = response.status === 409 && code === 'REQUEST_REPLAYED'
    if (!refreshRequired && !replayed) return finishInitial()
    if (refreshRequired && session !== initialSession) return finishInitial()
    if (replayed) session = currentSession

    try {
      init?.signal?.throwIfAborted()
      if (refreshRequired) {
        session = await abortable(
          this.activeSession('reactive_refresh', trackRefresh, currentSession === session, currentSession),
          init?.signal
        )
      }
      init?.signal?.throwIfAborted()
    } catch (error) {
      if (error instanceof CherryCloudSessionRequiredError) return finishInitial()
      discardResponse(response)
      const failure = init?.signal?.aborted ? init.signal.reason : error
      if (replayed) return { stage: 'retry', attempt: {}, refreshed: initial.refreshed, error: failure }
      return { stage: 'reactive_refresh', attempt: refreshAttempt, error: failure }
    }
    if (generation !== this.sessionGeneration || !this.cloudState.session) return finishInitial()
    session = this.cloudState.session

    discardResponse(response)
    const retry = await send('retry', refreshRequired || session !== initialSession)
    if (!retry.response) return retry
    if (requiresLogin(retry.response)) {
      const wasCurrent = this.cloudState.session === session
      const abortReason =
        init?.signal && init.signal === this.modelSyncPromise?.signal ? new CherryCloudHttpError(401) : undefined
      await this.clearSession(session, signOutReason(retry.response), abortReason)
      retry.attempt.signedOut = wasCurrent && !this.cloudState.session
    }
    if (retry.response.status === 401) {
      this.logAuthFailure(url.pathname, retry.stage, retry.attempt, retry.refreshed, retry.response)
    }
    if (
      idempotencyKey &&
      isQuotaRefusal(retry.response) &&
      generation === this.sessionGeneration &&
      this.cloudState.session
    ) {
      this.modelSyncCache = null
      this.refreshAfterQuotaRefusal()
    }
    return retry
  }

  private logAuthFailure(
    endpoint: string,
    stage: RefreshStage | RequestStage,
    attempt: SignedRequestAttempt,
    refreshed: boolean,
    response?: Response
  ): void {
    const failure = attempt.networkFailure
    logger.warn('Cherry Cloud authenticated request failed', {
      endpoint: diagnosticEndpoints.has(endpoint) ? endpoint : '/[redacted]',
      stage,
      httpStatus: response?.status ?? null,
      errorCode: diagnosticErrorCode(response),
      requestId: attempt.requestId,
      refreshed,
      signedOut: attempt.signedOut ?? false,
      ...(failure && { failureKind: failure.kind, failureCode: failure.code })
    })
  }

  public async diagnoseSession(signal?: AbortSignal) {
    signal?.throwIfAborted()
    await this.pruneExpiredState()
    signal?.throwIfAborted()
    const scope = { scope: 'account' as const, host: redactUrlToOrigin(this.getApiOrigin()) }
    const status = this.currentStatus()
    if (status.phase !== 'signed-in') {
      return {
        ...scope,
        status: 'error',
        layer: 'auth',
        authPhase: status.phase,
        signedOut: status.phase === 'signed-out'
      } as const
    }

    const result = await this.executeAuthenticatedFetch('/api/v1/account', { method: 'GET', signal })
    if (signal?.aborted && !isTimeoutError(signal.reason)) {
      if ('response' in result) discardResponse(result.response)
      signal.throwIfAborted()
    }
    if (result.stage === 'session_required') {
      return { ...scope, status: 'error', layer: 'auth', authPhase: 'signed-out', signedOut: true } as const
    }
    const { attempt } = result
    const request = { ...scope, requestId: attempt?.requestId, signedOut: attempt?.signedOut ?? false }
    if (!('refreshed' in result)) {
      const refreshRequest = { ...request, stage: result.stage }
      if (result.error instanceof CherryCloudRefreshError) {
        const { response, requestId } = result.error
        const errorCode = diagnosticErrorCode(response)
        // The refresh can also have chat callers waiting to clone its response.
        discardResponse(response.clone())
        return {
          ...refreshRequest,
          status: 'error',
          layer: 'session_refresh',
          httpStatus: response.status,
          errorCode,
          requestId
        } as const
      }
      if (attempt?.networkFailure || (signal?.aborted && isTimeoutError(signal.reason))) {
        return {
          ...refreshRequest,
          status: 'unreachable',
          layer: 'session_refresh',
          ...(attempt?.networkFailure ?? classifyNetworkError(result.error)),
          signedOut: false
        } as const
      }
      return { ...refreshRequest, status: 'error', layer: 'session_refresh' } as const
    }
    const accountRequest = { ...request, stage: result.stage }
    if ('error' in result) {
      return {
        ...accountRequest,
        status: 'unreachable',
        layer: 'network',
        ...(attempt?.networkFailure ?? classifyNetworkError(result.error)),
        signedOut: false
      } as const
    }
    const { response, refreshed } = result
    const http = { ...accountRequest, httpStatus: response.status, errorCode: diagnosticErrorCode(response) }
    if (request.signedOut) {
      discardResponse(response)
      return { ...http, status: 'error', layer: 'auth', signedOut: true } as const
    }
    if (response.status !== 200) {
      discardResponse(response)
      return { ...http, status: 'error', layer: 'server', refreshed, signedOut: false } as const
    }

    let body: unknown
    try {
      body = await response.json()
      signal?.throwIfAborted()
    } catch (error) {
      if (signal?.aborted && !isTimeoutError(signal.reason)) signal.throwIfAborted()
      if (!(error instanceof SyntaxError) || signal?.aborted) {
        return {
          ...accountRequest,
          status: 'unreachable',
          layer: 'network',
          ...classifyNetworkError(signal?.aborted ? signal.reason : error),
          signedOut: false
        } as const
      }
    }
    const parsed = accountSnapshotSchema.safeParse(body)
    if (!parsed.success) {
      return {
        ...accountRequest,
        status: 'error',
        layer: 'server',
        httpStatus: 200,
        refreshed,
        signedOut: false,
        invalidResponse: true
      } as const
    }
    return {
      ...scope,
      status: 'ok',
      layer: 'ok',
      httpStatus: 200,
      refreshed,
      hasActivePaidSubscription: parsed.data.entitlements.some(
        (entitlement) => entitlement.status === 'active' && !entitlement.is_free
      )
    } as const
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
      discardResponse(response)
      throw new CherryCloudHttpError(response.status)
    }
    const body = await response.json()
    // A response that outlived its session belongs to another account; never hand it to the caller.
    if (generation !== this.sessionGeneration) {
      throw new DOMException('Cherry Cloud request was superseded by a session change', 'AbortError')
    }
    return schema.parse(body)
  }

  private async activeSession(
    stage: RefreshStage,
    trackRefresh: (attempt: SignedRequestAttempt) => void,
    forceRefresh = false,
    expectedSession?: ProductSession
  ): Promise<ProductSession> {
    const generation = this.sessionGeneration
    await this.pruneExpiredState()
    const session = this.cloudState.session
    if (!session || generation !== this.sessionGeneration) throw new CherryCloudSessionRequiredError()
    if (expectedSession && session !== expectedSession) return session
    if (!forceRefresh && session.accessExpiresAt - ACCESS_TOKEN_REFRESH_SKEW_MS > Date.now()) return session
    if (this.refreshPromise?.session === session) {
      trackRefresh(this.refreshPromise.attempt)
      return this.refreshPromise.promise
    }

    const attempt: SignedRequestAttempt = {}
    trackRefresh(attempt)
    const refresh = this.refreshSession(session, attempt)
      .catch((error: unknown) => {
        const response = error instanceof CherryCloudRefreshError ? error.response : undefined
        this.logAuthFailure(SESSION_REFRESH_PATH, stage, attempt, false, response)
        throw error
      })
      .finally(() => {
        if (this.refreshPromise?.promise === refresh) this.refreshPromise = null
      })
    this.refreshPromise = { session, promise: refresh, attempt }
    return refresh
  }

  private async refreshSession(session: ProductSession, attempt: SignedRequestAttempt): Promise<ProductSession> {
    const body = JSON.stringify({ session_id: session.sessionId, refresh_token: session.refreshToken })
    const url = new URL(SESSION_REFRESH_PATH, session.apiOrigin)
    const signal = AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)
    const response = await this.signedFetch(
      url,
      { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, signal },
      session,
      { bearer: false },
      attempt
    )
    if (!response.ok) {
      if (
        isAccountDisabled(response) ||
        requiresLogin(response) ||
        (response.status === 401 && response.headers.get('Cherry-Error-Code') === 'AUTH_REQUIRED')
      ) {
        const wasCurrent = this.cloudState.session === session
        const abortReason =
          response.status === 401 && attempt === this.modelSyncPromise?.refreshAttempt
            ? new CherryCloudHttpError(401)
            : undefined
        await this.clearSession(
          session,
          isAccountDisabled(response) ? 'disabled' : signOutReason(response),
          abortReason
        )
        attempt.signedOut = wasCurrent && !this.cloudState.session
      }
      throw new CherryCloudRefreshError(response, attempt.requestId)
    }
    const payload: unknown = await response.json().catch((error: unknown) => {
      if (signal.aborted || !(error instanceof SyntaxError)) {
        attempt.networkFailure = classifyNetworkError(signal.aborted ? signal.reason : error)
      }
      throw error
    })
    const refreshPayload = refreshProductSessionResponseSchema.safeParse(payload)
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
        attempt.signedOut = !this.cloudState.session
      } catch (clearError) {
        logger.warn('Cherry Cloud Session cleanup failed after persistence failure', {
          reason: clearError instanceof Error ? clearError.message : String(clearError)
        })
      }
      throw error
    }
    this.cloudState = { ...this.cloudState, session: next }
    this.scheduleSessionExpiry(next)
    return next
  }

  private async clearSession(
    expectedSession?: ProductSession,
    reason?: SignOutReason,
    abortReason?: CherryCloudHttpError
  ): Promise<void> {
    const currentSession = this.cloudState.session
    if (!currentSession || (expectedSession && currentSession !== expectedSession)) return
    if (reason) this.reportSignOut(reason)

    cherryAccountCredentialStore.clearSession()
    this.invalidateModelSync(abortReason)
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
    options: { bearer: boolean; idempotencyKey?: string },
    attempt?: SignedRequestAttempt
  ): Promise<Response> {
    init?.signal?.throwIfAborted()
    if (url.origin !== new URL(session.apiOrigin).origin) throw new Error('Cherry Cloud session origin mismatch')
    const device = this.cloudState.device
    if (!device) throw new Error('Cherry Cloud device credentials are unavailable')
    const machineCode = this.machineCode ?? (await getMachineCode())
    init?.signal?.throwIfAborted()
    if (this.cloudState.device !== device) throw new Error('Cherry Cloud device credentials changed')
    this.machineCode = machineCode
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = Buffer.from(init?.body ?? '', 'utf8')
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
    headers.set('Cherry-Device-ID', session.deviceId)
    if (options.bearer) headers.set('Authorization', `Bearer ${session.accessToken}`)
    else headers.delete('Authorization')
    if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey)
    const requestTarget = `${url.pathname}${url.search}`
    const requestId = randomUUID()
    const signature = createDeviceSignature({
      privateKey: device.privateKey,
      machineCode,
      method,
      requestTarget,
      requestId,
      body,
      idempotencyKey: options.idempotencyKey
    })
    for (const [name, value] of Object.entries(signature)) headers.set(name, value)

    if (attempt) attempt.requestId = requestId
    try {
      return await net.fetch(url.toString(), {
        ...init,
        method,
        redirect: 'error',
        headers,
        body: body.byteLength > 0 ? Buffer.from(body) : undefined
      })
    } catch (error) {
      if (attempt) {
        attempt.networkFailure = classifyNetworkError(init?.signal?.aborted ? init.signal.reason : error)
      }
      throw error
    }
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
    const headers = new Headers(init.headers)
    headers.delete('Authorization')
    for (const name of [...headers.keys()]) if (name.toLowerCase().startsWith('cherry-')) headers.delete(name)
    const signature = this.clientSignature({
      method: init.method ?? 'GET',
      path: url.pathname,
      query: url.search.slice(1),
      body: init.body ?? ''
    })
    for (const [name, value] of Object.entries(signature)) headers.set(name, value)
    return net.fetch(url.toString(), { ...init, headers, redirect: 'error' })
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

  private async postJson<T>(
    path: string,
    body: unknown,
    schema: ZodType<T>,
    origin: string,
    signal: AbortSignal
  ): Promise<T> {
    const bodyString = JSON.stringify(body)
    const signature = this.clientSignature({ method: 'POST', path, body: bodyString })
    let response: Response
    try {
      const timeoutSignal = AbortSignal.timeout(CLOUD_CONTROL_REQUEST_TIMEOUT_MS)
      response = await net.fetch(`${origin}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...signature },
        body: bodyString,
        signal: AbortSignal.any([signal, timeoutSignal])
      })
    } catch (error) {
      if (signal?.aborted) throw error
      logger.warn('Cherry Cloud login request could not reach the service', {
        path,
        reason: error instanceof Error ? error.message : String(error)
      })
      throw new CherryCloudLoginUnavailableError()
    }
    if (response.status === 426) throw new CherryCloudUpgradeRequiredError()
    if (response.status === 404 || response.status >= 500) {
      logger.warn('Cherry Cloud login service returned an unavailable response', { path, status: response.status })
      throw new CherryCloudLoginUnavailableError()
    }
    if (isAccountDisabled(response)) {
      this.reportSignOut('disabled')
      throw new Error('Cherry Cloud account is disabled')
    }
    if (response.status === 400 && response.headers.get('Cherry-Error-Code') === 'AUTHORIZATION_INVALID') {
      throw new CherryCloudAuthorizationRejectedError()
    }
    if (!response.ok) {
      throw new Error(`Cherry Cloud login request failed (${response.status})`)
    }
    try {
      return schema.parse(await response.json())
    } catch {
      throw new Error('Cherry Cloud login response was invalid')
    }
  }
}
