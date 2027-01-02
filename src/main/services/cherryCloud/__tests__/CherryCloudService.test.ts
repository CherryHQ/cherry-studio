import { createHash, createHmac, createPublicKey, verify } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

import { AccountsPortalError } from '@cherryinternal/accounts-portal/client'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as GzipRequestBody from '@main/ai/utils/gzipRequestBody'
import type { Model } from '@shared/data/types/model'

import type * as AccountCredentialStore from '../CherryAccountCredentialStore'
import { cherryAccountCredentialStore } from '../CherryAccountCredentialStore'

/** What Cherry Cloud answers an entry with: the exchange body, a refusal, or a reply still in flight. */
type PortalEntryReply = { exchange: unknown } | Error | Promise<unknown>

const mocks = vi.hoisted(() => ({
  setEdition: vi.fn(),
  resetToSystemEdition: vi.fn(),
  takeStartupCredentials: vi.fn(),
  appEdition: 'global' as 'cn' | 'global',
  appIsPackaged: false,
  broadcast: vi.fn(),
  clipboardWriteText: vi.fn(),
  gatewayStart: vi.fn(),
  loopbackOpen: vi.fn(),
  loopbackReceiver: {
    dispose: vi.fn(),
    port: 49152,
    setCompletionOrigin: vi.fn(),
    setExpiresAt: vi.fn()
  },
  portal: {
    create: vi.fn(),
    beginSignIn: vi.fn(),
    completeSignIn: vi.fn(),
    getRegion: vi.fn(),
    enterCloud: vi.fn(),
    entries: [] as Array<PortalEntryReply>,
    regionOrigin: null as string | null
  },
  modelBulkUpdate: vi.fn(),
  modelCreate: vi.fn(),
  modelList: vi.fn(),
  notifyDataChange: vi.fn(),
  isOnline: vi.fn(() => true),
  netFetch: vi.fn(),
  openExternal: vi.fn(),
  savedDevice: null as { publicKey: string; privateKey: string } | null,
  savedSession: null as Record<string, unknown> | null,
  sessionClear: vi.fn(),
  sessionReplace: vi.fn(),
  showMainWindow: vi.fn(),
  tryGzipJsonBodyOverride: null as
    | ((body: string | Buffer<ArrayBuffer>, options?: unknown) => Promise<Uint8Array<ArrayBuffer> | null>)
    | null,
  windowLookup: vi.fn(() => ({ isDestroyed: (): boolean => false }))
}))

vi.mock('@main/ai/utils/gzipRequestBody', async (importOriginal) => {
  const actual = await importOriginal<typeof GzipRequestBody>()
  return {
    ...actual,
    tryGzipJsonBody: (body: string | Buffer<ArrayBuffer>, options?: Parameters<typeof actual.tryGzipJsonBody>[1]) =>
      mocks.tryGzipJsonBodyOverride
        ? mocks.tryGzipJsonBodyOverride(body, options)
        : actual.tryGzipJsonBody(body, options)
  }
})

vi.mock('@main/i18n', () => ({ t: (key: string) => key }))
vi.mock('systeminformation', () => ({
  uuid: vi.fn(async () => ({ os: 'abcdef12123456789abc1234567890ab', hardware: '', macs: [] }))
}))

vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: mocks.notifyDataChange
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: {
    bulkUpdate: mocks.modelBulkUpdate,
    create: mocks.modelCreate,
    list: mocks.modelList
  }
}))

vi.mock('../CherryAccountCredentialStore', async (importOriginal) => ({
  ...(await importOriginal<typeof AccountCredentialStore>()),
  cherryAccountCredentialStore: {
    get: () =>
      mocks.savedDevice
        ? {
            version: 1,
            devicePublicKey: mocks.savedDevice.publicKey,
            devicePrivateKey: mocks.savedDevice.privateKey,
            // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
            session: mocks.savedSession ? structuredClone(mocks.savedSession) : null
          }
        : null,
    replace: (credentials: {
      devicePublicKey: string
      devicePrivateKey: string
      session: Record<string, unknown> | null
    }) => {
      mocks.sessionReplace(credentials)
      mocks.savedDevice = {
        publicKey: credentials.devicePublicKey,
        privateKey: credentials.devicePrivateKey
      }
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      mocks.savedSession = credentials.session ? structuredClone(credentials.session) : null
    },
    clearSession: () => {
      mocks.sessionClear()
      mocks.savedSession = null
    }
  }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const overrides = {
    ApiGatewayService: { start: mocks.gatewayStart },
    IpcApiService: { broadcast: mocks.broadcast },
    MainWindowService: { showMainWindow: mocks.showMainWindow },
    WindowManager: { getWindow: mocks.windowLookup }
  }
  return mockApplicationFactory(overrides)
})

vi.mock('@main/services/DesktopRegionService', () => ({
  desktopRegionService: {
    getEdition: () => mocks.appEdition,
    setEdition: mocks.setEdition,
    resetToSystemEdition: mocks.resetToSystemEdition,
    takeStartupCredentials: mocks.takeStartupCredentials
  }
}))

vi.mock('electron', () => ({
  app: {
    getVersion: () => '2.1.0',
    get isPackaged() {
      return mocks.appIsPackaged
    }
  },
  net: { fetch: mocks.netFetch, isOnline: mocks.isOnline },
  clipboard: { writeText: mocks.clipboardWriteText },
  shell: { openExternal: mocks.openExternal }
}))

vi.mock('../CherryCloudLoopbackCallback', () => ({
  CherryCloudLoopbackCallback: { open: mocks.loopbackOpen }
}))

vi.mock('../portalSignIn', () => ({
  createPortalSignIn: (port: number) => {
    mocks.portal.create(port)
    return {
      beginSignIn: mocks.portal.beginSignIn,
      completeSignIn: mocks.portal.completeSignIn,
      getRegion: mocks.portal.getRegion,
      enterCloud: mocks.portal.enterCloud
    }
  }
}))

import { uuid } from 'systeminformation'

import { application } from '@application'
import { providerRegistryService } from '@data/services/ProviderRegistryService'

import {
  CherryCloudAmdEntryError,
  CherryCloudLoginUnavailableError,
  CherryCloudPortalOpenError,
  CherryCloudService
} from '../CherryCloudService'
import { CLOUD_API_ORIGINS } from '../cloudOrigin'

const resolveRegistryModels = vi.spyOn(providerRegistryService, 'resolveModels')

const sessionId = '00000000-0000-4000-8000-000000000010'
const accountId = '00000000-0000-4000-8000-000000000020'
const accountPlansEntry = (id = accountId) =>
  `https://cloud.cherryai.com/account/login?profile=${id}&return_to=%2Faccount%2Fplans`
const deviceId = '00000000-0000-4000-8000-000000000030'
const token = (character: string) => character.repeat(42) + 'A'
const accountSnapshot = {
  account: { id: accountId },
  session: { id: sessionId, expires_at: '2030-02-01T03:04:05Z' },
  device: { id: deviceId },
  entitlements: [
    {
      plan_id: '00000000-0000-4000-8000-000000000040',
      plan_name: '免费套餐',
      is_free: true,
      status: 'active',
      model_ids: ['deepseek-free']
    },
    {
      plan_id: '00000000-0000-4000-8000-000000000041',
      plan_name: 'GO 套餐',
      is_free: false,
      status: 'active',
      model_ids: ['deepseek-go']
    },
    {
      plan_id: '00000000-0000-4000-8000-000000000042',
      plan_name: '已过期套餐',
      is_free: false,
      status: 'inactive',
      model_ids: ['deepseek-inactive']
    }
  ]
}
const cloudModelCatalog = {
  data: [
    {
      id: 'deepseek-free',
      display_name: 'DeepSeek Free',
      endpoint_type: 'anthropic-messages',
      context_window: 128_000,
      max_output_tokens: 8_192,
      capabilities: ['function-call'],
      available_features: ['agent']
    },
    {
      id: 'deepseek-go',
      display_name: 'DeepSeek GO',
      endpoint_type: 'anthropic-messages',
      context_window: 256_000,
      max_output_tokens: 16_384,
      capabilities: ['function-call', 'reasoning'],
      available_features: ['agent', 'chat', 'translate']
    },
    {
      id: 'deepseek-inactive',
      display_name: 'DeepSeek Inactive',
      endpoint_type: 'anthropic-messages',
      context_window: 64_000,
      max_output_tokens: 4_096,
      capabilities: [],
      available_features: ['agent']
    }
  ]
}
function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function cloudErrorResponse(status: number, code: string): Response {
  const response = jsonResponse({ type: 'error', error: { code, message: code } }, status)
  response.headers.set('Cherry-Error-Code', code)
  return response
}

const AUTO_POLICY_PATH = '/v1/auto-model/policy'
// Unless a test queues a policy, Cloud answers as a server with Auto switched off.
const disabledAutoPolicy = { schema_version: 1, enabled: false, refresh_interval_seconds: 300, router_mode: 'policy' }

type RouteReply = Response | Promise<Response> | ((init: RequestInit) => Response | Promise<Response>)

const routeReplies = new Map<string, RouteReply[]>()

function requestPath(input: unknown): string {
  const url = new URL(String(input))
  return `${url.pathname}${url.search}`
}

function mockCloudRoute(path: string, ...replies: RouteReply[]): void {
  const queued = routeReplies.get(path) ?? []
  queued.push(...replies)
  routeReplies.set(path, queued)
}

function installCloudRouteFixture(): void {
  routeReplies.clear()
  mocks.netFetch.mockReset()
  mocks.netFetch.mockImplementation((input: unknown, init: RequestInit = {}) => {
    const path = requestPath(input)
    const reply =
      routeReplies.get(path)?.shift() ?? (path === AUTO_POLICY_PATH ? jsonResponse(disabledAutoPolicy) : null)
    if (!reply) throw new Error(`Unexpected Cloud request: ${path}`)
    return typeof reply === 'function' ? reply(init) : reply
  })
}

function requestCalls(path: string) {
  return mocks.netFetch.mock.calls.filter(([input]) => requestPath(input) === path)
}

const portalStartUrl = 'https://accounts-portal.cherryai.com/app/start?authorize=x&switch=y'
const portalState = 'portal-state'

/** The callback the browser returns with; the SDK checks its OIDC state and issuer. */
function portalCallback(params = `code=${token('D')}&state=${portalState}`): URL {
  return new URL(`http://127.0.0.1/cloud-auth/callback?${params}`)
}

/** The device the latest portal entry presented to Cherry Cloud. */
function enteredDevice(): Record<string, unknown> {
  const device = mocks.portal.enterCloud.mock.calls.at(-1)?.[0]
  if (!device) throw new Error('Expected a Cherry Cloud entry')
  return device
}

/** The Cloud API origin config-service names for the region the browser signed in to. */
function regionOrigin(): string {
  if (mocks.portal.regionOrigin) return mocks.portal.regionOrigin
  const configured = import.meta.env.MAIN_VITE_CHERRY_CLOUD_API_ORIGIN?.trim()
  return configured ? new URL(configured).origin : CLOUD_API_ORIGINS[mocks.appEdition]
}

function installPortalFixture(): void {
  mocks.portal.entries = []
  mocks.portal.regionOrigin = null
  mocks.portal.create.mockReset()
  mocks.portal.beginSignIn.mockReset().mockResolvedValue({ url: portalStartUrl, redirectUris: [] })
  mocks.portal.completeSignIn.mockReset().mockImplementation(async (resultUrl: string) => {
    if (new URL(resultUrl).searchParams.get('state') !== portalState) {
      throw new AccountsPortalError('state_mismatch', 'the result belongs to another sign-in')
    }
    const error = new URL(resultUrl).searchParams.get('error')
    if (error) throw new AccountsPortalError(error, error)
    return { _tag: 'signedIn' }
  })
  mocks.portal.getRegion.mockReset().mockImplementation(() => ({ endpoints: { cloudApiOrigin: regionOrigin() } }))
  mocks.portal.enterCloud.mockReset().mockImplementation(async () => {
    const reply = mocks.portal.entries.shift()
    if (!reply) throw new Error('Unexpected Cherry Cloud entry')
    if (reply instanceof Error) throw reply
    if (reply instanceof Promise) return reply
    return portalEntry(reply.exchange)
  })
}

function loopbackCallback(): (url: URL) => Promise<void> {
  const callback = mocks.loopbackOpen.mock.calls.at(-1)?.[0]
  if (!callback) throw new Error('Expected an active loopback callback')
  return callback
}

function refreshedTokenSet() {
  return {
    token_set: {
      token_type: 'Bearer',
      access_token: token('H'),
      expires_in: 600,
      refresh_token: token('I'),
      session_id: sessionId,
      session_expires_at: '2030-02-01T03:04:05Z'
    }
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

function exchangeResponse(expiresIn = 600, sessionExpiresAt = '2030-02-01T03:04:05Z') {
  return {
    token_set: {
      token_type: 'Bearer',
      access_token: token('F'),
      expires_in: expiresIn,
      refresh_token: token('G'),
      session_id: sessionId,
      session_expires_at: sessionExpiresAt
    },
    account: {
      measured_at: '2030-01-02T03:04:05Z',
      account: { id: accountId, status: 'active', display_name: 'Sora' },
      session: { id: sessionId, status: 'active', expires_at: '2030-02-01T03:04:05Z' },
      device: { id: deviceId, status: 'active' },
      entitlement: { key: 'free-model', status: 'active' },
      quota_pools: []
    }
  }
}

/** What the SDK returns from a Cherry Cloud entry. */
function portalEntry(exchange: unknown = exchangeResponse()) {
  const { token_set, account } = exchange as { token_set: unknown; account: unknown }
  return { apiOrigin: regionOrigin(), tokenSet: token_set, account }
}

/** Queues what Cherry Cloud answers when the next sign-in enters it, optionally in another region. */
function mockAuthorizationFlow(exchange: unknown = exchangeResponse(), apiOrigin?: string): void {
  if (apiOrigin) mocks.portal.regionOrigin = apiOrigin
  mocks.portal.entries.push({ exchange })
}

function gatewayCatalogOf(catalog: unknown) {
  return { data: (catalog as { data: { id: string }[] }).data.map(({ id }) => ({ id })) }
}

function mockModelSync(
  account: unknown = accountSnapshot,
  catalog: unknown = cloudModelCatalog,
  gatewayCatalog: unknown = gatewayCatalogOf(catalog)
): void {
  mockCloudRoute('/api/v1/account', jsonResponse(account))
  mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(catalog))
  mockCloudRoute('/v1/gateway/models', jsonResponse(gatewayCatalog))
}

async function createService(): Promise<CherryCloudService> {
  const service = new CherryCloudService()
  MockApplicationUtils.setService('CherryCloudService', service)
  await service._doInit()
  return service
}

function accountPlansWith(entitlementIds: string[]): Response {
  return jsonResponse({
    measured_at: '2030-01-02T03:00:00Z',
    available_plans: [],
    entitlements: entitlementIds.map((id) => ({
      id,
      source: 'checkout',
      plan: {
        id: '00000000-0000-4000-8000-000000000041',
        display_name: 'Plus',
        is_free: false,
        default_for_new_accounts: false,
        quota_pool_count: 0,
        model_count: 1,
        purchase_available: true
      },
      state: 'active',
      starts_at: '2030-01-02T03:00:00Z',
      quota_pools: []
    }))
  })
}

async function startAuthorization(service: CherryCloudService) {
  void service.startLogin().catch(() => undefined)
  await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
  return service.getStatus()
}

async function createSignedInService(): Promise<CherryCloudService> {
  mockAuthorizationFlow()
  mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })

  const service = await createService()
  await startAuthorization(service)
  await loopbackCallback()(portalCallback())
  await service['syncEntitledModels']()
  mocks.netFetch.mockClear()
  mocks.broadcast.mockClear()
  mocks.modelCreate.mockClear()
  mocks.modelBulkUpdate.mockClear()
  return service
}

describe('CherryCloudService', () => {
  beforeEach(() => {
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET', 'cloud-login-test-secret')
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', '')
    CherryCloudService.resetInstances()
    vi.clearAllMocks()
    mocks.takeStartupCredentials.mockReset().mockImplementation(() => cherryAccountCredentialStore.get())
    installCloudRouteFixture()
    installPortalFixture()
    mocks.appEdition = 'global'
    mocks.appIsPackaged = false
    mocks.savedDevice = null
    mocks.savedSession = null
    mocks.tryGzipJsonBodyOverride = null
    mocks.modelList.mockReturnValue([])
    mocks.modelCreate.mockReturnValue([])
    mocks.modelBulkUpdate.mockReturnValue([])
    resolveRegistryModels.mockReturnValue([])
    mocks.gatewayStart.mockResolvedValue(undefined)
    mocks.openExternal.mockResolvedValue(undefined)
    mocks.windowLookup.mockImplementation(() => ({ isDestroyed: () => false }))
    mocks.loopbackOpen.mockResolvedValue(mocks.loopbackReceiver)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each(['sign-in', 'entry'])('stays signed out when the %s is refused', async (step) => {
    const refusal = new AccountsPortalError('AUTHORIZATION_INVALID', 'refused', { status: 400 })
    if (step === 'sign-in') {
      mocks.portal.completeSignIn.mockRejectedValueOnce(
        new AccountsPortalError('invalid_grant', 'refused', { status: 400 })
      )
    } else mocks.portal.entries.push(refusal)
    const service = await createService()

    await startAuthorization(service)
    await expect(loopbackCallback()(portalCallback())).rejects.toThrow()

    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.savedSession).toBeNull()
    expect(mocks.portal.enterCloud).toHaveBeenCalledTimes(step === 'entry' ? 1 : 0)
    await service._doStop()
  })

  it('persists the signed-in account across service restarts', async () => {
    mockAuthorizationFlow()
    mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })

    const service = await createService()
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })

    expect(await startAuthorization(service)).toMatchObject({
      phase: 'authorizing',
      accountId: null,
      displayName: null
    })
    expect(mocks.savedSession).toBeNull()
    expect(mocks.openExternal).toHaveBeenCalledWith(portalStartUrl)
    expect(mocks.portal.create).toHaveBeenCalledWith(49152)
    // A forced login would ignore the account the browser is already signed in with.
    expect(mocks.portal.beginSignIn).toHaveBeenCalledExactlyOnceWith()

    const callback = loopbackCallback()
    await callback(portalCallback())
    expect(mocks.portal.completeSignIn).toHaveBeenCalledWith(portalCallback().toString())
    expect(enteredDevice()).toMatchObject({
      platform: process.platform === 'win32' ? 'windows' : process.platform,
      clientVersion: '2.1.0'
    })
    expect(enteredDevice().publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(enteredDevice().machineCode).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    expect(mocks.gatewayStart).toHaveBeenCalledOnce()
    expect(mocks.showMainWindow).toHaveBeenCalledOnce()
    expect(mocks.savedSession).toMatchObject({ apiOrigin: 'https://cloud.cherryai.com' })
    await service['syncEntitledModels']()

    mocks.netFetch.mockClear()
    mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
    mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })
    CherryCloudService.resetInstances()
    const restarted = await createService()
    expect(await restarted.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(5))
    expect(mocks.netFetch.mock.calls.map(([url]) => url)).toEqual([
      'https://cloud.cherryai.com/api/v1/product-sessions/refresh',
      'https://cloud.cherryai.com/api/v1/account',
      'https://cloud.cherryai.com/v1/models?limit=1000&catalog=full',
      'https://cloud.cherryai.com/v1/gateway/models',
      'https://cloud.cherryai.com/v1/auto-model/policy'
    ])
  })

  it.each([
    ['another production region', 'https://cloud.cherryai.com.cn'],
    ['a development server', 'http://localhost:9084'],
    ['credentials without a recorded origin', undefined]
  ] as const)('requires login without sending saved credentials when using %s', async (_label, nextOrigin) => {
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', 'https://cloud.cherryai.com')
    const service = await createSignedInService()
    await service._doStop()
    if (nextOrigin) {
      vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', nextOrigin)
    } else {
      delete mocks.savedSession!.apiOrigin
    }
    mocks.netFetch.mockClear()
    CherryCloudService.resetInstances()

    const restarted = await createService()

    expect(await restarted.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect((await restarted.authenticatedFetch('/v1/models')).status).toBe(401)
    expect(mocks.netFetch).not.toHaveBeenCalled()
  })

  it.each(['cn', 'global'] as const)(
    'restores a %s session and its paid subscription in the original region',
    async (edition) => {
      mocks.appEdition = edition
      const origin = edition === 'cn' ? 'https://cloud.cherryai.com.cn' : 'https://cloud.cherryai.com'
      const service = await createSignedInService()
      await service._doStop()
      mocks.takeStartupCredentials.mockReturnValueOnce(cherryAccountCredentialStore.get())
      mocks.savedDevice = null
      mocks.appEdition = edition === 'cn' ? 'global' : 'cn'
      mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
      mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })
      CherryCloudService.resetInstances()

      const restarted = await createService()

      expect(await restarted.getStatus()).toMatchObject({ phase: 'signed-in', accountId })
      await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(5))
      const entitlementId = '00000000-0000-4000-8000-000000000050'
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([entitlementId]))

      await expect(
        restarted.refreshAccount({ scopeId: restarted.getCurrentScopeId(), reason: 'initial' })
      ).resolves.toMatchObject({
        outcome: 'refreshed',
        receipt: {
          status: { phase: 'signed-in', accountId },
          plans: {
            freshness: 'fresh',
            value: { entitlements: [{ id: entitlementId, state: 'active', plan: { is_free: false } }] }
          },
          models: {
            freshness: 'fresh',
            value: { entitledModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'] }
          }
        }
      })
      expect(new Set(mocks.netFetch.mock.calls.map(([url]) => new URL(String(url)).origin))).toEqual(new Set([origin]))
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
      expect(mocks.savedSession?.apiOrigin).toBe(origin)
    }
  )

  it('authorizes and restores a development session on the configured backend', async () => {
    const origin = 'http://127.0.0.1:8084'
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', `${origin}/`)
    const service = await createSignedInService()
    expect(mocks.savedSession?.apiOrigin).toBe(origin)
    await service._doStop()
    CherryCloudService.resetInstances()
    mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
    mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })

    const restarted = await createService()
    expect(await restarted.getStatus()).toMatchObject({ phase: 'signed-in', accountId })
    expect((await restarted.authenticatedFetch('/api/v1/account')).ok).toBe(true)
    expect(requestCalls('/api/v1/product-sessions/refresh')[0]?.[0]).toBe(`${origin}/api/v1/product-sessions/refresh`)
  })

  it('uses the region the sign-in entered and resets it at sign-out', async () => {
    mocks.appEdition = 'cn'
    mocks.portal.regionOrigin = CLOUD_API_ORIGINS.global

    const service = await createSignedInService()
    expect(mocks.savedSession?.apiOrigin).toBe('https://cloud.cherryai.com')
    expect(mocks.setEdition).toHaveBeenCalledWith('global')

    mocks.setEdition.mockClear()
    mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
    await service.revokeCurrentSession()
    expect(mocks.savedSession).toBeNull()
    expect(mocks.resetToSystemEdition).toHaveBeenCalledOnce()
    expect(mocks.setEdition).not.toHaveBeenCalled()
  })

  it('requires sign-in when an upgraded session lacks a trusted origin', async () => {
    mocks.appEdition = 'cn'
    const previous = await createSignedInService()
    await previous._doStop()
    delete mocks.savedSession!.apiOrigin
    mocks.appEdition = 'global'
    CherryCloudService.resetInstances()

    const unified = await createService()

    expect(await unified.getStatus()).toMatchObject({ phase: 'signed-out' })
    expect((await unified.authenticatedFetch('/v1/models')).status).toBe(401)
    expect(mocks.netFetch).not.toHaveBeenCalled()
  })

  it('reads the public plan catalog without a session or signature', async () => {
    const service = await createService()
    mockCloudRoute(
      '/api/v1/public/plans',
      jsonResponse({
        measured_at: '2030-01-02T03:00:00Z',
        plans: [
          {
            id: '00000000-0000-4000-8000-000000000041',
            display_name: 'Plus',
            is_free: false,
            default_for_new_accounts: false,
            models: [{ id: 'plus-model', display_name: 'Plus model', capabilities: [], available_features: ['chat'] }]
          }
        ]
      })
    )

    const catalog = await service.getPublicPlans()

    expect(catalog.plans[0].models.map((model) => model.id)).toEqual(['plus-model'])
    const headers = new Headers(requestCalls('/api/v1/public/plans')[0][1].headers)
    expect(headers.has('Authorization')).toBe(false)
    expect(headers.has('X-Signature')).toBe(false)
  })

  describe('signed-out catalog', () => {
    const catalogModel = (id: string, extra: Record<string, unknown>) => ({
      ...cloudModelCatalog.data[1],
      id,
      display_name: id,
      endpoint_type: 'openai-chat-completions',
      ...extra
    })
    const guestCatalog = {
      data: [
        catalogModel('plan-model', { requires_login: true }),
        catalogModel('guest-model', { standalone: true, requires_login: false }),
        catalogModel('member-model', { standalone: true, requires_login: true }),
        catalogModel('amd/qwen', {
          provider: 'amd',
          requires_login: true,
          activation_required: true,
          activation_endpoint: '/api/v1/amd/desktop/entry'
        })
      ]
    }

    it('signs the catalog with the client HMAC and unlocks only guest-callable standalone models', async () => {
      const service = await createService()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(guestCatalog))

      const result = await service['syncEntitledModels']()

      expect(result).toMatchObject({
        entitledModelIds: ['cherryai-subscription::guest-model'],
        freeModelIds: ['cherryai-subscription::guest-model'],
        defaultModelId: null,
        availableModelIds: {
          agent: ['cherryai-subscription::guest-model'],
          general: ['cherryai-subscription::guest-model']
        }
      })
      expect(result.signInRequiredModels.map((model) => model.id)).toEqual(['member-model'])
      expect(result.catalogModelIds).toEqual([
        'cherryai-subscription::plan-model',
        'cherryai-subscription::guest-model',
        'cherryai-subscription::member-model',
        'cherryai-subscription::amd/qwen'
      ])
      expect(result.amdActivationRequiredModels.map((model) => model.id)).toEqual(['amd/qwen'])
      const created = mocks.modelCreate.mock.calls.flatMap(([rows]) => rows.map((row: any) => row.dto.modelId))
      expect(created).toEqual(['guest-model'])
      const headers = new Headers(requestCalls('/v1/models?limit=1000&catalog=full')[0][1].headers)
      const timestamp = headers.get('X-Timestamp')
      expect(headers.has('Authorization')).toBe(false)
      expect(headers.has('Cherry-Device-ID')).toBe(false)
      expect(headers.get('X-Client-ID')).toBe('cherry-studio')
      expect(headers.get('X-Signature')).toBe(
        createHmac('sha256', 'cloud-login-test-secret')
          .update(`GET\n/v1/models\nlimit=1000&catalog=full\ncherry-studio\n${timestamp}\n`)
          .digest('hex')
      )
    })

    it('signs the gateway catalog with the client HMAC over its exact path and an empty query', async () => {
      const service = await createService()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(guestCatalog))
      mockCloudRoute('/v1/gateway/models', jsonResponse({ data: [{ id: 'guest-model', gateway_enabled: true }] }))

      const result = await service['syncEntitledModels']()

      expect(result.gatewayAvailableModelIds).toEqual(['cherryai-subscription::guest-model'])
      const [, init] = requestCalls('/v1/gateway/models')[0]
      const headers = new Headers(init.headers)
      const timestamp = headers.get('X-Timestamp')
      expect(init.body).toBeUndefined()
      expect(headers.has('Authorization')).toBe(false)
      expect(headers.has('Idempotency-Key')).toBe(false)
      expect(headers.get('X-Signature')).toBe(
        createHmac('sha256', 'cloud-login-test-secret')
          .update(`GET\n/v1/gateway/models\n\ncherry-studio\n${timestamp}\n`)
          .digest('hex')
      )
    })

    it('leaves signed-out users with plan previews when the server refuses the catalog', async () => {
      const service = await createService()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', cloudErrorResponse(401, 'AUTH_REQUIRED'))

      // An unread catalog must not make every stored model look delisted.
      await expect(service['syncEntitledModels']()).resolves.toMatchObject({
        entitledModelIds: [],
        amdActivationRequiredModels: [],
        signInRequiredModels: [],
        catalogModelIds: null
      })
    })

    it('calls a guest model with the client HMAC over the exact body and no session headers', async () => {
      const service = await createService()
      const body = JSON.stringify({ model: 'guest-model', messages: [{ role: 'user', content: 'hi' }] })
      mockCloudRoute('/v1/chat/completions', jsonResponse({ id: 'done' }))

      const response = await service.modelFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer managed-by-cherry-cloud', 'Content-Type': 'application/json' },
        body
      })

      expect(response.status).toBe(200)
      const [[, init]] = requestCalls('/v1/chat/completions')
      const headers = new Headers(init.headers)
      const timestamp = headers.get('X-Timestamp')
      expect(init.body).toBe(body)
      expect(headers.has('Authorization')).toBe(false)
      expect(headers.has('Idempotency-Key')).toBe(false)
      expect(headers.get('X-Signature')).toBe(
        createHmac('sha256', 'cloud-login-test-secret')
          .update(`POST\n/v1/chat/completions\n\ncherry-studio\n${timestamp}\n${body}`)
          .digest('hex')
      )
    })

    it('makes login-only standalone models usable once signed in, without a plan', async () => {
      const service = await createSignedInService()
      mockModelSync({ ...accountSnapshot, entitlements: [] }, guestCatalog)

      const result = await service['syncEntitledModels']()

      expect(result.entitledModelIds).toEqual([
        'cherryai-subscription::guest-model',
        'cherryai-subscription::member-model'
      ])
      expect(result.signInRequiredModels).toEqual([])
    })
  })

  describe('Auto model policy', () => {
    const planId = '11111111-1111-4111-8111-111111111111'
    const candidate = (modelId: string, extra: Record<string, unknown> = {}) => ({
      model_id: modelId,
      display_name: modelId,
      endpoint_type: 'openai-chat-completions',
      health: 'healthy',
      is_free: false,
      capabilities: ['function-call'],
      context_window: 64_000,
      max_output_tokens: 4_096,
      ...extra
    })
    const enabledPolicy = (extra: Record<string, unknown> = {}) => ({
      schema_version: 1,
      enabled: true,
      scope: 'plan',
      plan_id: planId,
      revision: 4,
      policy_hash: '36e4fbf5f848abe2',
      generated_at: '2026-12-15T12:00:00Z',
      refresh_interval_seconds: 300,
      router_mode: 'policy',
      auto_model: {
        id: 'auto',
        display_name: 'auto',
        description: '按当前任务自动选择模型',
        is_default: true,
        is_free: false,
        context_window: 128_000,
        max_output_tokens: 8_192,
        capabilities: ['function-call', 'reasoning'],
        available_features: ['chat']
      },
      default_profile: 'chat',
      session_stickiness: { mode: 'upgrade_only', reset_on_policy_revision_change: false },
      fallback: {
        max_attempts: 3,
        retry_on_errors: ['timeout', 'upstream_unavailable'],
        only_before_first_token: true
      },
      profiles: {
        chat: {
          candidates: [
            candidate('flash-chat'),
            candidate('reason-chat', {
              endpoint_type: 'anthropic-messages',
              capabilities: ['function-call', 'reasoning'],
              when_reasoning: 'required'
            })
          ],
          fallback_model_ids: ['flash-chat', 'reason-chat']
        }
      },
      ...extra
    })
    const guestPolicy = () => enabledPolicy({ scope: 'global', plan_id: null, revision: 2 })
    const emptyCatalog = () => jsonResponse({ data: [] })
    const guestModelCatalog = () => ({
      data: [{ ...cloudModelCatalog.data[1], id: 'guest-model', standalone: true, requires_login: false }]
    })
    const policyCalls = () => requestCalls(AUTO_POLICY_PATH)
    /** The policy is read beside model sync; this waits for that read and returns what the receipt publishes. */
    async function publishedPolicy(service: CherryCloudService) {
      await service['autoPolicyRead']?.promise
      const models = service.getAccountReceipt().models
      return models.freshness === 'unknown' ? undefined : models.value.autoPolicy
    }
    async function withFakeClock(run: () => Promise<void>) {
      vi.useFakeTimers()
      try {
        vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
        await run()
      } finally {
        vi.useRealTimers()
      }
    }

    it('reads the guest policy with the client HMAC over an empty body', async () => {
      const service = await createService()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog())
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(guestPolicy()))

      await service['syncEntitledModels']()
      const policy = await publishedPolicy(service)

      expect(policy).toMatchObject({
        version: 'global//2',
        policyHash: '36e4fbf5f848abe2',
        autoModel: { displayName: 'auto', isDefault: true, availableFeatures: ['chat'] },
        defaultProfile: 'chat',
        stickiness: { mode: 'upgrade_only', resetOnRevisionChange: false },
        fallback: { maxAttempts: 3, retryOnErrors: ['timeout', 'upstream_unavailable'] }
      })
      expect(policy?.profiles.chat?.candidates.map((model) => model.modelId)).toEqual(['flash-chat', 'reason-chat'])
      expect((await service.syncEntitledModelsIfStale()).autoPolicy?.version).toBe('global//2')
      const headers = new Headers(policyCalls()[0][1].headers)
      expect(headers.has('Authorization')).toBe(false)
      expect(headers.get('X-Signature')).toBe(
        createHmac('sha256', 'cloud-login-test-secret')
          .update(`GET\n/v1/auto-model/policy\n\ncherry-studio\n${headers.get('X-Timestamp')}\n`)
          .digest('hex')
      )
    })

    it('reads the signed-in policy with the session and device signature', async () => {
      const service = await createSignedInService()
      mockModelSync()
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy()))
      // As after an AMD activation: the policy read at sign-in no longer describes the account.
      service['dropModelSnapshots']()

      await service['syncEntitledModels']()

      expect((await publishedPolicy(service))?.version).toBe(`plan/${planId}/4`)
      const headers = new Headers(policyCalls()[0][1].headers)
      expect(headers.get('Authorization')).toMatch(/^Bearer /)
      expect(headers.get('Cherry-Request-ID')).toBeTruthy()
      expect(headers.has('X-Signature')).toBe(false)
    })

    it('publishes models without waiting for a slow policy read', async () => {
      const service = await createService()
      const policyRequest = deferred<Response>()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(guestModelCatalog()))
      mockCloudRoute(AUTO_POLICY_PATH, policyRequest.promise)

      await expect(service['syncEntitledModels']()).resolves.toMatchObject({
        entitledModelIds: ['cherryai-subscription::guest-model'],
        autoPolicy: null
      })

      policyRequest.resolve(jsonResponse(guestPolicy()))
      expect((await publishedPolicy(service))?.version).toBe('global//2')
      expect((await service.syncEntitledModelsIfStale()).autoPolicy?.version).toBe('global//2')
    })

    it('reads the policy again at its own interval, even while the model snapshot is still fresh', async () => {
      await withFakeClock(async () => {
        const service = await createService()
        mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog(), emptyCatalog())
        mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy({ refresh_interval_seconds: 90 })))
        await service['syncEntitledModels']()
        await publishedPolicy(service)

        // A new model snapshot at 61 s reuses the policy and stays fresh until 121 s.
        await vi.advanceTimersByTimeAsync(61_000)
        await service.syncEntitledModelsIfStale()
        await publishedPolicy(service)
        expect(policyCalls()).toHaveLength(1)

        mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy({ policy_hash: 'ff1ab731f98de3c0' })))
        await vi.advanceTimersByTimeAsync(30_000)
        await service.syncEntitledModelsIfStale()

        expect((await publishedPolicy(service))?.policyHash).toBe('ff1ab731f98de3c0')
        expect((await service.syncEntitledModelsIfStale()).autoPolicy?.policyHash).toBe('ff1ab731f98de3c0')
        expect(policyCalls()).toHaveLength(2)
      })
    })

    it('reads the policy again for the account that signs in', async () => {
      const service = await createService()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog())
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(guestPolicy()))
      await service['syncEntitledModels']()
      await publishedPolicy(service)

      const accountPolicy = deferred<Response>()
      mockAuthorizationFlow()
      mockModelSync()
      mockCloudRoute(AUTO_POLICY_PATH, accountPolicy.promise)
      await startAuthorization(service)
      await loopbackCallback()(portalCallback())

      // Until the account's own policy answers, the guest policy must not stand in for it.
      expect((await service.syncEntitledModelsIfStale()).autoPolicy).toBeNull()
      accountPolicy.resolve(jsonResponse(enabledPolicy()))
      expect((await publishedPolicy(service))?.version).toBe(`plan/${planId}/4`)
      expect(new Headers(policyCalls()[1][1].headers).get('Authorization')).toMatch(/^Bearer /)
    })

    it('reads the policy again on a full account refresh', async () => {
      const service = await createSignedInService()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy({ revision: 5 })))

      const refreshed = await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
      await publishedPolicy(service)

      expect(refreshed).toMatchObject({ outcome: 'refreshed' })
      expect(service.getAccountReceipt().models).toMatchObject({
        freshness: 'fresh',
        value: { autoPolicy: { version: `plan/${planId}/5` } }
      })
      expect(policyCalls()).toHaveLength(1)
    })

    it('publishes when the refresh read answers, even with an unchanged policy, that it follows the plans', async () => {
      const service = await createSignedInService()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy()))
      await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'initial' })
      await publishedPolicy(service)
      expect(service.getAccountReceipt().autoPolicyFollowsPlans).toBe(true)

      const policyRead = deferred<Response>()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute(AUTO_POLICY_PATH, policyRead.promise)
      const refreshed = await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
      // The plans are new, but the policy they carry was read before them.
      expect(refreshed).toMatchObject({ receipt: { autoPolicyFollowsPlans: false } })
      mocks.broadcast.mockClear()

      policyRead.resolve(jsonResponse(enabledPolicy()))
      await publishedPolicy(service)

      expect(mocks.broadcast).toHaveBeenCalledWith(
        'cherry_cloud.account_changed',
        expect.objectContaining({
          autoPolicyFollowsPlans: true,
          models: expect.objectContaining({ value: expect.objectContaining({ autoPolicy: expect.anything() }) })
        })
      )
    })

    it('does not count a policy read that started before the plans read as following them', async () => {
      const service = await createSignedInService()
      const olderRead = deferred<Response>()
      const refreshRead = deferred<Response>()
      mockModelSync()
      mockCloudRoute(AUTO_POLICY_PATH, olderRead.promise)
      service['dropModelSnapshots']()
      await service['syncEntitledModels']()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute(AUTO_POLICY_PATH, refreshRead.promise)
      await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })

      olderRead.resolve(jsonResponse(enabledPolicy()))
      await vi.waitFor(() =>
        expect(service.getAccountReceipt().models).toMatchObject({
          value: { autoPolicy: { version: `plan/${planId}/4` } }
        })
      )
      expect(service.getAccountReceipt().autoPolicyFollowsPlans).toBe(false)

      refreshRead.resolve(jsonResponse(enabledPolicy({ revision: 5 })))
      expect((await publishedPolicy(service))?.version).toBe(`plan/${planId}/5`)
      expect(service.getAccountReceipt().autoPolicyFollowsPlans).toBe(true)
    })

    it('reads the policy for a refresh only after its plans answer', async () => {
      const service = await createSignedInService()
      await publishedPolicy(service)
      const plansReply = deferred<Response>()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', plansReply.promise)
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy()))

      const refresh = service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
      await vi.waitFor(() => expect(requestCalls('/api/v1/account/plans')).toHaveLength(1))
      await new Promise((resolve) => setTimeout(resolve, 0))
      // A plan activated between the two requests would otherwise be missing from the policy.
      expect(policyCalls()).toHaveLength(0)

      plansReply.resolve(accountPlansWith([]))
      await refresh
      await vi.waitFor(() => expect(policyCalls()).toHaveLength(1))
      await publishedPolicy(service)
      expect(service.getAccountReceipt().autoPolicyFollowsPlans).toBe(true)
    })

    it.each(['a failed', 'a backed-off', 'an aborted'] as const)(
      'leaves the policy behind the plans after %s read',
      async (kind) => {
        const service = await createSignedInService()
        const refresh = async () => {
          mockModelSync()
          mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
          await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
        }
        mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy()))
        await refresh()
        await vi.waitFor(() => expect(policyCalls()).toHaveLength(1))
        await publishedPolicy(service)
        expect(service.getAccountReceipt().autoPolicyFollowsPlans).toBe(true)

        const unavailable = cloudErrorResponse(503, 'CLOUD_SERVICE_UNAVAILABLE')
        if (kind === 'a backed-off') {
          unavailable.headers.set('Retry-After', '1200')
          mockCloudRoute(AUTO_POLICY_PATH, unavailable)
          await refresh()
          await vi.waitFor(() => expect(policyCalls()).toHaveLength(2))
          await publishedPolicy(service)
          // The next refresh moves the floor but sends no read while Retry-After lasts.
          await refresh()
          await new Promise((resolve) => setTimeout(resolve, 0))
          expect(policyCalls()).toHaveLength(2)
        } else if (kind === 'a failed') {
          mockCloudRoute(AUTO_POLICY_PATH, unavailable)
          await refresh()
          await vi.waitFor(() => expect(policyCalls()).toHaveLength(2))
        } else {
          const policyRead = deferred<Response>()
          mockCloudRoute(AUTO_POLICY_PATH, policyRead.promise)
          await refresh()
          await vi.waitFor(() => expect(policyCalls()).toHaveLength(2))
          // As after a quota refusal or a wake-up, which retire the pending read.
          service['dropModelSnapshots']()
          policyRead.resolve(jsonResponse(enabledPolicy({ revision: 5 })))
        }
        await publishedPolicy(service)
        await new Promise((resolve) => setTimeout(resolve, 0))

        expect(service.getAccountReceipt()).toMatchObject({
          autoPolicyFollowsPlans: false,
          models: { value: { autoPolicy: { version: `plan/${planId}/4` } } }
        })
      }
    )

    it('does not republish an unchanged policy while no plans are known', async () => {
      const service = await createService()
      const policyRead = deferred<Response>()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog())
      mockCloudRoute(AUTO_POLICY_PATH, policyRead.promise)
      await service['syncEntitledModels']()
      mocks.broadcast.mockClear()

      policyRead.resolve(jsonResponse(disabledAutoPolicy))
      await publishedPolicy(service)

      expect(service.getAccountReceipt().autoPolicyFollowsPlans).toBe(true)
      expect(mocks.broadcast).not.toHaveBeenCalledWith('cherry_cloud.account_changed', expect.anything())
    })

    it('does not rebroadcast cherry_cloud.account_changed when a subsequent model sync is unchanged', async () => {
      const service = await createSignedInService()
      mockModelSync()
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(disabledAutoPolicy))
      await service['syncEntitledModels']()
      await publishedPolicy(service)
      const revisionAfterFirst = service.getAccountReceipt().status.revision
      mocks.broadcast.mockClear()

      mockModelSync()
      await service['syncEntitledModels']()

      expect(service.getAccountReceipt().status.revision).toBe(revisionAfterFirst)
      expect(mocks.broadcast).not.toHaveBeenCalledWith('cherry_cloud.account_changed', expect.anything())
    })

    it('publishes a withdrawal read during a refresh whose catalog read fails', async () => {
      const service = await createSignedInService()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy()))
      await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'initial' })
      await publishedPolicy(service)
      const refreshWithoutCatalog = async (policyReply: Response) => {
        mockCloudRoute('/api/v1/account', jsonResponse(accountSnapshot))
        mockCloudRoute('/v1/models?limit=1000&catalog=full', cloudErrorResponse(503, 'CLOUD_SERVICE_UNAVAILABLE'))
        mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
        mockCloudRoute(AUTO_POLICY_PATH, policyReply)
        await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
        await publishedPolicy(service)
      }
      await refreshWithoutCatalog(jsonResponse(enabledPolicy()))
      expect(service.getAccountReceipt().models).toMatchObject({ freshness: 'stale', value: { autoPolicy: {} } })

      await refreshWithoutCatalog(cloudErrorResponse(404, 'NOT_FOUND'))

      expect(service.getAccountReceipt().models).toMatchObject({ freshness: 'stale', value: { autoPolicy: null } })
    })

    it('never lets an older policy read replace a newer answer', async () => {
      const service = await createSignedInService()
      const olderRead = deferred<Response>()
      mockModelSync()
      mockCloudRoute(AUTO_POLICY_PATH, olderRead.promise)
      service['dropModelSnapshots']()
      await service['syncEntitledModels']()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse({ schema_version: 1, enabled: false, router_mode: 'policy' }))
      await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })

      olderRead.resolve(jsonResponse(enabledPolicy()))
      await vi.waitFor(() => expect(policyCalls()).toHaveLength(2))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(await publishedPolicy(service)).toBeNull()
      expect((await service.syncEntitledModelsIfStale()).autoPolicy).toBeNull()
    })

    it.each([
      ['a replayed request ID', cloudErrorResponse(409, 'REQUEST_REPLAYED')],
      ['an expired access token', cloudErrorResponse(401, 'AUTH_REQUIRED')]
    ])('retries the policy after %s', async (_label, refusal) => {
      const service = await createSignedInService()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
      mockCloudRoute(AUTO_POLICY_PATH, refusal, jsonResponse(enabledPolicy()))

      await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'initial' })
      await publishedPolicy(service)

      const [first, second] = policyCalls().map(([, init]) => new Headers(init.headers))
      expect(second.get('Cherry-Request-ID')).not.toBe(first.get('Cherry-Request-ID'))
      expect(service.getAccountReceipt().models).toMatchObject({
        value: { autoPolicy: { version: `plan/${planId}/4` } }
      })
    })

    it('keeps the last policy after a failed read and waits out Retry-After', async () => {
      await withFakeClock(async () => {
        const service = await createService()
        mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog(), emptyCatalog(), emptyCatalog())
        mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy({ refresh_interval_seconds: 60 })))
        await service['syncEntitledModels']()
        await publishedPolicy(service)
        const unavailable = cloudErrorResponse(503, 'CLOUD_SERVICE_UNAVAILABLE')
        unavailable.headers.set('Retry-After', '1200')
        mockCloudRoute(AUTO_POLICY_PATH, unavailable)

        await vi.advanceTimersByTimeAsync(60_001)
        await service.syncEntitledModelsIfStale()
        expect((await publishedPolicy(service))?.version).toBe(`plan/${planId}/4`)

        // Twenty minutes requested: a read at eleven minutes still waits.
        await vi.advanceTimersByTimeAsync(600_000)
        await service.syncEntitledModelsIfStale()
        expect((await publishedPolicy(service))?.version).toBe(`plan/${planId}/4`)
        expect(policyCalls()).toHaveLength(2)

        mockCloudRoute(AUTO_POLICY_PATH, jsonResponse({ schema_version: 1, enabled: false, router_mode: 'policy' }))
        await vi.advanceTimersByTimeAsync(600_000)
        await service.syncEntitledModelsIfStale()
        expect(await publishedPolicy(service)).toBeNull()
        expect(policyCalls()).toHaveLength(3)
      })
    })

    it('keeps the last policy when the read after a wake-up fails', async () => {
      const service = await createService()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog(), emptyCatalog())
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(guestPolicy()))
      await service['syncEntitledModels']()
      await publishedPolicy(service)
      mockCloudRoute(AUTO_POLICY_PATH, cloudErrorResponse(503, 'CLOUD_SERVICE_UNAVAILABLE'))

      service['dropModelSnapshots']()
      await service.syncEntitledModelsIfStale()

      expect((await publishedPolicy(service))?.version).toBe('global//2')
      expect(policyCalls()).toHaveLength(2)
    })

    it('lets a model sync queued behind a full refresh finish while the policy read is slow', async () => {
      const service = await createSignedInService()
      const slowPolicy = deferred<Response>()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute(AUTO_POLICY_PATH, slowPolicy.promise)
      mockModelSync()

      const refresh = service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
      const queuedSync = service['syncEntitledModels']()

      await expect(refresh).resolves.toMatchObject({ outcome: 'refreshed' })
      await expect(queuedSync).resolves.toMatchObject({ autoPolicy: null })
      slowPolicy.resolve(jsonResponse(enabledPolicy()))
      expect((await publishedPolicy(service))?.version).toBe(`plan/${planId}/4`)
      expect(policyCalls()).toHaveLength(1)
    })

    it('reads the policy again after a wake-up instead of joining the read that sleep retired', async () => {
      const service = await createService()
      const retiredRead = deferred<Response>()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog(), emptyCatalog())
      mockCloudRoute(AUTO_POLICY_PATH, retiredRead.promise, jsonResponse(guestPolicy()))
      await service['syncEntitledModels']()

      service['dropModelSnapshots']()
      await service.syncEntitledModelsIfStale()

      await vi.waitFor(() => expect(policyCalls()).toHaveLength(2))
      expect((await publishedPolicy(service))?.version).toBe('global//2')
      retiredRead.resolve(jsonResponse(enabledPolicy()))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect((await publishedPolicy(service))?.version).toBe('global//2')
    })

    it('keeps the Retry-After of a newer read when an older read answers after it', async () => {
      const service = await createSignedInService()
      const olderRead = deferred<Response>()
      const refresh = (policyReply?: Response) => {
        mockModelSync()
        mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
        if (policyReply) mockCloudRoute(AUTO_POLICY_PATH, policyReply)
        return service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
      }
      mockModelSync()
      mockCloudRoute(AUTO_POLICY_PATH, olderRead.promise)
      service['dropModelSnapshots']()
      await service['syncEntitledModels']()
      const unavailable = cloudErrorResponse(503, 'CLOUD_SERVICE_UNAVAILABLE')
      unavailable.headers.set('Retry-After', '1200')
      await refresh(unavailable)
      await vi.waitFor(() => expect(policyCalls()).toHaveLength(2))
      await service['autoPolicyRead']?.promise

      olderRead.resolve(jsonResponse(enabledPolicy()))
      await vi.waitFor(() =>
        expect(service.getAccountReceipt().models).toMatchObject({
          value: { autoPolicy: { version: `plan/${planId}/4` } }
        })
      )
      await refresh()

      expect(policyCalls()).toHaveLength(2)
    })

    it('reads a due policy even when the model read fails', async () => {
      await withFakeClock(async () => {
        const service = await createSignedInService()
        mockModelSync()
        mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy({ refresh_interval_seconds: 60 })))
        service['dropModelSnapshots']()
        await service['syncEntitledModels']()
        expect(await publishedPolicy(service)).not.toBeNull()
        mockCloudRoute('/api/v1/account', jsonResponse(accountSnapshot))
        mockCloudRoute('/v1/models?limit=1000&catalog=full', cloudErrorResponse(503, 'CLOUD_SERVICE_UNAVAILABLE'))
        mockCloudRoute(AUTO_POLICY_PATH, jsonResponse({ schema_version: 1, enabled: false, router_mode: 'policy' }))

        await vi.advanceTimersByTimeAsync(60_001)
        await expect(service['syncEntitledModels']()).rejects.toThrow()

        expect(await publishedPolicy(service)).toBeNull()
        expect(policyCalls()).toHaveLength(2)
      })
    })

    const AUTO_ID = 'cherryai-subscription::auto'
    const AUTO_NAME = 'chat.cherry_cloud.auto_model_name'
    const autoCreates = () =>
      mocks.modelCreate.mock.calls.filter(([items]) =>
        (items as Array<{ dto: { modelId: string } }>).some((item) => item.dto.modelId === 'auto')
      )

    it('stores and lists Auto where the policy offers it, but never as a model Cloud serves', async () => {
      const service = await createService()
      mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(guestModelCatalog()))
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(guestPolicy()))

      await service['syncEntitledModels']()
      await publishedPolicy(service)

      expect(mocks.modelCreate).toHaveBeenCalledWith([
        {
          dto: {
            providerId: 'cherryai-subscription',
            modelId: 'auto',
            // The mocked t() returns the key; users see the localized name, not the server's "auto".
            name: AUTO_NAME,
            description: '按当前任务自动选择模型',
            group: 'Cherry Cloud',
            capabilities: ['function-call', 'reasoning'],
            // Candidates use both endpoints; Anthropic comes first for agent runtimes.
            endpointTypes: ['anthropic-messages', 'openai-chat-completions'],
            contextWindow: 128_000,
            maxOutputTokens: 8_192,
            supportsStreaming: true
          }
        }
      ])
      const models = await service.syncEntitledModelsIfStale()
      expect(models.availableModelIds.general).toContain(AUTO_ID)
      // `available_features` lists only chat, so Work does not offer it.
      expect(models.availableModelIds.agent).not.toContain(AUTO_ID)
      expect(models.catalogModelIds).toContain(AUTO_ID)
      expect(models.entitledModelIds).not.toContain(AUTO_ID)
      expect(service.getAccountReceipt().models).toMatchObject({
        value: { availableModelIds: { general: expect.arrayContaining([AUTO_ID]) } }
      })
    })

    it('stops listing Auto after a withdrawal and keeps its row for existing messages', async () => {
      await withFakeClock(async () => {
        const service = await createService()
        mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog(), emptyCatalog())
        mockCloudRoute(
          AUTO_POLICY_PATH,
          jsonResponse(enabledPolicy({ refresh_interval_seconds: 60 })),
          jsonResponse({ schema_version: 1, enabled: false, router_mode: 'policy' })
        )
        await service['syncEntitledModels']()
        await publishedPolicy(service)
        expect((await service.syncEntitledModelsIfStale()).availableModelIds.general).toContain(AUTO_ID)

        await vi.advanceTimersByTimeAsync(60_001)
        await service.syncEntitledModelsIfStale()
        await publishedPolicy(service)

        const models = await service.syncEntitledModelsIfStale()
        expect(models.availableModelIds.general).not.toContain(AUTO_ID)
        expect(models.catalogModelIds).not.toContain(AUTO_ID)
        expect(autoCreates()).toHaveLength(1)
        expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
      })
    })

    const storedAuto = (name: string) => ({
      id: AUTO_ID,
      providerId: 'cherryai-subscription',
      name,
      description: '按当前任务自动选择模型',
      group: 'Cherry Cloud',
      capabilities: ['reasoning', 'function-call'],
      endpointTypes: ['anthropic-messages', 'openai-chat-completions'],
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      supportsStreaming: true,
      isEnabled: true
    })
    async function readGuestPolicyOver(stored: ReturnType<typeof storedAuto>) {
      const service = await createService()
      mocks.modelList.mockReturnValue([stored])
      mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog())
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(guestPolicy()))
      await service['syncEntitledModels']()
      await publishedPolicy(service)
    }

    it('renames a stored Auto row that still carries the server name', async () => {
      await readGuestPolicyOver(storedAuto('auto'))

      expect(autoCreates()).toHaveLength(0)
      expect(mocks.modelBulkUpdate).toHaveBeenCalledTimes(1)
      expect(mocks.modelBulkUpdate).toHaveBeenCalledWith([
        expect.objectContaining({
          modelId: 'auto',
          patch: expect.objectContaining({ name: AUTO_NAME, isEnabled: true })
        })
      ])
    })

    it('renames the stored Auto row when the app language changes', async () => {
      await readGuestPolicyOver(storedAuto(AUTO_NAME))
      // The row still carries the previous language's name; the cached policy is enough to rename it.
      mocks.modelList.mockReturnValue([storedAuto('Default')])

      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')

      expect(mocks.modelBulkUpdate).toHaveBeenCalledWith([
        expect.objectContaining({ modelId: 'auto', patch: expect.objectContaining({ name: AUTO_NAME }) })
      ])
    })

    it('leaves an up-to-date Auto row alone', async () => {
      await readGuestPolicyOver(storedAuto(AUTO_NAME))

      expect(autoCreates()).toHaveLength(0)
      expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
    })

    it('offers no Auto while its row cannot be stored', async () => {
      const service = await createService()
      mocks.modelCreate.mockImplementation((items: Array<{ dto: { modelId: string } }>) => {
        if (items.some((item) => item.dto.modelId === 'auto')) throw new Error('database is read-only')
        return []
      })
      mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog())
      mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(guestPolicy()))

      await service['syncEntitledModels']()

      expect(await publishedPolicy(service)).toBeNull()
      const models = await service.syncEntitledModelsIfStale()
      expect(models.availableModelIds.general).not.toContain(AUTO_ID)
      expect(models.catalogModelIds).not.toContain(AUTO_ID)
    })

    async function readPolicyWithoutDescriptionOver(stored: ReturnType<typeof storedAuto>) {
      const service = await createService()
      const policy = guestPolicy()
      mocks.modelList.mockReturnValue([stored])
      mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog())
      mockCloudRoute(
        AUTO_POLICY_PATH,
        jsonResponse({ ...policy, auto_model: { ...policy.auto_model, description: null } })
      )
      await service['syncEntitledModels']()
      await publishedPolicy(service)
    }

    it('clears a description the policy dropped and refreshes readers of the selected model', async () => {
      await readPolicyWithoutDescriptionOver(storedAuto(AUTO_NAME))

      expect(mocks.modelBulkUpdate).toHaveBeenCalledWith([
        expect.objectContaining({ modelId: 'auto', patch: expect.objectContaining({ description: '' }) })
      ])
      expect(mocks.notifyDataChange).toHaveBeenCalledWith(
        expect.arrayContaining([{ endpoint: '/models/:uniqueModelId*' }])
      )
    })

    it('leaves a cleared description alone', async () => {
      await readPolicyWithoutDescriptionOver({ ...storedAuto(AUTO_NAME), description: '' })

      expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
    })

    it.each([
      ['switched off', jsonResponse({ schema_version: 1, enabled: false, router_mode: 'policy' })],
      ['a newer schema', jsonResponse(enabledPolicy({ schema_version: 2 }))],
      ['a newer schema with another envelope', jsonResponse({ schema_version: 2 })],
      ['an unsupported router', jsonResponse(enabledPolicy({ router_mode: 'hybrid_classifier' }))],
      ['not served', cloudErrorResponse(404, 'NOT_FOUND')]
    ])('withdraws Auto when the policy becomes %s', async (_label, reply) => {
      await withFakeClock(async () => {
        const service = await createService()
        mockCloudRoute('/v1/models?limit=1000&catalog=full', emptyCatalog(), emptyCatalog())
        mockCloudRoute(AUTO_POLICY_PATH, jsonResponse(enabledPolicy({ refresh_interval_seconds: 60 })), reply)
        await service['syncEntitledModels']()
        expect(await publishedPolicy(service)).not.toBeNull()

        await vi.advanceTimersByTimeAsync(60_001)
        await service.syncEntitledModelsIfStale()

        // Unlike a failed read, an answer that turns Auto off must not leave the previous policy in place.
        expect(await publishedPolicy(service)).toBeNull()
        // Routing forgets every remembered choice from before the withdrawal.
        expect(service.getAutoPolicyEpoch()).toBe(1)
      })
    })
  })

  describe('AMD status', () => {
    it('has no status to report while signed out', async () => {
      const service = await createService()

      await expect(service.getAmdStatus()).resolves.toBeNull()
      expect(mocks.netFetch).not.toHaveBeenCalled()
    })

    it('reads the signed-in account status with the device signature', async () => {
      const service = await createSignedInService()
      const status = { status: 'existing_account', action: 'login', activated: false, registration_enabled: false }
      mockCloudRoute('/api/v1/amd/desktop/status', jsonResponse(status))

      await expect(service.getAmdStatus()).resolves.toMatchObject(status)
      const [[, init]] = requestCalls('/api/v1/amd/desktop/status')
      expect(new Headers(init.headers).get('Cherry-Signature-Version')).toBe('2')
    })
  })

  it('reuses the device key after logout and a service restart', async () => {
    const service = await createSignedInService()
    const firstDevicePublicKey = mocks.savedDevice?.publicKey
    expect(firstDevicePublicKey).toMatch(/^[A-Za-z0-9_-]{43}$/)

    mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
    await service.revokeCurrentSession()
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledOnce())
    expect(mocks.savedSession).toBeNull()

    await service._doStop()
    CherryCloudService.resetInstances()
    const restarted = await createService()
    mockAuthorizationFlow()
    await startAuthorization(restarted)
    await loopbackCallback()(portalCallback())

    expect(enteredDevice().publicKey).toBe(firstDevicePublicKey)
  })

  it('uses the current computer when restoring copied credentials and requires login after rejection', async () => {
    const original = await createSignedInService()
    mockCloudRoute('/v1/models', jsonResponse({ data: [] }))
    await original.authenticatedFetch('/v1/models')
    const originalCode = new Headers(requestCalls('/v1/models')[0][1].headers).get('Cherry-Machine-Code')
    expect(originalCode).toMatch(/^[A-Za-z0-9_-]{43}$/)
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const originalDevice = structuredClone(mocks.savedDevice)
    mocks.netFetch.mockClear()
    vi.mocked(uuid).mockResolvedValueOnce({ os: '12345678123456789abc1234567890ab', hardware: '', macs: [] })
    let restoredCode: string | null = null
    mockCloudRoute('/api/v1/product-sessions/refresh', (init) => {
      restoredCode = new Headers(init.headers).get('Cherry-Machine-Code')
      return restoredCode === originalCode
        ? jsonResponse(refreshedTokenSet())
        : cloudErrorResponse(401, 'REAUTH_REQUIRED')
    })
    CherryCloudService.resetInstances()
    const copied = await createService()
    await vi.waitFor(async () => {
      expect(await copied.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    })
    expect(restoredCode).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(restoredCode).not.toBe(originalCode)
    expect(mocks.savedSession).toBeNull()
    expect(mocks.savedDevice).toEqual(originalDevice)
  })

  it('sends the same machine code after local credentials are deleted and a new device key is generated', async () => {
    const service = await createService()
    mockAuthorizationFlow()
    await startAuthorization(service)
    await loopbackCallback()(portalCallback())
    const first = enteredDevice()
    await service._doStop()
    CherryCloudService.resetInstances()
    mocks.savedDevice = null
    mocks.savedSession = null
    mocks.netFetch.mockClear()
    const restarted = await createService()
    mockAuthorizationFlow()
    await startAuthorization(restarted)
    await loopbackCallback()(portalCallback())
    const second = enteredDevice()
    expect(second.publicKey).not.toBe(first.publicKey)
    expect(second.machineCode).toBe(first.machineCode)
    expect(second.machineCode).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('does not start cloud authorization when the system machine ID is missing', async () => {
    vi.mocked(uuid).mockResolvedValueOnce({ os: '', hardware: '', macs: [] })
    const service = await createService()
    await expect(service.startLogin()).rejects.toThrow('valid system machine ID is required')
    expect(mocks.netFetch).not.toHaveBeenCalled()
    expect(mocks.savedDevice).toBeNull()
  })

  it('keeps the Session when automatic Gateway startup fails', async () => {
    mocks.gatewayStart.mockRejectedValueOnce(new Error('port is already in use'))

    const service = await createSignedInService()

    expect(mocks.gatewayStart).toHaveBeenCalledOnce()
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it('reports that a Product Session is required for authenticated requests', async () => {
    const service = await createService()

    const response = await service.authenticatedFetch('/v1/messages', { method: 'POST' })

    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({
      type: 'error',
      error: {
        type: 'authentication_error',
        message: 'Cherry Cloud account is not signed in'
      }
    })
  })

  it('does not install a Session when login persistence fails', async () => {
    mockAuthorizationFlow()
    mocks.sessionReplace
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error('database is read-only')
      })
    const service = await createService()
    await startAuthorization(service)

    await expect(loopbackCallback()(portalCallback())).rejects.toThrow('database is read-only')

    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.savedSession).toBeNull()
    expect(mocks.showMainWindow).not.toHaveBeenCalled()
  })

  it.each([
    ['global packaged', 'global', true, '', 'https://cloud.cherryai.com'],
    ['global development', 'global', false, '', 'https://cloud.cherryai.com'],
    ['CN packaged', 'cn', true, '', 'https://cloud.cherryai.com.cn'],
    ['CN development', 'cn', false, '   ', 'https://cloud.cherryai.com.cn'],
    ['configured packaged', 'global', true, 'http://127.0.0.1:8084/', 'http://127.0.0.1:8084'],
    ['configured development', 'cn', false, 'http://127.0.0.1:8084/', 'http://127.0.0.1:8084']
  ] as const)(
    'keeps the %s Cloud origin the sign-in entered',
    async (_label, edition, isPackaged, configuredOrigin, expectedOrigin) => {
      mocks.appEdition = edition
      mocks.appIsPackaged = isPackaged
      vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', configuredOrigin)
      mockAuthorizationFlow(exchangeResponse(), expectedOrigin)
      const service = await createService()

      await startAuthorization(service)
      expect(mocks.portal.create).toHaveBeenCalledWith(49152)
      expect(mocks.loopbackOpen).toHaveBeenCalledWith(expect.any(Function), expectedOrigin)
      await loopbackCallback()(portalCallback())

      expect(mocks.savedSession).toMatchObject({ apiOrigin: expectedOrigin })
      expect(mocks.loopbackReceiver.setCompletionOrigin).toHaveBeenCalledWith(expectedOrigin)
    }
  )

  it.each([
    ['an origin outside the known regions', '', 'https://cloud.example.com'],
    ['an official origin while a backend is configured', 'http://127.0.0.1:8084/', 'https://cloud.cherryai.com']
  ] as const)(
    'refuses a sign-in to %s before sending it the identity tokens',
    async (_label, configuredOrigin, enteredOrigin) => {
      vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', configuredOrigin)
      mockAuthorizationFlow(exchangeResponse(), enteredOrigin)
      const service = await createService()

      await startAuthorization(service)
      await expect(loopbackCallback()(portalCallback())).rejects.toThrow('not trusted')

      expect(mocks.portal.enterCloud).not.toHaveBeenCalled()
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null })
      expect(mocks.savedSession).toBeNull()
    }
  )

  it('switches to the CN edition when the sign-in finished in China', async () => {
    mocks.appEdition = 'global'
    mockAuthorizationFlow(exchangeResponse(), CLOUD_API_ORIGINS.cn)
    const service = await createService()

    await startAuthorization(service)
    expect(mocks.loopbackOpen).toHaveBeenCalledWith(expect.any(Function), CLOUD_API_ORIGINS.global)
    await loopbackCallback()(portalCallback())

    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId })
    expect(mocks.savedSession).toMatchObject({ apiOrigin: CLOUD_API_ORIGINS.cn })
    expect(mocks.setEdition).toHaveBeenCalledWith('cn')
    expect(mocks.loopbackReceiver.setCompletionOrigin).toHaveBeenCalledWith(CLOUD_API_ORIGINS.cn)
  })

  it.each([
    ['CN production', 'cn', '', 'https://cloud.cherryai.com.cn'],
    ['global production', 'global', '', 'https://cloud.cherryai.com'],
    ['configured backend', 'cn', 'https://cloud-dev.cherry-ai.com/', 'https://cloud-dev.cherry-ai.com']
  ] as const)(
    'opens the account center on the %s origin',
    async (_label, edition, configuredOrigin, expectedOrigin) => {
      mocks.appEdition = edition
      vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', configuredOrigin)
      const service = await createService()

      expect(service.getAccountOrigin()).toBe(expectedOrigin)
    }
  )

  it('returns to signed out when browser authorization expires and allows a fresh attempt', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      mocks.appIsPackaged = true
      const service = await createService()
      const login = service.startLogin()
      await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))

      await vi.advanceTimersByTimeAsync(10 * 60_000)

      await expect(login).resolves.toMatchObject({ outcome: 'expired', status: { phase: 'signed-out' } })
      expect(mocks.broadcast).toHaveBeenCalledWith(
        'cherry_cloud.status_changed',
        expect.objectContaining({
          phase: 'signed-out',
          accountId: null,
          displayName: null
        })
      )

      const retry = service.startLogin()
      await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
      await service.cancelLogin()
      await expect(retry).resolves.toMatchObject({ outcome: 'cancelled', status: { phase: 'signed-out' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not install a Session when authorization expires during exchange', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      mocks.appIsPackaged = true
      const pendingEntry = deferred<unknown>()
      mocks.portal.entries.push(pendingEntry.promise)
      const service = await createService()
      await startAuthorization(service)

      const callback = loopbackCallback()(portalCallback())
      await vi.waitFor(() => expect(mocks.portal.enterCloud).toHaveBeenCalledOnce())
      vi.setSystemTime(new Date('2030-01-02T03:10:01Z'))
      pendingEntry.resolve(portalEntry())

      await expect(callback).rejects.toThrow('no longer active')
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
      expect(mocks.savedSession).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a pending authorization when the service restarts', async () => {
    const service = await createService()
    await startAuthorization(service)

    await service._doStop()
    await service._doInit()

    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.loopbackReceiver.dispose).toHaveBeenCalledOnce()
  })

  it('does not finish a login request after the service stops', async () => {
    mocks.appIsPackaged = true
    const pendingSignIn = deferred<unknown>()
    mocks.portal.beginSignIn.mockReturnValueOnce(pendingSignIn.promise)
    const service = await createService()

    const login = service.startLogin()
    await vi.waitFor(() => expect(mocks.portal.beginSignIn).toHaveBeenCalledOnce())
    await service._doStop()
    pendingSignIn.resolve({ url: portalStartUrl, redirectUris: [] })

    await expect(login).resolves.toMatchObject({ outcome: 'stopped' })
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.openExternal).not.toHaveBeenCalled()
  })

  it('does not let an older loopback open replace the restarted login receiver', async () => {
    const oldOpen = deferred<typeof mocks.loopbackReceiver>()
    const newOpen = deferred<typeof mocks.loopbackReceiver>()
    const oldReceiver = { dispose: vi.fn(), port: 49152, setCompletionOrigin: vi.fn(), setExpiresAt: vi.fn() }
    const newReceiver = { dispose: vi.fn(), port: 49153, setCompletionOrigin: vi.fn(), setExpiresAt: vi.fn() }
    mocks.loopbackOpen.mockReset()
    mocks.loopbackOpen.mockReturnValueOnce(oldOpen.promise).mockReturnValueOnce(newOpen.promise)
    const service = await createService()

    const oldLogin = service.startLogin()
    await vi.waitFor(() => expect(mocks.loopbackOpen).toHaveBeenCalledOnce())
    await service._doStop()
    await service._doInit()
    const newLogin = service.startLogin()
    await vi.waitFor(() => expect(mocks.loopbackOpen).toHaveBeenCalledTimes(2))
    newOpen.resolve(newReceiver)
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
    await service.cancelLogin()
    await expect(newLogin).resolves.toMatchObject({ outcome: 'cancelled' })
    oldOpen.resolve(oldReceiver)

    await expect(oldLogin).resolves.toMatchObject({ outcome: 'stopped' })
    await service._doStop()
    expect(oldReceiver.dispose).toHaveBeenCalledOnce()
    expect(newReceiver.dispose).toHaveBeenCalledOnce()
  })

  it('reports an upgrade requirement without leaving login pending', async () => {
    mocks.portal.entries.push(new AccountsPortalError('CLIENT_UPGRADE_REQUIRED', 'upgrade', { status: 426 }))
    const service = await createService()
    const login = service.startLogin()
    const failure = expect(login).rejects.toHaveProperty('name', 'CherryCloudUpgradeRequiredError')
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))

    await expect(loopbackCallback()(portalCallback())).rejects.toHaveProperty('name', 'CherryCloudUpgradeRequiredError')
    await failure
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.savedSession).toBeNull()

    await expect(startAuthorization(service)).resolves.toMatchObject({
      phase: 'authorizing',
      accountId: null,
      displayName: null
    })
  })

  it.each([
    ['cannot be reached', new AccountsPortalError('network_error', 'config-service did not answer')],
    ['refuses the request', new AccountsPortalError('config_unavailable', 'refused', { status: 400 })],
    ['has no region for this app', new AccountsPortalError('region_unavailable', 'refused', { status: 404 })]
  ])('reports an unavailable login service when config-service %s', async (_label, error) => {
    mocks.portal.beginSignIn.mockRejectedValueOnce(error)
    const service = await createService()

    await expect(service.startLogin()).rejects.toBeInstanceOf(CherryCloudLoginUnavailableError)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.openExternal).not.toHaveBeenCalled()
    expect(mocks.loopbackReceiver.dispose).toHaveBeenCalled()
  })

  it('reports an unavailable login service when Cherry Cloud cannot enter the sign-in', async () => {
    mocks.portal.entries.push(new AccountsPortalError('network_error', 'Cherry Cloud did not answer'))
    const service = await createService()
    const login = service.startLogin()
    const failure = expect(login).rejects.toBeInstanceOf(CherryCloudLoginUnavailableError)
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))

    await expect(loopbackCallback()(portalCallback())).rejects.toBeInstanceOf(CherryCloudLoginUnavailableError)
    await failure
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
  })

  it.each([
    ['cannot be reached', new AccountsPortalError('network_error', 'accounts-portal did not answer')],
    ['returns a server error', new AccountsPortalError('http_503', 'http_503', { status: 503 })]
  ])('reports an unavailable login service when accounts-portal token exchange %s', async (_label, error) => {
    mocks.portal.completeSignIn.mockRejectedValueOnce(error)
    const service = await createService()
    const login = service.startLogin()
    const failure = expect(login).rejects.toBeInstanceOf(CherryCloudLoginUnavailableError)
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))

    await expect(loopbackCallback()(portalCallback())).rejects.toBeInstanceOf(CherryCloudLoginUnavailableError)
    await failure
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.portal.enterCloud).not.toHaveBeenCalled()
    expect(mocks.savedSession).toBeNull()
  })

  it('clears a matching pending authorization when the user denies access', async () => {
    const service = await createService()
    await startAuthorization(service)

    await loopbackCallback()(portalCallback(`state=${portalState}&error=access_denied`))

    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.portal.enterCloud).not.toHaveBeenCalled()
    expect(mocks.savedSession).toBeNull()
    expect(mocks.broadcast).toHaveBeenCalledWith(
      'cherry_cloud.status_changed',
      expect.objectContaining({
        phase: 'signed-out',
        accountId: null,
        displayName: null
      })
    )
  })

  it('settles login successfully when exchange completes before browser opening', async () => {
    mockAuthorizationFlow()
    mockModelSync()
    const opened = deferred<void>()
    mocks.openExternal.mockReturnValueOnce(opened.promise)
    const service = await createService()
    const login = service.startLogin()
    await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledOnce())
    await loopbackCallback()(portalCallback())
    await expect(login).resolves.toMatchObject({ outcome: 'signed-in', status: { phase: 'signed-in' } })
    opened.resolve()
    expect((await service.getStatus()).phase).toBe('signed-in')
  })

  it('keeps the sign-in waiting when the browser cannot be opened, and a later callback still signs in', async () => {
    mockAuthorizationFlow()
    mockModelSync()
    mocks.openExternal.mockRejectedValueOnce(new Error('no default browser'))
    const service = await createService()

    const login = service.startLogin()
    await vi.waitFor(async () =>
      expect(await service.getStatus()).toMatchObject({ phase: 'authorizing', browserOpenFailed: true })
    )
    expect(mocks.broadcast).toHaveBeenCalledWith(
      'cherry_cloud.status_changed',
      expect.objectContaining({ phase: 'authorizing', browserOpenFailed: true })
    )

    await loopbackCallback()(portalCallback())

    await expect(login).resolves.toMatchObject({ outcome: 'signed-in', status: { phase: 'signed-in' } })
    expect(await service.getStatus()).not.toHaveProperty('browserOpenFailed')
  })

  it('copies the sign-in link only while a sign-in is waiting for the browser', async () => {
    const service = await createService()
    await expect(service.copyLoginLink()).resolves.toEqual({ outcome: 'inactive' })

    await startAuthorization(service)
    await expect(service.copyLoginLink()).resolves.toEqual({ outcome: 'copied' })
    expect(mocks.clipboardWriteText.mock.calls).toEqual([[portalStartUrl]])

    await service.cancelLogin()
    await expect(service.copyLoginLink()).resolves.toEqual({ outcome: 'inactive' })
    expect(mocks.clipboardWriteText).toHaveBeenCalledOnce()
  })

  it('reopens the browser for a waiting sign-in until it opens or the sign-in ends', async () => {
    mocks.openExternal.mockRejectedValueOnce(new Error('no default browser'))
    const service = await createService()
    const login = service.startLogin()
    await vi.waitFor(async () => expect(await service.getStatus()).toMatchObject({ browserOpenFailed: true }))

    mocks.openExternal.mockRejectedValueOnce(new Error('no default browser'))
    await expect(service.reopenLoginBrowser()).resolves.toEqual({ outcome: 'failed' })
    expect(await service.getStatus()).toMatchObject({ phase: 'authorizing', browserOpenFailed: true })

    await expect(service.reopenLoginBrowser()).resolves.toEqual({ outcome: 'opened' })
    expect(await service.getStatus()).toMatchObject({ phase: 'authorizing' })
    expect(await service.getStatus()).not.toHaveProperty('browserOpenFailed')
    expect(mocks.openExternal.mock.calls).toEqual([[portalStartUrl], [portalStartUrl], [portalStartUrl]])

    await service.cancelLogin()
    await expect(login).resolves.toMatchObject({ outcome: 'cancelled', status: { phase: 'signed-out' } })
    await expect(service.reopenLoginBrowser()).resolves.toEqual({ outcome: 'inactive' })
    expect(mocks.openExternal).toHaveBeenCalledTimes(3)
  })

  it('still expires a sign-in whose browser could not be opened', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      mocks.openExternal.mockRejectedValueOnce(new Error('no default browser'))
      const service = await createService()
      const login = service.startLogin()
      await vi.waitFor(async () => expect(await service.getStatus()).toMatchObject({ browserOpenFailed: true }))

      await vi.advanceTimersByTimeAsync(10 * 60_000)

      await expect(login).resolves.toMatchObject({ outcome: 'expired', status: { phase: 'signed-out' } })
      await expect(service.copyLoginLink()).resolves.toEqual({ outcome: 'inactive' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces concurrent login starts into one authorization and browser launch', async () => {
    const service = await createService()

    const first = service.startLogin()
    const second = service.startLogin()
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
    await service.cancelLogin()
    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { outcome: 'cancelled' },
      { outcome: 'cancelled' }
    ])

    expect(mocks.portal.beginSignIn).toHaveBeenCalledTimes(1)
    expect(mocks.openExternal).toHaveBeenCalledTimes(1)
  })

  it('cancels a sign-in that is still being prepared and allows a fresh login', async () => {
    const pendingSignIn = deferred<unknown>()
    mocks.portal.beginSignIn.mockReturnValueOnce(pendingSignIn.promise)
    const service = await createService()

    const login = service.startLogin()
    await vi.waitFor(() => expect(mocks.portal.beginSignIn).toHaveBeenCalledOnce())
    const cancellation = service.cancelLogin()

    await expect(login).resolves.toMatchObject({ outcome: 'cancelled', status: { phase: 'signed-out' } })
    await expect(cancellation).resolves.toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.loopbackReceiver.dispose).toHaveBeenCalled()
    pendingSignIn.resolve({ url: portalStartUrl, redirectUris: [] })

    await expect(startAuthorization(service)).resolves.toMatchObject({
      phase: 'authorizing',
      accountId: null,
      displayName: null
    })
    expect(mocks.portal.beginSignIn).toHaveBeenCalledTimes(2)
    expect(mocks.openExternal).toHaveBeenCalledOnce()
  })

  it('does not install a Session when a cancelled exchange responds late', async () => {
    mocks.appIsPackaged = true
    const pendingEntry = deferred<unknown>()
    mocks.portal.entries.push(pendingEntry.promise)
    const service = await createService()
    await startAuthorization(service)

    const callback = loopbackCallback()(portalCallback())
    await vi.waitFor(() => expect(mocks.portal.enterCloud).toHaveBeenCalledOnce())
    const cancellation = service.cancelLogin()
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })

    pendingEntry.resolve(portalEntry())
    await expect(callback).resolves.toBeNull()
    await expect(cancellation).resolves.toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.savedSession).toBeNull()
  })

  it('gives the browser ten minutes to sign in', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      let startedAt = 0
      mocks.portal.beginSignIn.mockImplementationOnce(async () => {
        startedAt = Date.now()
        return { url: portalStartUrl, redirectUris: [] }
      })
      const service = await createService()
      await startAuthorization(service)

      expect(mocks.loopbackReceiver.setExpiresAt).toHaveBeenCalledWith(new Date(startedAt + 10 * 60_000).toISOString())
      await vi.advanceTimersByTimeAsync(9 * 60_000)
      expect((await service.getStatus()).phase).toBe('authorizing')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let an invalid callback block the matching callback exchange', async () => {
    mockAuthorizationFlow()
    const service = await createService()
    await startAuthorization(service)

    const callback = loopbackCallback()
    const invalidCallback = callback(portalCallback(`code=${token('D')}&state=wrong-state`))
    const validCallback = callback(portalCallback())

    await expect(invalidCallback).rejects.toThrow('does not match')
    await expect(validCallback).resolves.toBe(accountId)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it.each([
    ['without a state', `code=${token('D')}`],
    ['for another sign-in', `code=${token('D')}&state=another-state`],
    ['declining another sign-in', 'state=another-state&error=access_denied']
  ])('keeps the sign-in pending after a callback %s', async (_label, params) => {
    const service = await createService()
    await startAuthorization(service)

    await expect(loopbackCallback()(portalCallback(params))).rejects.toThrow('does not match')

    expect((await service.getStatus()).phase).toBe('authorizing')
    expect(mocks.portal.enterCloud).not.toHaveBeenCalled()
  })

  it('does not let a matching error callback clear an exchange in progress', async () => {
    const pendingEntry = deferred<unknown>()
    mocks.portal.entries.push(pendingEntry.promise)
    const service = await createService()
    await startAuthorization(service)

    const callback = loopbackCallback()
    const validCallback = callback(portalCallback())
    await vi.waitFor(() => expect(mocks.portal.enterCloud).toHaveBeenCalledOnce())
    const errorCallback = callback(portalCallback(`state=${portalState}&error=access_denied`))

    expect(await service.getStatus()).toMatchObject({ phase: 'authorizing', accountId: null, displayName: null })
    pendingEntry.resolve(portalEntry())
    await expect(Promise.all([validCallback, errorCallback])).resolves.toEqual([accountId, accountId])
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it('clears a matching malformed callback so login can be started again', async () => {
    mocks.portal.completeSignIn.mockRejectedValueOnce(
      new AccountsPortalError('invalid_response', 'no authorization code')
    )
    const service = await createService()
    await startAuthorization(service)

    await expect(loopbackCallback()(portalCallback(`state=${portalState}`))).rejects.toThrow('no authorization code')
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })

    await expect(startAuthorization(service)).resolves.toMatchObject({
      phase: 'authorizing',
      accountId: null,
      displayName: null
    })
    expect(mocks.portal.beginSignIn).toHaveBeenCalledTimes(2)
    expect(mocks.openExternal).toHaveBeenCalledTimes(2)
  })

  it('syncs entitled models without removing models referenced by user configuration', async () => {
    const service = await createSignedInService()
    mocks.modelList.mockReturnValue([
      {
        id: 'cherryai-subscription::old-free',
        providerId: 'cherryai-subscription',
        apiModelId: 'old-free',
        name: 'Old Free',
        group: 'Cherry Cloud'
      }
    ])
    mockModelSync(
      {
        ...accountSnapshot,
        quota_pools: [
          {
            model_ids: ['deepseek-free'],
            windows: [{ limit_units: 10, used_units: 10, active_reserved_units: 0, remaining_units: 0 }]
          },
          {
            model_ids: ['deepseek-go'],
            windows: [{ limit_units: 10, used_units: 9, active_reserved_units: 0, remaining_units: 1 }]
          }
        ]
      },
      {
        data: cloudModelCatalog.data.map((model) =>
          model.id === 'deepseek-go' ? { ...model, endpoint_type: 'openai-chat-completions' } : model
        )
      },
      { data: [{ id: 'deepseek-go', gateway_enabled: true }] }
    )

    await expect(service['syncEntitledModels']()).resolves.toEqual({
      entitledModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
      freeModelIds: ['cherryai-subscription::deepseek-free'],
      defaultModelId: null,
      availableModelIds: {
        agent: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
        general: ['cherryai-subscription::deepseek-go']
      },
      quotaExhaustedModelIds: ['cherryai-subscription::deepseek-free'],
      amdActivationRequiredModels: [],
      signInRequiredModels: [],
      catalogModelIds: [
        'cherryai-subscription::deepseek-free',
        'cherryai-subscription::deepseek-go',
        'cherryai-subscription::deepseek-inactive'
      ],
      gatewayAvailableModelIds: ['cherryai-subscription::deepseek-go'],
      autoPolicy: null
    })

    expect(mocks.modelCreate).toHaveBeenCalledWith([
      {
        dto: {
          providerId: 'cherryai-subscription',
          modelId: 'deepseek-free',
          name: 'DeepSeek Free',
          group: 'Cherry Cloud',
          endpointTypes: ['anthropic-messages'],
          contextWindow: 128_000,
          maxOutputTokens: 8_192,
          capabilities: ['function-call'],
          supportsStreaming: true
        }
      },
      {
        dto: {
          providerId: 'cherryai-subscription',
          modelId: 'deepseek-go',
          name: 'DeepSeek GO',
          group: 'Cherry Cloud',
          endpointTypes: ['openai-chat-completions'],
          contextWindow: 256_000,
          maxOutputTokens: 16_384,
          capabilities: ['function-call', 'reasoning'],
          supportsStreaming: true
        }
      }
    ])
    expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
    expect(resolveRegistryModels).not.toHaveBeenCalled()
    expect(mocks.modelList).toHaveBeenCalledWith({ providerId: 'cherryai-subscription' })
    expect(mocks.notifyDataChange).toHaveBeenCalledWith([{ endpoint: '/models', kind: 'membership' }])
    for (const [, init] of mocks.netFetch.mock.calls) {
      const headers = new Headers(init.headers)
      expect(headers.get('Authorization')).toBe(`Bearer ${token('F')}`)
      expect(headers.get('Cherry-Device-ID')).toBe(deviceId)
      expect(headers.get('Cherry-Signature')).toMatch(/^[A-Za-z0-9_-]{86}$/)
    }
  })

  it('offers a model outside Work only when the server grants chat and translate together', async () => {
    const service = await createSignedInService()
    const catalogModel = (id: string, available_features: string[]) => ({
      ...cloudModelCatalog.data[1],
      id,
      display_name: id,
      available_features
    })
    mockModelSync(
      {
        ...accountSnapshot,
        entitlements: [
          { ...accountSnapshot.entitlements[1], model_ids: ['general', 'chat-only', 'translate-only', 'work-only'] }
        ],
        quota_pools: []
      },
      {
        data: [
          catalogModel('general', ['chat', 'translate']),
          catalogModel('chat-only', ['agent', 'chat']),
          catalogModel('translate-only', ['translate']),
          catalogModel('work-only', ['agent'])
        ]
      }
    )

    await expect(service['syncEntitledModels']()).resolves.toMatchObject({
      availableModelIds: {
        agent: ['cherryai-subscription::chat-only', 'cherryai-subscription::work-only'],
        general: ['cherryai-subscription::general']
      }
    })
  })

  it('does not mark a model as free when an active paid entitlement also includes it', async () => {
    const service = await createSignedInService()
    mockModelSync(
      {
        ...accountSnapshot,
        entitlements: [
          accountSnapshot.entitlements[0],
          { ...accountSnapshot.entitlements[1], model_ids: ['deepseek-free'] }
        ]
      },
      { data: [cloudModelCatalog.data[0]] }
    )

    await expect(service['syncEntitledModels']()).resolves.toMatchObject({
      entitledModelIds: ['cherryai-subscription::deepseek-free'],
      freeModelIds: []
    })
  })

  it('updates capabilities for an existing managed model', async () => {
    const service = await createSignedInService()
    mocks.modelList.mockReturnValue([
      {
        id: 'cherryai-subscription::deepseek-free',
        providerId: 'cherryai-subscription',
        apiModelId: 'deepseek-free',
        name: 'DeepSeek Free',
        group: 'Cherry Cloud',
        endpointTypes: ['anthropic-messages'],
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true
      }
    ])
    mockModelSync(
      {
        ...accountSnapshot,
        entitlements: [accountSnapshot.entitlements[0]]
      },
      { data: [cloudModelCatalog.data[0]] }
    )

    await service['syncEntitledModels']()

    expect(mocks.modelCreate).not.toHaveBeenCalled()
    expect(mocks.modelBulkUpdate).toHaveBeenCalledWith([
      {
        providerId: 'cherryai-subscription',
        modelId: 'deepseek-free',
        patch: {
          name: 'DeepSeek Free',
          group: 'Cherry Cloud',
          endpointTypes: ['anthropic-messages'],
          contextWindow: 128_000,
          maxOutputTokens: 8_192,
          capabilities: ['function-call'],
          supportsStreaming: true,
          isEnabled: true
        }
      }
    ])
  })

  it('falls back to registry capabilities when the Cloud catalog omits them', async () => {
    const service = await createSignedInService()
    resolveRegistryModels.mockReturnValue([
      {
        id: 'cherryai-subscription::deepseek-free',
        providerId: 'cherryai-subscription',
        apiModelId: 'deepseek-free',
        presetModelId: 'deepseek-free',
        name: 'DeepSeek Free',
        capabilities: ['function-call', 'reasoning'],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      } satisfies Model
    ])
    const modelWithoutCapabilities = { ...cloudModelCatalog.data[0], capabilities: undefined }
    mockModelSync(
      {
        ...accountSnapshot,
        entitlements: [accountSnapshot.entitlements[0]]
      },
      { data: [modelWithoutCapabilities] }
    )

    await service['syncEntitledModels']()

    expect(resolveRegistryModels).toHaveBeenCalledWith('cherryai-subscription', ['deepseek-free'])
    expect(mocks.modelCreate).toHaveBeenCalledWith([
      {
        dto: {
          providerId: 'cherryai-subscription',
          modelId: 'deepseek-free',
          name: 'DeepSeek Free',
          group: 'Cherry Cloud',
          endpointTypes: ['anthropic-messages'],
          contextWindow: 128_000,
          maxOutputTokens: 8_192,
          capabilities: ['function-call', 'reasoning'],
          supportsStreaming: true
        }
      }
    ])
  })

  it.each([
    {
      failure: 'does not recognize the Cloud SKU',
      arrange: () =>
        resolveRegistryModels.mockReturnValue([
          {
            id: 'cherryai-subscription::deepseek-free',
            providerId: 'cherryai-subscription',
            apiModelId: 'deepseek-free',
            presetModelId: null,
            name: 'DeepSeek Free',
            capabilities: [],
            supportsStreaming: true,
            isEnabled: true,
            isHidden: false
          } satisfies Model
        ])
    },
    {
      failure: 'is unavailable',
      arrange: () =>
        resolveRegistryModels.mockImplementation(() => {
          throw new Error('registry unavailable')
        })
    }
  ])('preserves existing capabilities when the Registry $failure', async ({ arrange }) => {
    const service = await createSignedInService()
    mocks.modelList.mockReturnValue([
      {
        id: 'cherryai-subscription::deepseek-free',
        providerId: 'cherryai-subscription',
        apiModelId: 'deepseek-free',
        name: 'DeepSeek Free',
        group: 'Cherry Cloud',
        endpointTypes: ['anthropic-messages'],
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        capabilities: ['function-call'],
        supportsStreaming: true,
        isEnabled: true
      }
    ])
    arrange()
    const modelWithoutCapabilities = { ...cloudModelCatalog.data[0], capabilities: undefined }
    mockModelSync(
      {
        ...accountSnapshot,
        entitlements: [accountSnapshot.entitlements[0]]
      },
      { data: [modelWithoutCapabilities] }
    )

    await expect(service['syncEntitledModels']()).resolves.toEqual({
      entitledModelIds: ['cherryai-subscription::deepseek-free'],
      freeModelIds: ['cherryai-subscription::deepseek-free'],
      defaultModelId: null,
      availableModelIds: {
        agent: ['cherryai-subscription::deepseek-free'],
        general: []
      },
      quotaExhaustedModelIds: [],
      amdActivationRequiredModels: [],
      signInRequiredModels: [],
      catalogModelIds: ['cherryai-subscription::deepseek-free'],
      gatewayAvailableModelIds: ['cherryai-subscription::deepseek-free'],
      autoPolicy: null
    })
    expect(mocks.modelCreate).not.toHaveBeenCalled()
    expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
  })

  it('opens no model to the gateway when its catalog fails, without failing the model sync', async () => {
    const service = await createSignedInService()
    mockCloudRoute('/api/v1/account', jsonResponse(accountSnapshot))
    mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(cloudModelCatalog))
    mockCloudRoute('/v1/gateway/models', cloudErrorResponse(404, 'NOT_FOUND'))

    await expect(service['syncEntitledModels']()).resolves.toMatchObject({
      entitledModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
      gatewayAvailableModelIds: null
    })
    const headers = new Headers(requestCalls('/v1/gateway/models')[0][1].headers)
    expect(headers.get('Authorization')).toMatch(/^Bearer /)
    expect(headers.get('Cherry-Signature-Version')).toBe('2')
    expect(headers.has('Idempotency-Key')).toBe(false)
  })

  it('settles the model sync without the gateway catalog when that request stalls', async () => {
    const service = await createSignedInService()
    const gatewayTimeout = new AbortController()
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms: number) => (ms === 5_000 ? gatewayTimeout.signal : realTimeout(ms)))
    try {
      mockCloudRoute('/api/v1/account', jsonResponse(accountSnapshot))
      mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(cloudModelCatalog))
      mockCloudRoute('/v1/gateway/models', () => new Promise<Response>(() => undefined))

      const sync = service['syncEntitledModels']()
      await vi.waitFor(() => expect(requestCalls('/v1/gateway/models')).toHaveLength(1))
      gatewayTimeout.abort(new DOMException('The operation timed out', 'TimeoutError'))

      await expect(sync).resolves.toMatchObject({
        entitledModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
        gatewayAvailableModelIds: null
      })
    } finally {
      timeout.mockRestore()
    }
  })

  describe('after waiting behind a slow refresh', () => {
    // The 30 s deadline starts when a read reaches the head of the queue, so 28 s spent behind a slow refresh
    // costs it nothing; performance.now() stays fractional, as in production.
    async function queueBehindSlowRefresh(service: CherryCloudService, start: () => Promise<unknown>) {
      // The clock is monotonic, so it continues from the snapshot sign-in already took.
      let now = Math.ceil(performance.now())
      const timers: { dueAt: number; controller: AbortController }[] = []
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        // Native AbortSignal.timeout rejects fractional delays the same way.
        if (!Number.isInteger(ms)) throw new RangeError(`The value of "delay" is out of range. Received ${ms}`)
        const controller = new AbortController()
        timers.push({ dueAt: now + ms, controller })
        return controller.signal
      })
      let releaseSlowRefresh!: () => void
      void service['accountRefreshQueue'].queue(() => new Promise<void>((resolve) => (releaseSlowRefresh = resolve)))
      mockCloudRoute('/api/v1/account', jsonResponse(accountSnapshot))
      mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(cloudModelCatalog))
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      mockCloudRoute('/v1/gateway/models', () => new Promise<Response>(() => undefined))

      const pending = start()
      await new Promise((resolve) => setImmediate(resolve))
      expect(timers).toHaveLength(0)
      // performance.now() is fractional, so the time left is too.
      now += 28_000.25
      releaseSlowRefresh()
      await vi.waitFor(() => expect(requestCalls('/v1/gateway/models')).toHaveLength(1))
      // The first timer due fires; the account, model and plan reads have already answered.
      const next = timers.filter((timer) => !timer.controller.signal.aborted).sort((a, b) => a.dueAt - b.dueAt)[0]
      now = next.dueAt
      next.controller.abort(new DOMException('The operation timed out', 'TimeoutError'))
      return pending.finally(() => {
        clock.mockRestore()
        timeout.mockRestore()
      })
    }

    it('settles the model sync without the stalled gateway catalog before the sync deadline', async () => {
      const service = await createSignedInService()

      await expect(queueBehindSlowRefresh(service, () => service['syncEntitledModels']())).resolves.toMatchObject({
        entitledModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
        gatewayAvailableModelIds: null
      })
    })

    it('settles the account refresh without the stalled gateway catalog before the refresh deadline', async () => {
      const service = await createSignedInService()

      const result = await queueBehindSlowRefresh(service, () =>
        service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
      )

      expect(result).toMatchObject({
        outcome: 'refreshed',
        receipt: {
          models: {
            freshness: 'fresh',
            value: {
              entitledModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
              gatewayAvailableModelIds: null
            }
          }
        }
      })
    })
  })

  it('reports the catalog default only when the account can use it', async () => {
    const service = await createSignedInService()
    const markDefault = (id: string) => ({
      data: cloudModelCatalog.data.map((model) => ({ ...model, is_default: model.id === id }))
    })

    mockModelSync(accountSnapshot, markDefault('deepseek-go'))
    await expect(service['syncEntitledModels']()).resolves.toMatchObject({
      defaultModelId: 'cherryai-subscription::deepseek-go'
    })

    mockModelSync(accountSnapshot, markDefault('deepseek-inactive'))
    await expect(service['syncEntitledModels']()).resolves.toMatchObject({ defaultModelId: null })

    // An agent-only model is usable but cannot back the chat and translate defaults.
    mockModelSync(accountSnapshot, markDefault('deepseek-free'))
    await expect(service['syncEntitledModels']()).resolves.toMatchObject({ defaultModelId: null })
  })

  it('serves authorized AMD models without a plan and offers unauthorized ones as locked previews', async () => {
    const service = await createSignedInService()
    const amdModel = (id: string, activationRequired: boolean) => ({
      id,
      display_name: id,
      endpoint_type: 'openai-chat-completions',
      context_window: 32_768,
      max_output_tokens: 4_096,
      capabilities: ['function-call'],
      available_features: ['chat', 'translate'],
      provider: 'amd',
      activation_required: activationRequired
    })
    mockModelSync(
      { ...accountSnapshot, entitlements: [] },
      { data: [amdModel('amd/linked', false), amdModel('amd/locked', true)] }
    )

    await expect(service['syncEntitledModels']()).resolves.toEqual({
      entitledModelIds: ['cherryai-subscription::amd/linked'],
      freeModelIds: ['cherryai-subscription::amd/linked'],
      defaultModelId: null,
      availableModelIds: { agent: [], general: ['cherryai-subscription::amd/linked'] },
      quotaExhaustedModelIds: [],
      amdActivationRequiredModels: [
        {
          id: 'amd/locked',
          display_name: 'amd/locked',
          capabilities: ['function-call'],
          available_features: ['chat', 'translate']
        }
      ],
      signInRequiredModels: [],
      catalogModelIds: ['cherryai-subscription::amd/linked', 'cherryai-subscription::amd/locked'],
      gatewayAvailableModelIds: ['cherryai-subscription::amd/linked'],
      autoPolicy: null
    })
    const created = mocks.modelCreate.mock.calls.flatMap(([rows]) => rows.map((row: any) => row.dto.modelId))
    expect(created).toEqual(['amd/linked'])
  })

  it('reads a catalog that sends null for fields that do not apply to a model', async () => {
    const service = await createSignedInService()
    const nulls = {
      provider: null,
      activation_required: null,
      activation_endpoint: null,
      standalone: null,
      requires_login: true
    }
    mockModelSync(accountSnapshot, { data: cloudModelCatalog.data.map((model) => ({ ...model, ...nulls })) })

    const result = await service['syncEntitledModels']()

    expect(result.entitledModelIds).toEqual([
      'cherryai-subscription::deepseek-free',
      'cherryai-subscription::deepseek-go'
    ])
  })

  it('rejects model protocols outside the Cherry Cloud contract', async () => {
    const service = await createSignedInService()
    mockModelSync(accountSnapshot, {
      data: [{ ...cloudModelCatalog.data[0], endpoint_type: 'openai-responses' }]
    })

    await expect(service['syncEntitledModels']()).rejects.toThrow()
    expect(mocks.modelCreate).not.toHaveBeenCalled()
    expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
  })

  it('keeps managed models while signed out', async () => {
    // No pre-login catalog routes are mocked here, so both catalogs stay unknown (null).
    mocks.modelList.mockReturnValue([
      {
        id: 'cherryai-subscription::deepseek-go',
        providerId: 'cherryai-subscription',
        apiModelId: 'deepseek-go',
        name: 'DeepSeek GO',
        group: 'Cherry Cloud',
        isEnabled: true
      }
    ])
    mocks.modelCreate.mockClear()
    mocks.modelBulkUpdate.mockClear()

    const service = await createService()

    await expect(service.syncEntitledModelsIfStale()).resolves.toEqual({
      entitledModelIds: [],
      freeModelIds: [],
      defaultModelId: null,
      availableModelIds: { agent: [], general: [] },
      quotaExhaustedModelIds: [],
      amdActivationRequiredModels: [],
      signInRequiredModels: [],
      catalogModelIds: null,
      gatewayAvailableModelIds: null,
      autoPolicy: null
    })
    expect(mocks.modelCreate).not.toHaveBeenCalled()
    expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
  })

  it('reuses a recent model snapshot and refreshes it after expiry', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      const service = await createSignedInService()
      mockModelSync()
      const expected = await service['syncEntitledModels']()
      mocks.netFetch.mockClear()

      await expect(service.syncEntitledModelsIfStale()).resolves.toEqual(expected)
      await expect(service.syncEntitledModelsIfStale()).resolves.toEqual(expected)
      expect(mocks.netFetch).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(60_001)
      mockModelSync({
        ...accountSnapshot,
        quota_pools: [
          {
            model_ids: ['deepseek-free'],
            windows: [{ limit_units: 10, used_units: 10, active_reserved_units: 0, remaining_units: 0 }]
          }
        ]
      })

      await expect(service.syncEntitledModelsIfStale()).resolves.toEqual({
        entitledModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
        freeModelIds: ['cherryai-subscription::deepseek-free'],
        defaultModelId: null,
        availableModelIds: {
          agent: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
          general: ['cherryai-subscription::deepseek-go']
        },
        quotaExhaustedModelIds: ['cherryai-subscription::deepseek-free'],
        amdActivationRequiredModels: [],
        signInRequiredModels: [],
        catalogModelIds: [
          'cherryai-subscription::deepseek-free',
          'cherryai-subscription::deepseek-go',
          'cherryai-subscription::deepseek-inactive'
        ],
        gatewayAvailableModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'],
        autoPolicy: null
      })
      expect(mocks.netFetch).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['ENTITLEMENT_INACTIVE', 'AMD_ACTIVATION_REQUIRED', 'AMD_CREDENTIAL_INVALID'])(
    'asks for models again after a model request is rejected with 403 %s',
    async (code) => {
      const service = await createSignedInService()
      mockModelSync()
      await service.syncEntitledModelsIfStale()
      mockCloudRoute('/v1/messages', cloudErrorResponse(403, code))
      await service.authenticatedFetch('/v1/messages', { method: 'POST' })
      mocks.netFetch.mockClear()

      mockModelSync()
      await service.syncEntitledModelsIfStale()

      expect(requestCalls('/v1/models?limit=1000&catalog=full')).toHaveLength(1)
      // An AMD refusal is about the AMD key, never the Cherry sign-in.
      expect((await service.getStatus()).phase).toBe('signed-in')
    }
  )

  it('asks for models again after the system wakes from sleep', async () => {
    const service = await createSignedInService()
    mockModelSync()
    await service.syncEntitledModelsIfStale()
    const [onResume] = vi.mocked(application.get('PowerService').onResume).mock.calls.at(-1) as unknown as [() => void]
    onResume()
    mocks.netFetch.mockClear()

    mockModelSync()
    await service.syncEntitledModelsIfStale()

    expect(requestCalls('/v1/models?limit=1000&catalog=full')).toHaveLength(1)
  })

  it('does not keep a model snapshot alive when the system clock moves back', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      const service = await createSignedInService()
      mockModelSync()
      await service['syncEntitledModels']()
      vi.setSystemTime(new Date('2030-01-02T02:00:00Z'))
      await vi.advanceTimersByTimeAsync(60_001)
      mocks.netFetch.mockClear()

      mockModelSync()
      await service.syncEntitledModelsIfStale()

      expect(requestCalls('/v1/models?limit=1000&catalog=full')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets an availability check in flight finish when a refresh starts, then reads again', async () => {
    const service = await createSignedInService()
    const accountRequest = deferred<Response>()
    const catalogRequest = deferred<Response>()
    mockCloudRoute('/api/v1/account', accountRequest.promise)
    mockCloudRoute('/v1/models?limit=1000&catalog=full', catalogRequest.promise)
    mockCloudRoute('/v1/gateway/models', jsonResponse(gatewayCatalogOf(cloudModelCatalog)))
    const waiting = service['syncEntitledModels']()
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(3))

    mockModelSync()
    mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
    const refresh = service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
    accountRequest.resolve(jsonResponse(accountSnapshot))
    catalogRequest.resolve(jsonResponse(cloudModelCatalog))

    await expect(waiting).resolves.toHaveProperty('entitledModelIds')
    await expect(refresh).resolves.toHaveProperty('outcome', 'refreshed')
    expect(requestCalls('/v1/models?limit=1000&catalog=full')).toHaveLength(2)
  })

  it('refreshes plans and model access in one scoped receipt', async () => {
    const service = await createSignedInService()
    mockModelSync()
    mockCloudRoute('/api/v1/account/plans', accountPlansWith(['00000000-0000-4000-8000-000000000050']))
    const result = await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'focus_refresh' })
    expect(result.outcome).toBe('refreshed')
    if (!('receipt' in result)) throw new Error('Expected refresh receipt')
    expect(result.receipt.plans).toMatchObject({ freshness: 'fresh', value: { entitlements: [{ state: 'active' }] } })
    expect(result.receipt.models).toMatchObject({
      freshness: 'fresh',
      value: { entitledModelIds: ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go'] }
    })
    expect(result.receipt.status.scopeId).toBe(service.getCurrentScopeId())
  })

  it('settles queued full refreshes with their own receipts after the first plans request fails', async () => {
    const service = await createSignedInService()
    try {
      const scopeId = service.getCurrentScopeId()
      const before = service.getAccountReceipt().status.revision
      const firstPlans = deferred<Response>()
      const entitlementId = '00000000-0000-4000-8000-000000000050'
      mockModelSync()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', firstPlans.promise, accountPlansWith([entitlementId]))
      const first = service.refreshAccount({ scopeId, reason: 'focus_refresh' })
      await vi.waitFor(() => expect(requestCalls('/api/v1/account/plans')).toHaveLength(1))
      const second = service.refreshAccount({ scopeId, reason: 'notification' })

      firstPlans.resolve(cloudErrorResponse(503, 'SERVICE_UNAVAILABLE'))
      const [failed, succeeded] = await Promise.all([first, second])

      expect(failed.outcome).toBe('failed')
      expect(succeeded.outcome).toBe('refreshed')
      if (!('receipt' in failed) || !('receipt' in succeeded)) throw new Error('Expected independent receipts')
      expect(failed.receipt).toMatchObject({
        status: { scopeId, accountId },
        reason: 'focus_refresh',
        account: { freshness: 'fresh' },
        models: { freshness: 'fresh' },
        plans: { freshness: 'unknown', error: expect.stringContaining('503') }
      })
      expect(succeeded.receipt).toMatchObject({
        status: { scopeId, accountId },
        reason: 'notification',
        account: { freshness: 'fresh' },
        models: { freshness: 'fresh' },
        plans: { freshness: 'fresh', value: { entitlements: [{ id: entitlementId }] } }
      })
      expect(failed.receipt.status.revision).toBeGreaterThan(before)
      expect(succeeded.receipt.status.revision).toBeGreaterThan(failed.receipt.status.revision)
      // The forced policy read starts once the plans answer and may republish this receipt with the same reason.
      await vi.waitFor(() =>
        expect(service.getAccountReceipt()).toEqual({
          ...succeeded.receipt,
          status: { ...succeeded.receipt.status, revision: expect.any(Number) },
          autoPolicyFollowsPlans: true
        })
      )
    } finally {
      await service._doStop()
    }
  })

  it('does not reinterpret a queued full refresh as a request for the next signed-in account', async () => {
    const service = await createSignedInService()
    try {
      const oldScope = service.getCurrentScopeId()
      const oldPlans = deferred<Response>()
      mockModelSync()
      mockCloudRoute('/api/v1/account/plans', oldPlans.promise)
      const first = service.refreshAccount({ scopeId: oldScope, reason: 'focus_refresh' })
      await vi.waitFor(() => expect(requestCalls('/api/v1/account/plans')).toHaveLength(1))
      const queued = service.refreshAccount({ scopeId: oldScope, reason: 'notification' })

      mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
      await service.revokeCurrentSession()
      const nextAccountId = '00000000-0000-4000-8000-000000000021'
      const exchange = exchangeResponse()
      exchange.account.account.id = nextAccountId
      exchange.account.account.display_name = 'Next account'
      mockAuthorizationFlow(exchange)
      const nextAccount = { ...accountSnapshot, account: { id: nextAccountId } }
      mockModelSync(nextAccount)
      await startAuthorization(service)
      await loopbackCallback()(portalCallback())
      await service['syncEntitledModels']()

      for (const result of await Promise.all([first, queued])) {
        expect(result.outcome).toBe('superseded')
        expect(result).not.toHaveProperty('receipt')
        if (!('status' in result)) throw new Error('Expected superseded status')
        expect(result.status.scopeId).not.toBe(oldScope)
      }
      const nextScope = service.getCurrentScopeId()
      expect(nextScope).not.toBe(oldScope)
      mockModelSync(nextAccount)
      const entitlementId = '00000000-0000-4000-8000-000000000051'
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([entitlementId]))
      const current = await service.refreshAccount({ scopeId: nextScope, reason: 'focus_refresh' })
      oldPlans.resolve(accountPlansWith(['00000000-0000-4000-8000-000000000050']))

      expect(current.outcome).toBe('refreshed')
      if (!('receipt' in current)) throw new Error('Expected current-account receipt')
      expect(current.receipt).toMatchObject({
        status: { scopeId: nextScope, accountId: nextAccountId },
        reason: 'focus_refresh',
        plans: { freshness: 'fresh', value: { entitlements: [{ id: entitlementId }] } }
      })
      // The forced policy read starts once the plans answer and may republish this receipt with the same reason.
      await vi.waitFor(() =>
        expect(service.getAccountReceipt()).toEqual({
          ...current.receipt,
          status: { ...current.receipt.status, revision: expect.any(Number) },
          autoPolicyFollowsPlans: true
        })
      )
    } finally {
      await service._doStop()
    }
  })

  it('publishes a failed model fact when reconciliation fails, preserving plans', async () => {
    const service = await createSignedInService()
    mockModelSync()
    mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
    mocks.modelCreate.mockImplementationOnce(() => {
      throw new Error('database is read-only')
    })
    const result = await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
    expect(result.outcome).toBe('failed')
    if (!('receipt' in result)) throw new Error('Expected failed receipt')
    expect(result.receipt.models).toMatchObject({ freshness: 'stale', error: 'database is read-only' })
    expect(result.receipt.plans.freshness).toBe('fresh')
  })

  it('settles a stopped full refresh without waiting for stalled transports', async () => {
    const service = await createSignedInService()
    mockCloudRoute('/api/v1/account', new Promise<Response>(() => undefined))
    mockCloudRoute('/v1/models?limit=1000&catalog=full', new Promise<Response>(() => undefined))
    mockCloudRoute('/api/v1/account/plans', new Promise<Response>(() => undefined))
    const pending = service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'notification' })
    await vi.waitFor(() => expect(requestCalls('/api/v1/account/plans')).toHaveLength(1))
    await service._doStop()
    await expect(pending).resolves.toHaveProperty('outcome', 'superseded')
  })

  it('preserves plans observation when a later lightweight read publishes models', async () => {
    const service = await createSignedInService()
    mockModelSync()
    mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
    const full = await service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'focus_refresh' })
    if (!('receipt' in full)) throw new Error('Expected plans receipt')
    const observed = full.receipt.plans
    mockModelSync()
    await service['syncEntitledModels']()
    expect(service.getAccountReceipt().plans).toEqual(observed)
    expect(service.getAccountReceipt().status.revision).toBeGreaterThan(full.receipt.status.revision)
    expect(requestCalls('/api/v1/account/plans')).toHaveLength(1)
  })

  it('opens only a live managed sender on the current signed-in scope', async () => {
    const service = await createSignedInService()
    mocks.openExternal.mockClear()
    const input = { scopeId: service.getCurrentScopeId() }
    await expect(service.openAccountPortal(input, null)).resolves.toEqual({ outcome: 'superseded' })
    await expect(service.openAccountPortal({ ...input, scopeId: 'old' }, 'w1')).resolves.toEqual({
      outcome: 'superseded'
    })
    await expect(service.openAccountPortal(input, 'w1')).resolves.toEqual({ outcome: 'opened' })
    expect(mocks.openExternal).toHaveBeenCalledWith(accountPlansEntry())
  })

  describe('AMD entry', () => {
    const entryPath = '/api/v1/amd/desktop/entry'
    const entryUrl = `https://cloud.cherryai.com/amd/enter#${token('E')}`
    const amdModelId = 'amd/qwen'
    const amdCatalog = (activationRequired: boolean, activationEndpoint: string | undefined = entryPath) => ({
      data: [
        {
          id: amdModelId,
          display_name: 'AMD Qwen',
          endpoint_type: 'openai-chat-completions',
          context_window: 32_768,
          max_output_tokens: 4_096,
          available_features: ['chat', 'translate'],
          provider: 'amd',
          activation_required: activationRequired,
          activation_endpoint: activationEndpoint
        }
      ]
    })
    const mockAmdSync = (activationRequired = true, activationEndpoint?: string) =>
      mockModelSync({ ...accountSnapshot, entitlements: [] }, amdCatalog(activationRequired, activationEndpoint))
    const syncAmd = async (service: CherryCloudService, activationRequired = true, activationEndpoint?: string) => {
      mockAmdSync(activationRequired, activationEndpoint)
      await service['syncEntitledModels']()
    }

    it('opens the exact single-use entry the signed session request returns', async () => {
      const service = await createSignedInService()
      mocks.openExternal.mockClear()
      await syncAmd(service)
      mockCloudRoute(entryPath, jsonResponse({ entry_url: entryUrl, expires_in: 60 }))

      await service.openAmdEntry('w1', amdModelId)

      const [[, init]] = requestCalls(entryPath)
      const headers = new Headers(init.headers)
      expect(init.method).toBe('POST')
      expect(init.body).toBeUndefined()
      expect(headers.get('Authorization')).toBe(`Bearer ${token('F')}`)
      expect(headers.get('Cherry-Device-ID')).toBe(deviceId)
      expect(headers.get('Cherry-Signature-Version')).toBe('2')
      expect(headers.get('Cherry-Body-SHA256')).toBe(createHash('sha256').update('').digest('hex'))
      expect(mocks.openExternal.mock.calls).toEqual([[entryUrl]])
    })

    it('requests a fresh entry with a new request id on every click', async () => {
      const service = await createSignedInService()
      await syncAmd(service)
      mockCloudRoute(entryPath, jsonResponse({ entry_url: entryUrl, expires_in: 60 }))
      mockCloudRoute(entryPath, jsonResponse({ entry_url: entryUrl, expires_in: 60 }))

      await service.openAmdEntry('w1', amdModelId)
      await service.openAmdEntry('w1', amdModelId)

      const requestIds = requestCalls(entryPath).map(([, init]) => new Headers(init.headers).get('Cherry-Request-ID'))
      expect(new Set(requestIds).size).toBe(2)
    })

    it('shares one entry between concurrent clicks', async () => {
      const service = await createSignedInService()
      mocks.openExternal.mockClear()
      await syncAmd(service)
      mockCloudRoute(entryPath, jsonResponse({ entry_url: entryUrl, expires_in: 60 }))

      await Promise.all([service.openAmdEntry('w1', amdModelId), service.openAmdEntry('w2', amdModelId)])

      expect(requestCalls(entryPath)).toHaveLength(1)
      expect(mocks.openExternal).toHaveBeenCalledOnce()
    })

    it('signs in first when signed out, then opens the entry', async () => {
      mockAuthorizationFlow()
      mockAmdSync()
      mockCloudRoute(entryPath, jsonResponse({ entry_url: entryUrl, expires_in: 60 }))
      const service = await createService()

      const pending = service.openAmdEntry('w1', amdModelId)
      await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
      await loopbackCallback()(portalCallback())
      await pending

      expect(mocks.openExternal.mock.calls.at(-1)).toEqual([entryUrl])
      await service._doStop()
    })

    it.each([
      ['a refused request', () => cloudErrorResponse(404, 'NOT_FOUND')],
      [
        'an entry on another origin',
        () => jsonResponse({ entry_url: `https://evil.example/amd/enter#${token('E')}`, expires_in: 60 })
      ],
      ['a malformed response', () => jsonResponse({ expires_in: 60 })]
    ])('opens nothing after %s and keeps the credential out of the error', async (_, reply) => {
      const service = await createSignedInService()
      mocks.openExternal.mockClear()
      await syncAmd(service)
      mockCloudRoute(entryPath, reply())

      const error = await service.openAmdEntry('w1', amdModelId).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(CherryCloudAmdEntryError)
      expect(String((error as Error).message)).not.toContain(token('E'))
      expect(mocks.openExternal).not.toHaveBeenCalled()
    })

    it('requests the entry at the activation endpoint the catalog names', async () => {
      const service = await createSignedInService()
      mocks.openExternal.mockClear()
      await syncAmd(service, true, '/api/v1/partner/entry')
      mockCloudRoute('/api/v1/partner/entry', jsonResponse({ entry_url: entryUrl, expires_in: 60 }))

      await service.openAmdEntry('w1', amdModelId)

      expect(requestCalls(entryPath)).toHaveLength(0)
      expect(mocks.openExternal.mock.calls).toEqual([[entryUrl]])
    })

    it('opens nothing once the account turns out to be authorized already', async () => {
      const service = await createSignedInService()
      mocks.openExternal.mockClear()
      await syncAmd(service, false)

      await expect(service.openAmdEntry('w1', amdModelId)).resolves.toBeUndefined()

      expect(requestCalls(entryPath)).toHaveLength(0)
      expect(mocks.openExternal).not.toHaveBeenCalled()
    })

    it('refuses a model whose catalog entry names no activation endpoint', async () => {
      const service = await createSignedInService()
      mocks.openExternal.mockClear()
      mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })

      await expect(service.openAmdEntry('w1', amdModelId)).rejects.toBeInstanceOf(CherryCloudAmdEntryError)
      expect(requestCalls(entryPath)).toHaveLength(0)
    })

    it('does not open the entry once the clicking window is gone', async () => {
      const service = await createSignedInService()
      mocks.openExternal.mockClear()

      await service.openAmdEntry(null, amdModelId)

      expect(requestCalls(entryPath)).toHaveLength(0)
      expect(mocks.openExternal).not.toHaveBeenCalled()
    })
  })

  it.each([2, 3])('coalesces %s windows through one portal and admits a later operation', async (clicks) => {
    const service = await createSignedInService()
    mocks.openExternal.mockClear()
    const opened = Promise.withResolvers<void>()
    mocks.openExternal.mockReturnValueOnce(opened.promise)
    const requests = [service.startSubscription('w1')]
    await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledOnce())
    for (let index = 1; index < clicks; index++) requests.push(service.startSubscription(`w${index + 1}`))
    await vi.waitFor(() => expect(mocks.windowLookup).toHaveBeenCalledWith(`w${clicks}`))
    expect(mocks.openExternal.mock.calls.map(([url]) => url)).toEqual([accountPlansEntry()])
    opened.resolve()
    await Promise.all(requests)

    await service.startSubscription('w3')
    expect(mocks.openExternal.mock.calls.map(([url]) => url)).toEqual([accountPlansEntry(), accountPlansEntry()])
    await service._doStop()
  })

  it('shares authentication and the portal across windows', async () => {
    mockAuthorizationFlow()
    mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })
    const service = await createService()
    const first = service.startSubscription('w1')
    const second = service.startSubscription('w2')
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
    const login = service.startLogin()
    await loopbackCallback()(portalCallback())
    await Promise.all([first, second])
    await expect(login).resolves.toMatchObject({ outcome: 'signed-in' })
    expect(mocks.portal.beginSignIn).toHaveBeenCalledTimes(1)
    expect(mocks.openExternal.mock.calls.map(([url]) => url)).toEqual([portalStartUrl, accountPlansEntry()])
    await service._doStop()
  })

  it('does not open a portal after its originating window closes or cancel another login caller', async () => {
    mockAuthorizationFlow()
    mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })
    const service = await createService()
    const pending = service.startSubscription('w1')
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
    const login = service.startLogin()
    mocks.windowLookup.mockReturnValue({ isDestroyed: () => true })
    await loopbackCallback()(portalCallback())
    await pending
    await expect(login).resolves.toMatchObject({ outcome: 'signed-in' })
    expect(mocks.openExternal.mock.calls.map(([url]) => url)).toEqual([portalStartUrl])
    expect((await service.getStatus()).phase).toBe('signed-in')
    mocks.windowLookup.mockReturnValue({ isDestroyed: () => false })
    await service.startSubscription('w2')
    expect(mocks.openExternal.mock.calls.at(-1)?.[0]).toBe(accountPlansEntry())
    await service._doStop()
  })

  it.each(['cancel', 'stop'] as const)(
    'settles every subscription waiter on %s without opening a portal',
    async (end) => {
      mockAuthorizationFlow()
      const service = await createService()
      const first = service.startSubscription('w1')
      const second = service.startSubscription('w2')
      await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
      if (end === 'cancel') await service.cancelLogin()
      else await service._doStop()
      await Promise.all([first, second])
      expect(mocks.openExternal.mock.calls.map(([url]) => url)).toEqual([portalStartUrl])
      if (end === 'cancel') await service._doStop()
    }
  )

  it('releases a failed portal operation so a later click can retry', async () => {
    const service = await createSignedInService()
    mocks.openExternal.mockClear()
    const opened = Promise.withResolvers<void>()
    mocks.openExternal.mockReturnValueOnce(opened.promise)
    const first = service.startSubscription('w1')
    await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledOnce())
    const second = service.startSubscription('w2')
    const settled = Promise.allSettled([first, second])
    await vi.waitFor(() => expect(mocks.windowLookup).toHaveBeenCalledWith('w2'))
    opened.reject(new Error('browser unavailable'))
    const results = await settled
    for (const result of results) {
      expect(result.status).toBe('rejected')
      if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(CherryCloudPortalOpenError)
    }
    await service.startSubscription('w3')
    expect(mocks.openExternal).toHaveBeenCalledTimes(2)
    await service._doStop()
  })

  it('releases failed authentication so a later subscription can retry', async () => {
    mocks.portal.beginSignIn.mockRejectedValueOnce(
      new AccountsPortalError('network_error', 'config-service did not answer')
    )
    const service = await createService()
    await expect(service.startSubscription('w1')).rejects.toBeInstanceOf(CherryCloudLoginUnavailableError)
    expect(mocks.openExternal).not.toHaveBeenCalled()
    mockAuthorizationFlow()
    const retry = service.startSubscription('w2')
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
    await service.cancelLogin()
    await retry
    expect(mocks.portal.beginSignIn).toHaveBeenCalledTimes(2)
    expect(mocks.openExternal.mock.calls.map(([url]) => url)).toEqual([portalStartUrl])
    await service._doStop()
  })

  it('does not let an old portal completion release a new operation after service restart', async () => {
    const service = await createSignedInService()
    mocks.openExternal.mockClear()
    const oldBrowser = Promise.withResolvers<void>()
    mocks.openExternal.mockReturnValueOnce(oldBrowser.promise)
    const old = service.startSubscription('w1')
    await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledOnce())
    await service._doStop()
    await service._doInit()
    const newBrowser = Promise.withResolvers<void>()
    mocks.openExternal.mockReturnValueOnce(newBrowser.promise)
    const next = service.startSubscription('w2')
    await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledTimes(2))
    oldBrowser.resolve()
    await old
    const joined = service.startSubscription('w3')
    await vi.waitFor(() => expect(mocks.windowLookup).toHaveBeenCalledWith('w3'))
    expect(mocks.openExternal.mock.calls.map(([url]) => url)).toEqual([accountPlansEntry(), accountPlansEntry()])
    newBrowser.resolve()
    await Promise.all([next, joined])
    await service._doStop()
  })

  it('does not make a new account wait for the previous account portal operation', async () => {
    const service = await createSignedInService()
    mocks.openExternal.mockClear()
    const oldBrowser = Promise.withResolvers<void>()
    mocks.openExternal.mockReturnValueOnce(oldBrowser.promise)
    const old = service.startSubscription('w1')
    await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledOnce())
    mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
    await service.revokeCurrentSession()
    const nextAccountId = '00000000-0000-4000-8000-000000000021'
    const exchanged = exchangeResponse()
    exchanged.account.account.id = nextAccountId
    mockAuthorizationFlow(exchanged)
    mockModelSync({ ...accountSnapshot, account: { id: nextAccountId }, entitlements: [] }, { data: [] })
    await startAuthorization(service)
    await loopbackCallback()(portalCallback())
    const next = service.startSubscription('w2')
    try {
      await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledTimes(3))
      await next
      expect((await service.getStatus()).accountId).toBe(nextAccountId)
      expect(mocks.openExternal.mock.calls.at(-1)?.[0]).toBe(accountPlansEntry(nextAccountId))
    } finally {
      oldBrowser.resolve()
      await Promise.all([old, next])
      await service._doStop()
    }
  })

  it('does not start authentication for an absent or destroyed sender', async () => {
    const service = await createService()
    await service.startSubscription(null)
    mocks.windowLookup.mockReturnValue({ isDestroyed: () => true })
    await service.startSubscription('w1')
    expect(mocks.netFetch).not.toHaveBeenCalled()
    expect(mocks.openExternal).not.toHaveBeenCalled()
    await service._doStop()
  })

  it('bounds model sync requests without clearing the retriable Session', async () => {
    const service = await createSignedInService()
    const timeoutController = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeoutController.signal)
    try {
      mocks.netFetch.mockImplementation((_url: string, init: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      })

      const sync = service['syncEntitledModels']()
      const syncFailure = expect(sync).rejects.toMatchObject({ name: 'TimeoutError' })
      await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(3))
      const requestSignals = mocks.netFetch.mock.calls.map(([, init]) => init.signal)

      expect(timeout).toHaveBeenCalledWith(30_000)
      // Account and catalog share the sync deadline; the gateway catalog adds its own shorter bound to it.
      expect(requestSignals[0]).toBe(requestSignals[1])
      timeoutController.abort(new DOMException('The operation timed out', 'TimeoutError'))

      expect(requestSignals.every((signal) => signal?.aborted)).toBe(true)
      await syncFailure
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    } finally {
      timeout.mockRestore()
    }
  })

  describe('behind a slow Cloud', () => {
    const entitledModelIds = ['cherryai-subscription::deepseek-free', 'cherryai-subscription::deepseek-go']
    const plansPath = '/api/v1/account/plans'
    const catalogPath = '/v1/models?limit=1000&catalog=full'
    /** A reply the server sends only after `ms`, the way a loaded Cloud answers. */
    const after =
      (ms: number, response: () => Response): RouteReply =>
      () =>
        new Promise<Response>((resolve) => setTimeout(() => resolve(response()), ms))
    let timeout: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      vi.useFakeTimers()
      // Node's own timeout timer ignores fake time; this one runs on it with the same 30-second budget.
      timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        const controller = new AbortController()
        setTimeout(
          () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
          ms
        )
        return controller.signal
      })
    })

    afterEach(() => {
      timeout.mockRestore()
      vi.useRealTimers()
    })

    it('gives a model sync queued behind a failing refresh its own 30 seconds', async () => {
      const service = await createSignedInService()
      mockCloudRoute(
        '/api/v1/account',
        after(20_000, () => cloudErrorResponse(503, 'SERVICE_UNAVAILABLE')),
        after(20_000, () => jsonResponse(accountSnapshot))
      )
      mockCloudRoute(
        catalogPath,
        jsonResponse(cloudModelCatalog),
        after(20_000, () => jsonResponse(cloudModelCatalog))
      )
      mockCloudRoute(plansPath, accountPlansWith([]))

      const settled = Promise.allSettled([
        service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'initial' }),
        service['syncEntitledModels']()
      ])
      await vi.advanceTimersByTimeAsync(40_000)
      const [refresh, sync] = await settled

      expect(refresh).toMatchObject({ status: 'fulfilled', value: { outcome: 'failed' } })
      expect(sync).toMatchObject({ status: 'fulfilled', value: { entitledModelIds } })
    })

    it('gives a full refresh queued behind a failing model sync its own 30 seconds', async () => {
      const service = await createSignedInService()
      mockCloudRoute(
        '/api/v1/account',
        after(20_000, () => cloudErrorResponse(503, 'SERVICE_UNAVAILABLE')),
        after(20_000, () => jsonResponse(accountSnapshot))
      )
      mockCloudRoute(catalogPath, jsonResponse(cloudModelCatalog), jsonResponse(cloudModelCatalog))
      mockCloudRoute(plansPath, accountPlansWith([]))

      const pendingSync = service['syncEntitledModels']()
      await vi.advanceTimersByTimeAsync(0)
      expect(requestCalls('/api/v1/account')).toHaveLength(1)
      const settled = Promise.allSettled([
        pendingSync,
        service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'initial' })
      ])
      await vi.advanceTimersByTimeAsync(40_000)
      const [sync, refresh] = await settled

      expect(sync).toMatchObject({ status: 'rejected' })
      expect(refresh).toMatchObject({
        status: 'fulfilled',
        value: { outcome: 'refreshed', receipt: { plans: { freshness: 'fresh' } } }
      })
    })

    it('answers a model sync from the refresh that ran ahead of it in the queue', async () => {
      const service = await createSignedInService()
      mockCloudRoute(
        '/api/v1/account',
        after(20_000, () => jsonResponse(accountSnapshot))
      )
      mockCloudRoute(catalogPath, jsonResponse(cloudModelCatalog))
      mockCloudRoute(plansPath, accountPlansWith([]))

      const settled = Promise.allSettled([
        service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'initial' }),
        service['syncEntitledModels']()
      ])
      await vi.advanceTimersByTimeAsync(20_000)
      const [refresh, sync] = await settled

      expect(refresh).toMatchObject({ status: 'fulfilled', value: { outcome: 'refreshed' } })
      expect(sync).toMatchObject({ status: 'fulfilled', value: { entitledModelIds } })
      expect(requestCalls(catalogPath)).toHaveLength(1)
    })

    it('asks for models again when a refusal drops the snapshot while the refresh ahead is reading', async () => {
      const service = await createSignedInService()
      mockCloudRoute(
        '/api/v1/account',
        after(20_000, () => jsonResponse(accountSnapshot)),
        jsonResponse(accountSnapshot)
      )
      mockCloudRoute(catalogPath, jsonResponse(cloudModelCatalog), jsonResponse(cloudModelCatalog))
      mockCloudRoute(plansPath, accountPlansWith([]))
      mockCloudRoute('/v1/messages', cloudErrorResponse(403, 'ENTITLEMENT_INACTIVE'))

      const refresh = service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'initial' })
      await vi.advanceTimersByTimeAsync(0)
      expect(requestCalls(catalogPath)).toHaveLength(1)
      await service.authenticatedFetch('/v1/messages', { method: 'POST' })
      const settled = Promise.allSettled([refresh, service.syncEntitledModelsIfStale()])
      await vi.advanceTimersByTimeAsync(20_000)
      const [refreshed, sync] = await settled

      expect(refreshed).toMatchObject({ status: 'fulfilled', value: { outcome: 'refreshed' } })
      expect(sync).toMatchObject({ status: 'fulfilled', value: { entitledModelIds } })
      // The refresh read its catalog before the refusal, so the check cannot be answered from it.
      expect(requestCalls(catalogPath)).toHaveLength(2)
    })

    it('reads once for full refreshes that queue up before one starts', async () => {
      const service = await createSignedInService()
      const scopeId = service.getCurrentScopeId()
      mockCloudRoute(
        '/api/v1/account',
        after(20_000, () => jsonResponse(accountSnapshot)),
        jsonResponse(accountSnapshot)
      )
      mockCloudRoute(catalogPath, jsonResponse(cloudModelCatalog), jsonResponse(cloudModelCatalog))
      mockCloudRoute(plansPath, accountPlansWith([]))

      const pendingSync = service['syncEntitledModels']()
      await vi.advanceTimersByTimeAsync(0)
      const leaving = new AbortController()
      const settled = Promise.allSettled([
        pendingSync,
        service.refreshAccount({ scopeId, reason: 'notification', signal: leaving.signal }),
        service.refreshAccount({ scopeId, reason: 'initial' }),
        service.refreshAccount({ scopeId: 'previous-account', reason: 'notification' }),
        service.refreshAccount({ scopeId, reason: 'focus_refresh' })
      ])
      leaving.abort()
      await vi.advanceTimersByTimeAsync(20_000)
      const [, left, initial, stale, focus] = await settled

      expect(left).toMatchObject({ status: 'fulfilled', value: { outcome: 'aborted' } })
      expect(stale).toMatchObject({ status: 'fulfilled', value: { outcome: 'superseded' } })
      expect(initial).toMatchObject({ status: 'fulfilled', value: { outcome: 'refreshed' } })
      expect(focus).toEqual(initial)
      expect(requestCalls(plansPath)).toHaveLength(1)
    })
  })

  it('cancels model sync requests when the service stops', async () => {
    const service = await createSignedInService()
    mocks.netFetch.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    })

    const sync = service['syncEntitledModels']()
    const syncFailure = expect(sync).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(3))
    const requestSignals = mocks.netFetch.mock.calls.map(([, init]) => init.signal)

    await service._doStop()

    expect(requestSignals.every((signal) => signal?.aborted)).toBe(true)
    await syncFailure
  })

  it('does not apply a model sync that finishes after the Session is cleared', async () => {
    const service = await createSignedInService()
    const accountRequest = deferred<Response>()
    const catalogRequest = deferred<Response>()
    mockCloudRoute('/api/v1/account', accountRequest.promise)
    mockCloudRoute('/v1/models?limit=1000&catalog=full', catalogRequest.promise)
    mockCloudRoute('/v1/gateway/models', jsonResponse(gatewayCatalogOf(cloudModelCatalog)))
    mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'))
    mockCloudRoute('/api/v1/product-sessions/refresh', cloudErrorResponse(401, 'REAUTH_REQUIRED'))

    const sync = service['syncEntitledModels']()
    const syncFailure = expect(sync).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(3))
    await service.authenticatedFetch('/v1/messages', { method: 'POST' })

    accountRequest.resolve(jsonResponse(accountSnapshot))
    catalogRequest.resolve(jsonResponse(cloudModelCatalog))

    await syncFailure
    expect(mocks.modelCreate).not.toHaveBeenCalled()
    expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
  })

  it('starts a new model sync when the account changes during an older sync', async () => {
    const service = await createSignedInService()
    const oldAccountRequest = deferred<Response>()
    const oldCatalogRequest = deferred<Response>()
    mockCloudRoute('/api/v1/account', oldAccountRequest.promise)
    mockCloudRoute('/v1/models?limit=1000&catalog=full', oldCatalogRequest.promise)
    mockCloudRoute('/v1/gateway/models', jsonResponse(gatewayCatalogOf(cloudModelCatalog)))
    mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'))
    mockCloudRoute('/api/v1/product-sessions/refresh', cloudErrorResponse(401, 'REAUTH_REQUIRED'))

    const oldSync = service['syncEntitledModels']()
    const oldSyncFailure = expect(oldSync).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(3))
    await service.authenticatedFetch('/v1/messages', { method: 'POST' })

    mockAuthorizationFlow()
    mockModelSync()
    await startAuthorization(service)
    await loopbackCallback()(portalCallback())

    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(9))
    oldAccountRequest.resolve(
      jsonResponse({
        ...accountSnapshot,
        entitlements: [{ ...accountSnapshot.entitlements[0], model_ids: ['old-account-model'] }]
      })
    )
    oldCatalogRequest.resolve(jsonResponse({ data: [{ ...cloudModelCatalog.data[0], id: 'old-account-model' }] }))

    await oldSyncFailure
    const currentScope = service.getCurrentScopeId()
    const current = await service.syncEntitledModelsIfStale()
    expect(current.entitledModelIds).toEqual([
      'cherryai-subscription::deepseek-free',
      'cherryai-subscription::deepseek-go'
    ])
    expect(current.entitledModelIds).not.toContain('cherryai-subscription::old-account-model')
    expect(service.getAccountReceipt().status.scopeId).toBe(currentScope)
    expect(service.getAccountReceipt().models).toMatchObject({ freshness: 'fresh', value: current })
  })

  it('rotates an expired access token before a signed model request', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))

    try {
      const service = await createSignedInService()
      mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
      mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse({ data: [] }))
      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))

      await expect(
        service.authenticatedFetch('/v1/models?limit=1000&catalog=full', {
          headers: { 'anthropic-version': '2023-06-01' }
        })
      ).resolves.toHaveProperty('status', 200)

      const refreshHeaders = new Headers(requestCalls('/api/v1/product-sessions/refresh')[0][1].headers)
      const modelHeaders = new Headers(requestCalls('/v1/models?limit=1000&catalog=full')[0][1].headers)
      expect(refreshHeaders.has('Authorization')).toBe(false)
      expect(JSON.parse(Buffer.from(requestCalls('/api/v1/product-sessions/refresh')[0][1].body).toString())).toEqual({
        session_id: sessionId,
        refresh_token: token('G')
      })
      expect(modelHeaders.get('Authorization')).toBe(`Bearer ${token('H')}`)
    } finally {
      clock.mockRestore()
    }
  })

  it('shares one token refresh across concurrent requests in the same Session', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))

    try {
      const service = await createSignedInService()
      const pendingRefresh = deferred<Response>()
      mockCloudRoute('/api/v1/product-sessions/refresh', pendingRefresh.promise)
      mockCloudRoute('/v1/models', jsonResponse({ data: [] }), jsonResponse({ data: [] }))
      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))

      const requests = [service.authenticatedFetch('/v1/models'), service.authenticatedFetch('/v1/models')]
      await vi.waitFor(() => {
        expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
      })

      pendingRefresh.resolve(jsonResponse(refreshedTokenSet()))
      await expect(Promise.all(requests)).resolves.toHaveLength(2)

      const modelRequests = requestCalls('/v1/models')
      expect(modelRequests).toHaveLength(2)
      expect(
        modelRequests.every(([, init]) => new Headers(init.headers).get('Authorization') === `Bearer ${token('H')}`)
      ).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it('stops a cancelled request without cancelling a proactive shared refresh', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))

    try {
      const service = await createSignedInService()
      const controller = new AbortController()
      const pendingRefresh = deferred<Response>()
      mockCloudRoute('/api/v1/product-sessions/refresh', pendingRefresh.promise)
      mockCloudRoute('/v1/models', jsonResponse({ data: [] }))
      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))

      const cancelled = service.authenticatedFetch('/v1/models', { signal: controller.signal })
      const cancelledFailure = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
      const other = service.authenticatedFetch('/v1/models')
      await vi.waitFor(() => expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1))
      controller.abort()

      await cancelledFailure
      expect(requestCalls('/api/v1/product-sessions/refresh')[0][1].signal.aborted).toBe(false)
      pendingRefresh.resolve(jsonResponse(refreshedTokenSet()))

      await expect(other).resolves.toHaveProperty('status', 200)
      expect(requestCalls('/v1/models')).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })

  it.each([
    ['the transport resent the request', () => cloudErrorResponse(409, 'REQUEST_REPLAYED')],
    [
      'the connection dropped',
      () => {
        throw new TypeError('net::ERR_CONNECTION_RESET')
      }
    ],
    [
      'it timed out',
      () => {
        throw new DOMException('The operation timed out', 'TimeoutError')
      }
    ]
  ])('collects a rotation whose response was lost because %s', async (_cause, lostResponse) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))

    try {
      const service = await createSignedInService()
      mockCloudRoute('/api/v1/product-sessions/refresh', lostResponse, jsonResponse(refreshedTokenSet()))
      mockCloudRoute('/v1/models', jsonResponse({ data: [] }))
      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))

      await expect(service.authenticatedFetch('/v1/models')).resolves.toHaveProperty('status', 200)

      // The server hands the same result to the old refresh token, but only under a new request ID.
      const refreshes = requestCalls('/api/v1/product-sessions/refresh').map(([, init]) => init)
      expect(refreshes.map((init) => JSON.parse(Buffer.from(init.body).toString()).refresh_token)).toEqual([
        token('G'),
        token('G')
      ])
      expect(new Set(refreshes.map((init) => new Headers(init.headers).get('Cherry-Request-ID'))).size).toBe(2)
      expect(mocks.savedSession).toMatchObject({ refreshToken: token('I') })
    } finally {
      clock.mockRestore()
    }
  })

  it('gives up on a refresh while the server would still accept its token, and keeps the Session', async () => {
    vi.useFakeTimers()
    try {
      const service = await createSignedInService()
      const startedAt = Date.now()
      const sentAfter: number[] = []
      mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'))
      mockCloudRoute(
        '/api/v1/product-sessions/refresh',
        ...Array.from({ length: 20 }, () => () => {
          sentAfter.push(Date.now() - startedAt)
          throw new TypeError('net::ERR_CONNECTION_RESET')
        })
      )

      const failure = expect(service.authenticatedFetch('/v1/messages')).rejects.toThrow('net::ERR_CONNECTION_RESET')
      await vi.advanceTimersByTimeAsync(120_000)
      await failure

      expect(sentAfter.length).toBeGreaterThan(3)
      expect(Math.max(...sentAfter)).toBeLessThan(50_000)
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([200, 503])('bounds proactive refresh and preserves its failure (%s)', async (status) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))
    try {
      const service = await createSignedInService()
      mockCloudRoute(
        '/api/v1/product-sessions/refresh',
        status === 200 ? jsonResponse(refreshedTokenSet()) : cloudErrorResponse(503, 'SERVICE_UNAVAILABLE')
      )
      mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'))
      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))

      const response = await service.authenticatedFetch('/v1/messages')

      expect(response.status).toBe(status === 200 ? 401 : 503)
      expect(await response.json()).toMatchObject({
        error: { code: status === 200 ? 'AUTH_REQUIRED' : 'SERVICE_UNAVAILABLE' }
      })
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
      expect(requestCalls('/v1/messages')).toHaveLength(status === 200 ? 1 : 0)
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
      expect(mocks.savedSession).toMatchObject({ refreshToken: token(status === 200 ? 'I' : 'G') })
    } finally {
      clock.mockRestore()
    }
  })

  it('clears runtime state when a refreshed Session cannot be persisted', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))

    try {
      const service = await createSignedInService()
      const refreshed = vi.fn()
      service.onCredentialsRefreshed(refreshed)
      mocks.sessionReplace.mockImplementationOnce(() => {
        throw new Error('database is read-only')
      })
      mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))

      await expect(service.authenticatedFetch('/v1/models')).rejects.toThrow('database is read-only')

      expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
      expect(mocks.savedSession).toBeNull()
      expect(service.getAccessTokenRefreshAt()).toBeNull()
      expect(refreshed).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it.each([0, 1, 2, 3])('reuses credentials rotated during 401 recovery (response delay %s)', async (delay) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))
    try {
      const service = await createSignedInService()
      const unauthorized = deferred<Response>()
      const tokens = deferred<ReturnType<typeof refreshedTokenSet>>()
      const refreshed = jsonResponse(refreshedTokenSet())
      vi.spyOn(refreshed, 'json').mockReturnValue(tokens.promise)
      mockCloudRoute('/v1/messages', unauthorized.promise, jsonResponse({ result: 'recovered' }))
      mockCloudRoute('/api/v1/product-sessions/refresh', refreshed)
      mockCloudRoute('/v1/models', jsonResponse({ data: [] }))
      const first = service.authenticatedFetch('/v1/messages', { method: 'POST' })
      await vi.waitFor(() => expect(requestCalls('/v1/messages')).toHaveLength(1))
      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))
      const second = service.authenticatedFetch('/v1/models')
      await vi.waitFor(() => expect(refreshed.json).toHaveBeenCalled())
      unauthorized.resolve(cloudErrorResponse(401, 'AUTH_REQUIRED'))
      for (let i = 0; i < delay; i += 1) await Promise.resolve()
      tokens.resolve(refreshedTokenSet())
      expect(await (await first).json()).toEqual({ result: 'recovered' })
      expect((await second).status).toBe(200)
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
      expect(new Headers(requestCalls('/v1/messages')[1][1].headers).get('Authorization')).toBe(`Bearer ${token('H')}`)
    } finally {
      clock.mockRestore()
    }
  })

  it('observes recovery rejection when session expiry synchronously cancels model sync', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0)
    try {
      const service = await createSignedInService()
      const unauthorized = deferred<Response>()
      mockCloudRoute('/api/v1/account', unauthorized.promise)
      mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse({ data: [] }))
      clock.mockReturnValue(Date.parse('2030-01-02T03:02:00Z'))
      elapsed.mockReturnValue(120_000)
      const sync = service.syncEntitledModelsIfStale()
      const cancelled = expect(sync).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => expect(requestCalls('/api/v1/account')).toHaveLength(1))
      clock.mockReturnValue(Date.parse('2030-02-02T03:00:00Z'))
      unauthorized.resolve(cloudErrorResponse(401, 'AUTH_REQUIRED'))
      await cancelled
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-out' })
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(0)
    } finally {
      clock.mockRestore()
      elapsed.mockRestore()
    }
  })

  it('reuses a refreshed token when an older request returns AUTH_REQUIRED afterward', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))

    try {
      const service = await createSignedInService()
      const pendingOldRequest = deferred<Response>()
      mockCloudRoute('/v1/messages', pendingOldRequest.promise, jsonResponse({ type: 'message' }))
      mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
      mockCloudRoute('/v1/models', jsonResponse({ data: [] }))
      const oldRequest = service.authenticatedFetch('/v1/messages', { method: 'POST' })
      await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(1))

      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))
      await expect(service.authenticatedFetch('/v1/models')).resolves.toHaveProperty('status', 200)
      pendingOldRequest.resolve(cloudErrorResponse(401, 'AUTH_REQUIRED'))
      await expect(oldRequest).resolves.toHaveProperty('status', 200)

      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
      expect(mocks.savedSession).toMatchObject({ refreshToken: token('I') })
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
      expect(new Headers(requestCalls('/v1/messages')[1][1].headers).get('Authorization')).toBe(`Bearer ${token('H')}`)
      expect(new Headers(requestCalls('/v1/models')[0][1].headers).get('Authorization')).toBe(`Bearer ${token('H')}`)
    } finally {
      clock.mockRestore()
    }
  })

  it('shares an in-flight refresh before retrying a 401', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))

    try {
      const service = await createSignedInService()
      const pendingOldRequest = deferred<Response>()
      const pendingRefresh = deferred<Response>()
      mockCloudRoute('/v1/messages', pendingOldRequest.promise, jsonResponse({ type: 'message' }))
      mockCloudRoute('/api/v1/product-sessions/refresh', pendingRefresh.promise)
      mockCloudRoute('/v1/models', jsonResponse({ data: [] }))
      const oldRequest = service.authenticatedFetch('/v1/messages', { method: 'POST' })
      await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(1))

      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))
      const refreshingRequest = service.authenticatedFetch('/v1/models')
      await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(2))

      pendingOldRequest.resolve(cloudErrorResponse(401, 'AUTH_REQUIRED'))
      pendingRefresh.resolve(jsonResponse(refreshedTokenSet()))
      await expect(Promise.all([oldRequest, refreshingRequest])).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({ status: 200 }), expect.objectContaining({ status: 200 })])
      )

      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    } finally {
      clock.mockRestore()
    }
  })

  describe('quota refusals', () => {
    const withUsage = (used: number, reserved = 0) => ({
      ...accountSnapshot,
      quota_pools: [
        {
          model_ids: ['deepseek-go'],
          windows: [
            {
              limit_units: 100,
              used_units: used,
              active_reserved_units: reserved,
              remaining_units: Math.max(100 - used - reserved, 0)
            }
          ]
        }
      ]
    })
    const exhaustedModelIds = (service: CherryCloudService) => {
      const { models } = service.getAccountReceipt()
      return models.freshness === 'fresh' ? models.value.quotaExhaustedModelIds : undefined
    }
    const refuse = async (service: CherryCloudService, account: ReturnType<typeof withUsage>) => {
      mockCloudRoute('/v1/messages', cloudErrorResponse(429, 'QUOTA_EXHAUSTED'))
      mockModelSync(account)
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))
      const response = await service.authenticatedFetch('/v1/messages', { method: 'POST', body: '{}' })
      expect(response.status).toBe(429)
      await vi.waitFor(() => expect(service.getAccountReceipt().reason).toBe('quota_refusal'))
    }

    it('returns the refusal without waiting for the account refresh it starts', async () => {
      const service = await createSignedInService()
      const stalled = new Promise<Response>(() => undefined)
      mockCloudRoute('/v1/messages', cloudErrorResponse(429, 'QUOTA_EXHAUSTED'))
      mockCloudRoute('/api/v1/account', stalled)
      mockCloudRoute('/v1/models?limit=1000', stalled)
      mockCloudRoute('/api/v1/account/plans', stalled)

      const response = await Promise.race([
        service.authenticatedFetch('/v1/messages', { method: 'POST', body: '{}' }),
        new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 1_000))
      ])

      expect(response).not.toBe('waited')
      expect((response as Response).status).toBe(429)
      await vi.waitFor(() => expect(requestCalls('/api/v1/account/plans')).toHaveLength(1))
    })

    it('keeps a refused model usable while in-flight reservations take the rest of the pool', async () => {
      const service = await createSignedInService()

      await refuse(service, withUsage(60, 40))

      expect(exhaustedModelIds(service)).toEqual([])
    })

    it('locks a pool only once settled usage reaches its limit, and releases it when usage resets', async () => {
      const service = await createSignedInService()

      await refuse(service, withUsage(100))
      expect(exhaustedModelIds(service)).toEqual(['cherryai-subscription::deepseek-go'])

      mockModelSync(withUsage(0))
      expect((await service['syncEntitledModels']()).quotaExhaustedModelIds).toEqual([])
    })

    it('shares one account refresh between concurrent refusals', async () => {
      const service = await createSignedInService()
      const refusal = () => cloudErrorResponse(429, 'QUOTA_EXHAUSTED')
      mockCloudRoute('/v1/messages', refusal(), refusal())
      mockModelSync(withUsage(10))
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))

      const responses = await Promise.all(
        [1, 2].map(() => service.authenticatedFetch('/v1/messages', { method: 'POST', body: '{}' }))
      )

      expect(responses.map((response) => response.status)).toEqual([429, 429])
      await vi.waitFor(() => expect(service.getAccountReceipt().reason).toBe('quota_refusal'))
      expect(requestCalls('/api/v1/account/plans')).toHaveLength(1)
    })

    it('refreshes after a refusal that arrives on the replayed request', async () => {
      const service = await createSignedInService()
      mockCloudRoute(
        '/v1/messages',
        cloudErrorResponse(409, 'REQUEST_REPLAYED'),
        cloudErrorResponse(429, 'QUOTA_EXHAUSTED')
      )
      mockModelSync(withUsage(100))
      mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))

      const response = await service.authenticatedFetch('/v1/messages', { method: 'POST', body: '{}' })

      expect(response.status).toBe(429)
      await vi.waitFor(() => expect(exhaustedModelIds(service)).toEqual(['cherryai-subscription::deepseek-go']))
    })

    it('does not refresh the account for a refusal outside model requests', async () => {
      const service = await createSignedInService()
      mockCloudRoute('/v1/models', cloudErrorResponse(429, 'QUOTA_EXHAUSTED'))

      const response = await service.authenticatedFetch('/v1/models')
      await new Promise((resolve) => setTimeout(resolve, 10))

      expect(response.status).toBe(429)
      expect(requestCalls('/api/v1/account')).toHaveLength(0)
    })

    // The server's `is_default` free model: standalone, with a request-count pool the account snapshot never lists.
    describe('standalone default model', () => {
      const freeDefault = 'cherryai-subscription::free-default'
      const standaloneCatalog = {
        data: [
          {
            ...cloudModelCatalog.data[1],
            id: 'free-default',
            display_name: 'Free Default',
            standalone: true,
            requires_login: true,
            is_default: true
          },
          cloudModelCatalog.data[1]
        ]
      }
      const unsubscribed = (quotaPools: unknown[] = []) => ({
        ...accountSnapshot,
        entitlements: accountSnapshot.entitlements.filter((entitlement) => entitlement.is_free),
        quota_pools: quotaPools
      })
      const quotaRefusal = (retryAfter: string | null) => {
        const response = cloudErrorResponse(429, 'QUOTA_EXHAUSTED')
        if (retryAfter !== null) response.headers.set('Retry-After', retryAfter)
        return response
      }
      const modelBody = (model: string) => JSON.stringify({ model, messages: [], max_tokens: 8 })
      const signedInWithCatalog = async () => {
        const service = await createSignedInService()
        mockModelSync(unsubscribed(), standaloneCatalog)
        const synced = await service['syncEntitledModels']()
        expect(synced).toMatchObject({ defaultModelId: freeDefault, quotaExhaustedModelIds: [] })
        expect(synced.freeModelIds).toContain(freeDefault)
        return service
      }
      const stallAccountRefresh = () => {
        const stalled = new Promise<Response>(() => undefined)
        mockCloudRoute('/api/v1/account', stalled)
        mockCloudRoute('/v1/models?limit=1000&catalog=full', stalled)
        mockCloudRoute('/api/v1/account/plans', stalled)
      }
      const exhaustedModelIds = (service: CherryCloudService) => {
        const { models } = service.getAccountReceipt()
        return models.freshness === 'fresh' ? models.value.quotaExhaustedModelIds : undefined
      }

      it.each(['/v1/messages', '/v1/chat/completions'])(
        'reports a refused %s request as exhausted before the account refresh answers',
        async (path) => {
          const service = await signedInWithCatalog()
          mockCloudRoute(path, quotaRefusal('3600'))
          stallAccountRefresh()

          const response = await service.modelFetch(path, { method: 'POST', body: modelBody('free-default') })

          expect(response.status).toBe(429)
          expect(exhaustedModelIds(service)).toEqual([freeDefault])
          expect(mocks.broadcast).toHaveBeenLastCalledWith(
            'cherry_cloud.account_changed',
            expect.objectContaining({ reason: 'quota_refusal' })
          )
        }
      )

      it('keeps the model exhausted through later syncs until Retry-After passes, then republishes', async () => {
        vi.useFakeTimers()
        try {
          vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
          const service = await signedInWithCatalog()
          mockCloudRoute('/v1/messages', quotaRefusal('3600'))
          mockModelSync(unsubscribed(), standaloneCatalog)
          mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))

          await service.modelFetch('/v1/messages', { method: 'POST', body: modelBody('free-default') })
          await vi.waitFor(() => expect(service.getAccountReceipt().plans.freshness).toBe('fresh'))
          expect(exhaustedModelIds(service)).toEqual([freeDefault])

          mockModelSync(unsubscribed(), standaloneCatalog)
          expect((await service['syncEntitledModels']()).quotaExhaustedModelIds).toEqual([freeDefault])

          await vi.advanceTimersByTimeAsync(3_600_000)
          expect(exhaustedModelIds(service)).toEqual([])
        } finally {
          vi.useRealTimers()
        }
      })

      it.each([
        ['is missing', null],
        ['is not a number of seconds', 'Wed, 21 Oct 2030 07:28:00 GMT']
      ])('holds the model for a minute when Retry-After %s', async (_case, retryAfter) => {
        vi.useFakeTimers()
        try {
          const service = await signedInWithCatalog()
          mockCloudRoute('/v1/messages', quotaRefusal(retryAfter))
          stallAccountRefresh()

          await service.modelFetch('/v1/messages', { method: 'POST', body: modelBody('free-default') })
          await vi.advanceTimersByTimeAsync(59_000)
          expect(exhaustedModelIds(service)).toEqual([freeDefault])

          await vi.advanceTimersByTimeAsync(1_000)
          expect(exhaustedModelIds(service)).toEqual([])
        } finally {
          vi.useRealTimers()
        }
      })

      it('leaves an is_default model served by a free plan pool to the account snapshot', async () => {
        const service = await createSignedInService()
        const planCatalog = {
          data: standaloneCatalog.data.map((model) => ({ ...model, standalone: false }))
        }
        const freePlan = (used: number) => ({
          ...accountSnapshot,
          entitlements: [{ ...accountSnapshot.entitlements[0], model_ids: ['free-default'] }],
          quota_pools: [
            {
              model_ids: ['free-default'],
              windows: [{ limit_units: 100, used_units: used, active_reserved_units: 0, remaining_units: 100 - used }]
            }
          ]
        })
        mockModelSync(freePlan(10), planCatalog)
        expect(await service['syncEntitledModels']()).toMatchObject({
          defaultModelId: freeDefault,
          freeModelIds: [freeDefault]
        })
        const account = deferred<Response>()
        mockCloudRoute('/v1/messages', quotaRefusal('3600'))
        mockCloudRoute('/api/v1/account', account.promise)
        mockCloudRoute('/v1/models?limit=1000&catalog=full', jsonResponse(planCatalog))
        mockCloudRoute('/api/v1/account/plans', accountPlansWith([]))

        await service.modelFetch('/v1/messages', { method: 'POST', body: modelBody('free-default') })
        expect(exhaustedModelIds(service)).toEqual([])
        account.resolve(jsonResponse(freePlan(10)))
        await vi.waitFor(() => expect(service.getAccountReceipt().plans.freshness).toBe('fresh'))

        expect(exhaustedModelIds(service)).toEqual([])
        mockModelSync(freePlan(100), planCatalog)
        expect((await service['syncEntitledModels']()).quotaExhaustedModelIds).toEqual([freeDefault])
      })

      it('forgets the refusal when the user signs out', async () => {
        const service = await signedInWithCatalog()
        mockCloudRoute('/v1/messages', quotaRefusal('3600'))
        stallAccountRefresh()
        await service.modelFetch('/v1/messages', { method: 'POST', body: modelBody('free-default') })
        expect(exhaustedModelIds(service)).toEqual([freeDefault])
        await vi.waitFor(() => expect(requestCalls('/api/v1/account/plans')).toHaveLength(1))

        mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
        await service.revokeCurrentSession()
        mockAuthorizationFlow()
        mockModelSync(unsubscribed(), standaloneCatalog)
        await startAuthorization(service)
        await loopbackCallback()(portalCallback())

        expect((await service['syncEntitledModels']()).quotaExhaustedModelIds).toEqual([])
      })

      it('still marks a large gzipped standalone model request refused on 429', async () => {
        const service = await signedInWithCatalog()
        const body = JSON.stringify({
          model: 'free-default',
          messages: [{ role: 'user', content: 'quota check '.repeat(150) }]
        })
        mockCloudRoute('/v1/messages', quotaRefusal('3600'))
        stallAccountRefresh()

        await service.modelFetch('/v1/messages', { method: 'POST', body })

        const [[, init]] = requestCalls('/v1/messages')
        expect(new Headers(init.headers).get('Content-Encoding')).toBe('gzip')
        expect(exhaustedModelIds(service)).toEqual([freeDefault])
      })
    })
  })

  describe('model request gzip compression', () => {
    const verifyDeviceSignature = (
      publicKeyBase64Url: string,
      method: string,
      requestTarget: string,
      headers: Headers,
      wireBody: Uint8Array
    ) => {
      const bodyHash = createHash('sha256').update(wireBody).digest('hex')
      expect(headers.get('Cherry-Body-SHA256')).toBe(bodyHash)
      const canonical = [
        'cherry-device-signature-v2',
        method.toUpperCase(),
        requestTarget,
        headers.get('Cherry-Timestamp') ?? '',
        headers.get('Cherry-Request-ID') ?? '',
        bodyHash,
        headers.get('Idempotency-Key') ?? '',
        headers.get('Cherry-Machine-Code') ?? ''
      ].join('\n')
      const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex')
      const key = createPublicKey({
        key: Buffer.concat([spkiPrefix, Buffer.from(publicKeyBase64Url, 'base64url')]),
        format: 'der',
        type: 'spki'
      })
      return verify(
        null,
        Buffer.from(canonical, 'utf8'),
        key,
        Buffer.from(headers.get('Cherry-Signature') ?? '', 'base64url')
      )
    }

    it.each(['/v1/messages', '/v1/chat/completions'])(
      'gzips large signed POST %s bodies and signs the compressed wire bytes',
      async (path) => {
        const service = await createSignedInService()
        const payload = {
          model: 'claude-sonnet',
          messages: [{ role: 'user', content: 'hello cherry cloud '.repeat(120) }]
        }
        const body = JSON.stringify(payload)
        mockCloudRoute(path, jsonResponse({ id: 'ok' }))

        const response = await service.modelFetch(path, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body, 'utf8')),
            'Content-Encoding': 'br'
          },
          body
        })

        expect(response.status).toBe(200)
        const [[, init]] = requestCalls(path)
        const headers = new Headers(init.headers)
        expect(headers.get('Content-Encoding')).toBe('gzip')
        expect(headers.get('Content-Length')).toBeNull()
        const wireBody = init.body as Uint8Array
        expect(wireBody).toBeInstanceOf(Uint8Array)
        expect(Buffer.from(gunzipSync(wireBody)).toString('utf8')).toBe(body)
        expect(verifyDeviceSignature(mocks.savedDevice!.publicKey, 'POST', path, headers, wireBody)).toBe(true)
      }
    )

    it('does not compress non-model signed POST routes', async () => {
      const service = await createSignedInService()
      const body = JSON.stringify({ pad: 'a'.repeat(2048) })
      mockCloudRoute('/api/v1/amd/desktop/entry', jsonResponse({ ok: true }))

      const response = await service.authenticatedFetch('/api/v1/amd/desktop/entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      })

      expect(response.status).toBe(200)
      const [[, init]] = requestCalls('/api/v1/amd/desktop/entry')
      const headers = new Headers(init.headers)
      expect(headers.get('Content-Encoding')).toBeNull()
      const wireBody = init.body as Uint8Array
      expect(Buffer.from(wireBody).toString('utf8')).toBe(body)
      expect(
        verifyDeviceSignature(mocks.savedDevice!.publicKey, 'POST', '/api/v1/amd/desktop/entry', headers, wireBody)
      ).toBe(true)
    })

    it('gzips large guest model POST bodies and computes HMAC over the compressed wire bytes', async () => {
      const service = await createService()
      const body = JSON.stringify({
        model: 'guest-model',
        messages: [{ role: 'user', content: 'guest payload '.repeat(150) }]
      })
      mockCloudRoute('/v1/chat/completions', jsonResponse({ id: 'done' }))

      const response = await service.modelFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body, 'utf8')) },
        body
      })

      expect(response.status).toBe(200)
      const [[, init]] = requestCalls('/v1/chat/completions')
      const headers = new Headers(init.headers)
      const timestamp = headers.get('X-Timestamp')
      expect(headers.get('Content-Encoding')).toBe('gzip')
      expect(headers.get('Content-Length')).toBeNull()
      const wireBody = init.body as Uint8Array
      expect(wireBody).toBeInstanceOf(Uint8Array)
      expect(Buffer.from(gunzipSync(wireBody)).toString('utf8')).toBe(body)
      expect(headers.get('X-Signature')).toBe(
        createHmac('sha256', 'cloud-login-test-secret')
          .update(`POST\n/v1/chat/completions\n\ncherry-studio\n${timestamp}\n`)
          .update(wireBody)
          .digest('hex')
      )
    })

    it('sends guest model POST bodies above 4 MiB uncompressed', async () => {
      const service = await createService()
      const padLength = 4 * 1024 * 1024 + 1
      const body = JSON.stringify({ model: 'guest-model', pad: 'a'.repeat(padLength) })
      mockCloudRoute('/v1/chat/completions', jsonResponse({ id: 'done' }))

      const response = await service.modelFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      })

      expect(response.status).toBe(200)
      const [[, init]] = requestCalls('/v1/chat/completions')
      const headers = new Headers(init.headers)
      const timestamp = headers.get('X-Timestamp')
      expect(headers.get('Content-Encoding')).toBeNull()
      expect(init.body).toBe(body)
      expect(headers.get('X-Signature')).toBe(
        createHmac('sha256', 'cloud-login-test-secret')
          .update(`POST\n/v1/chat/completions\n\ncherry-studio\n${timestamp}\n${body}`)
          .digest('hex')
      )
    })

    it('aborts signed inference dispatch when local sign-out happens during async gzip', async () => {
      const service = await createSignedInService()
      // Prime cached machine code so signedFetch reaches async compression directly.
      mockCloudRoute(
        '/api/v1/amd/desktop/status',
        jsonResponse({ status: 'existing_account', action: 'login', activated: false, registration_enabled: false })
      )
      await service.getAmdStatus()
      mocks.netFetch.mockClear()

      const compressionStarted = deferred<void>()
      const compression = deferred<Uint8Array<ArrayBuffer> | null>()
      mocks.tryGzipJsonBodyOverride = () => {
        compressionStarted.resolve()
        return compression.promise
      }
      const body = JSON.stringify({
        model: 'claude-sonnet',
        messages: [{ role: 'user', content: 'signout '.repeat(200) }]
      })

      const pendingRequest = service.modelFetch('/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      })
      await compressionStarted.promise

      mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
      await service.revokeCurrentSession()
      await vi.waitFor(() => expect(requestCalls('/api/v1/product-sessions/current')).toHaveLength(1))

      const gzipped = gzipSync(Buffer.from(body, 'utf8'))
      const payload = new Uint8Array(gzipped.byteLength)
      payload.set(gzipped)
      compression.resolve(payload)

      const response = await pendingRequest
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: { type: 'authentication_error' } })
      expect(requestCalls('/v1/messages')).toHaveLength(0)
    })
  })

  it('adds an idempotency key to signed Anthropic message requests', async () => {
    const service = await createSignedInService()
    mockCloudRoute('/v1/messages', jsonResponse({ type: 'message' }))

    await service.authenticatedFetch('/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: '{"model":"deepseek-free","messages":[],"max_tokens":8}'
    })

    const init = requestCalls('/v1/messages')[0][1]
    const headers = new Headers(init.headers)
    expect(headers.get('Idempotency-Key')).toMatch(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
    expect(headers.get('Cherry-Body-SHA256')).toBe('f24394a04116608ee41330b7fd6511ff8e44f65e29f6cfc44bb7c8393de7e5ea')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeUndefined()
  })

  it('adds an idempotency key to signed OpenAI chat completion requests', async () => {
    const service = await createSignedInService()
    mockCloudRoute('/v1/chat/completions', jsonResponse({ object: 'chat.completion' }))

    await service.authenticatedFetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"model":"deepseek-go","messages":[]}'
    })

    const init = requestCalls('/v1/chat/completions')[0][1]
    const headers = new Headers(init.headers)
    expect(headers.get('Idempotency-Key')).toMatch(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
    expect(headers.get('Cherry-Signature')).toMatch(/^[A-Za-z0-9_-]{86}$/)
  })

  it('clears the local login before waiting for remote Product Session revocation', async () => {
    const service = await createSignedInService()
    const pendingRevoke = deferred<Response>()
    mockCloudRoute('/api/v1/product-sessions/current', pendingRevoke.promise)

    const revoke = service.revokeCurrentSession()
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(1))

    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.savedSession).toBeNull()

    const [url, init] = requestCalls('/api/v1/product-sessions/current')[0]
    const headers = new Headers(init.headers)
    expect(url).toBe('https://cloud.cherryai.com/api/v1/product-sessions/current')
    expect(init.method).toBe('DELETE')
    expect(headers.get('Authorization')).toBe(`Bearer ${token('F')}`)
    expect(headers.get('Cherry-Device-ID')).toBe(deviceId)
    expect(headers.get('Cherry-Signature')).toMatch(/^[A-Za-z0-9_-]{86}$/)

    await expect(revoke).resolves.toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    pendingRevoke.resolve(new Response(null, { status: 204 }))
  })

  it('does not let an older logout response clear a newer Session', async () => {
    const service = await createSignedInService()
    const pendingRevoke = deferred<Response>()
    mockCloudRoute('/api/v1/product-sessions/current', pendingRevoke.promise)

    await expect(service.revokeCurrentSession()).resolves.toMatchObject({
      phase: 'signed-out',
      accountId: null,
      displayName: null
    })

    mockAuthorizationFlow()
    mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })
    await startAuthorization(service)
    await loopbackCallback()(portalCallback())
    pendingRevoke.resolve(new Response(null, { status: 204 }))
    await pendingRevoke.promise

    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    expect(mocks.savedSession).not.toBeNull()
  })

  it.each([
    ['REAUTH_REQUIRED', 'notification.cherry_cloud.signed_out_title'],
    ['SESSION_EXPIRED', 'notification.cherry_cloud.session_expired_title']
  ])('tells the user why the server ended the session (%s)', async (code, title) => {
    const service = await createSignedInService()
    const publish = vi.mocked(application.get('NotificationService').publish)
    publish.mockClear()
    mockCloudRoute('/v1/messages', cloudErrorResponse(401, code))

    await service.authenticatedFetch('/v1/messages', { method: 'POST', body: '{"model":"deepseek-go","messages":[]}' })

    expect((await service.getStatus()).phase).toBe('signed-out')
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ category: 'usage', title }))
  })

  it('tells the user when the sign-in expires while the app is running', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      const service = await createSignedInService()
      const publish = vi.mocked(application.get('NotificationService').publish)
      publish.mockClear()

      await vi.advanceTimersByTimeAsync(31 * 24 * 60 * 60 * 1000)

      expect((await service.getStatus()).phase).toBe('signed-out')
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'notification.cherry_cloud.session_expired_title' })
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells the user at startup when the sign-in expired while the app was closed', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      const service = await createSignedInService()
      await service._doStop()
      const publish = vi.mocked(application.get('NotificationService').publish)
      publish.mockClear()
      vi.setSystemTime(new Date('2030-02-02T00:00:00Z'))

      CherryCloudService.resetInstances()
      const restarted = await createService()

      expect((await restarted.getStatus()).phase).toBe('signed-out')
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'notification.cherry_cloud.session_expired_title' })
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not tell the user about a sign-out they asked for', async () => {
    const service = await createSignedInService()
    const publish = vi.mocked(application.get('NotificationService').publish)
    publish.mockClear()
    mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))

    await service.revokeCurrentSession()

    expect((await service.getStatus()).phase).toBe('signed-out')
    expect(publish).not.toHaveBeenCalled()
  })

  it('signs out and tells the user when the server reports the account disabled', async () => {
    const service = await createSignedInService()
    const publish = vi.mocked(application.get('NotificationService').publish)
    publish.mockClear()
    mockCloudRoute('/v1/messages', cloudErrorResponse(403, 'ACCOUNT_DISABLED'))

    await service.authenticatedFetch('/v1/messages', { method: 'POST', body: '{"model":"deepseek-go","messages":[]}' })

    expect((await service.getStatus()).phase).toBe('signed-out')
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'cherry-cloud-account',
        title: 'notification.cherry_cloud.account_disabled_title',
        message: 'notification.cherry_cloud.account_disabled_message'
      })
    )
  })

  it.each([401, 503])('clears the local login when remote revocation returns %s', async (status) => {
    const service = await createSignedInService()
    mockCloudRoute('/api/v1/product-sessions/current', jsonResponse({ type: 'error' }, status))

    await expect(service.revokeCurrentSession()).resolves.toMatchObject({
      phase: 'signed-out',
      accountId: null,
      displayName: null
    })
    expect(mocks.savedSession).toBeNull()
  })

  it('times out remote Product Session revocation and clears the local login', async () => {
    const service = await createSignedInService()
    const timeoutController = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeoutController.signal)
    mockCloudRoute('/api/v1/product-sessions/current', () =>
      Promise.reject(new DOMException('The operation timed out', 'TimeoutError'))
    )

    try {
      await expect(service.revokeCurrentSession()).resolves.toMatchObject({
        phase: 'signed-out',
        accountId: null,
        displayName: null
      })
      expect(timeout).toHaveBeenCalledWith(30_000)
      expect(requestCalls('/api/v1/product-sessions/current')[0][1].signal).toBe(timeoutController.signal)
      expect(mocks.savedSession).toBeNull()
    } finally {
      timeout.mockRestore()
    }
  })

  it('clears the Product Session when the retry explicitly requires reauthentication', async () => {
    const service = await createSignedInService()
    mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'), cloudErrorResponse(401, 'REAUTH_REQUIRED'))
    mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))

    await expect(service.authenticatedFetch('/v1/messages', { method: 'POST' })).resolves.toHaveProperty('status', 401)

    expect(requestCalls('/v1/messages')).toHaveLength(2)
    expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
    expect(mocks.savedSession).toBeNull()
  })

  it('refreshes and retries once when Cloud API rejects an otherwise valid access token', async () => {
    const service = await createSignedInService()
    mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'), jsonResponse({ type: 'message' }))
    mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))

    await expect(service.authenticatedFetch('/v1/messages', { method: 'POST' })).resolves.toHaveProperty('status', 200)

    expect(requestCalls('/v1/messages')).toHaveLength(2)
    expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
    expect(new Headers(requestCalls('/v1/messages')[0][1].headers).get('Authorization')).toBe(`Bearer ${token('F')}`)
    expect(new Headers(requestCalls('/v1/messages')[1][1].headers).get('Authorization')).toBe(`Bearer ${token('H')}`)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it('emits once after persisting and replacing credentials without a status change', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))
    try {
      const service = await createSignedInService()
      const status = await service.getStatus()
      const statusChanged = vi.fn()
      service.onStatusChanged(statusChanged)
      const observed = vi.fn(() => ({
        deadline: service.getAccessTokenRefreshAt(),
        refreshToken: mocks.savedSession?.refreshToken
      }))
      service.onCredentialsRefreshed(observed)
      expect(service.getAccessTokenRefreshAt()).toBe(Date.parse('2030-01-02T03:09:00Z'))

      clock.mockReturnValue(Date.parse('2030-01-02T03:01:00Z'))
      const pending = deferred<Response>()
      mockCloudRoute('/api/v1/product-sessions/refresh', pending.promise)
      mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'), jsonResponse({}))
      const rotation = service.authenticatedFetch('/v1/messages', { method: 'POST' })
      await vi.waitFor(() => expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1))
      expect(observed).not.toHaveBeenCalled()

      pending.resolve(jsonResponse(refreshedTokenSet()))
      await expect(rotation).resolves.toHaveProperty('status', 200)
      expect(observed).toHaveBeenCalledOnce()
      expect(observed).toHaveReturnedWith({
        deadline: Date.parse('2030-01-02T03:10:00Z'),
        refreshToken: token('I')
      })
      expect(statusChanged).not.toHaveBeenCalled()
      expect(mocks.broadcast).not.toHaveBeenCalled()
      expect(await service.getStatus()).toEqual(status)
    } finally {
      clock.mockRestore()
    }
  })

  it('emits no rotation on sign-out or when a pending refresh is superseded', async () => {
    const service = await createSignedInService()
    const refreshed = vi.fn()
    service.onCredentialsRefreshed(refreshed)
    const pending = deferred<Response>()
    mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'))
    mockCloudRoute('/api/v1/product-sessions/refresh', pending.promise)
    mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
    const request = service.authenticatedFetch('/v1/messages', { method: 'POST' })
    const superseded = expect(request).rejects.toThrow('Cherry Cloud session changed while refresh was in progress')
    await vi.waitFor(() => expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1))

    await expect(service.revokeCurrentSession()).resolves.toHaveProperty('phase', 'signed-out')
    expect(service.getAccessTokenRefreshAt()).toBeNull()
    expect(refreshed).not.toHaveBeenCalled()

    pending.resolve(jsonResponse(refreshedTokenSet()))
    await superseded
    expect(service.getAccessTokenRefreshAt()).toBeNull()
    expect(refreshed).not.toHaveBeenCalled()
  })

  it.each([
    [503, 'SERVICE_UNAVAILABLE'],
    [429, 'RATE_LIMITED'],
    [401, 'UNKNOWN_ERROR']
  ])('keeps credentials and returns the refresh failure (%s %s) to every waiting request', async (status, code) => {
    const service = await createSignedInService()
    const refreshed = vi.fn()
    service.onCredentialsRefreshed(refreshed)
    const refreshAt = service.getAccessTokenRefreshAt()
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const savedSession = structuredClone(mocks.savedSession)
    const pendingRefresh = deferred<Response>()
    mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'), cloudErrorResponse(401, 'AUTH_REQUIRED'))
    mockCloudRoute('/api/v1/product-sessions/refresh', pendingRefresh.promise)

    const requests = [service.authenticatedFetch('/v1/messages'), service.authenticatedFetch('/v1/messages')]
    await vi.waitFor(() => expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1))
    const failure = cloudErrorResponse(status, code)
    failure.headers.set('Retry-After', '30')
    pendingRefresh.resolve(failure)
    for (const response of await Promise.all(requests)) {
      expect(response.status).toBe(status)
      expect(response.headers.get('Retry-After')).toBe('30')
      expect(await response.json()).toMatchObject({ error: { code } })
    }

    expect(requestCalls('/v1/messages')).toHaveLength(2)
    expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    expect(mocks.savedSession).toEqual(savedSession)
    expect(service.getAccessTokenRefreshAt()).toBe(refreshAt)
    expect(refreshed).not.toHaveBeenCalled()
    mockCloudRoute('/v1/messages', jsonResponse({ type: 'message' }))
    await expect(service.authenticatedFetch('/v1/messages')).resolves.toHaveProperty('status', 200)
  })

  it.each([new TypeError('Network unavailable'), new DOMException('Timed out', 'TimeoutError')])(
    'keeps credentials and fails at once when a refresh finds the device offline: %s',
    async (error) => {
      mocks.isOnline.mockReturnValueOnce(false)
      const service = await createSignedInService()
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      const savedSession = structuredClone(mocks.savedSession)
      mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'))
      mockCloudRoute('/api/v1/product-sessions/refresh', () => {
        throw error
      })

      await expect(service.authenticatedFetch('/v1/messages')).rejects.toBe(error)

      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
      expect(mocks.savedSession).toEqual(savedSession)
      expect(requestCalls('/v1/messages')).toHaveLength(1)
      mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'), jsonResponse({ type: 'message' }))
      mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
      await expect(service.authenticatedFetch('/v1/messages')).resolves.toHaveProperty('status', 200)
    }
  )

  it.each([undefined, 'UNKNOWN_ERROR'])(
    'does not treat an upstream or unknown 401 (%s) as a Cloud login failure',
    async (code) => {
      const service = await createSignedInService()
      const failure = code ? cloudErrorResponse(401, code) : jsonResponse({ error: { code: 'REAUTH_REQUIRED' } }, 401)
      mockCloudRoute('/v1/messages', failure)

      const response = await service.authenticatedFetch('/v1/messages')

      expect(response).toBe(failure)
      expect(await response.json()).toHaveProperty('error.code')
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(0)
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    }
  )

  it.each(['SESSION_EXPIRED', 'REAUTH_REQUIRED'])(
    'clears an explicitly invalid session (%s) without refreshing',
    async (code) => {
      const service = await createSignedInService()
      mockCloudRoute('/v1/messages', cloudErrorResponse(401, code))

      const response = await service.authenticatedFetch('/v1/messages')

      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: { code } })
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(0)
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
      expect(mocks.savedSession).toBeNull()
    }
  )

  it.each(['AUTH_REQUIRED', 'SESSION_EXPIRED', 'REAUTH_REQUIRED'])(
    'clears credentials when refresh explicitly rejects them (%s)',
    async (code) => {
      const service = await createSignedInService()
      mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'))
      mockCloudRoute('/api/v1/product-sessions/refresh', cloudErrorResponse(401, code))

      const response = await service.authenticatedFetch('/v1/messages')

      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: { code } })
      expect(requestCalls('/v1/messages')).toHaveLength(1)
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
      expect(mocks.savedSession).toBeNull()
    }
  )

  it.each(['/v1/messages', '/v1/chat/completions'])(
    're-signs a replay once with the same token, body and business key for %s',
    async (path) => {
      const service = await createSignedInService()
      mockCloudRoute(path, cloudErrorResponse(409, 'REQUEST_REPLAYED'), jsonResponse({ result: 'ok' }))
      const body = '{"model":"deepseek-free","messages":[],"max_tokens":8}'
      const response = await service.authenticatedFetch(path, { method: 'POST', body })

      expect(await response.json()).toEqual({ result: 'ok' })
      const requests = requestCalls(path)
      expect(requests).toHaveLength(2)
      const [first, second] = requests.map(([, init]) => new Headers(init.headers))
      expect(first.get('Idempotency-Key')).toBeTruthy()
      for (const name of ['Authorization', 'Idempotency-Key', 'Cherry-Body-SHA256']) {
        expect(second.get(name)).toBe(first.get(name))
      }
      expect(second.get('Cherry-Request-ID')).not.toBe(first.get('Cherry-Request-ID'))
      expect(second.get('Cherry-Signature')).not.toBe(first.get('Cherry-Signature'))
      expect(requests.map(([, init]) => Buffer.from(init.body).toString())).toEqual([body, body])
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(0)
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    }
  )

  it('re-signs a replay with the refreshed token when another request refreshes first', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-01-02T03:00:00Z'))

    try {
      const service = await createSignedInService()
      const pendingOldRequest = deferred<Response>()
      mockCloudRoute('/v1/messages', pendingOldRequest.promise, jsonResponse({ result: 'ok' }))
      mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))
      mockCloudRoute('/v1/models', jsonResponse({ data: [] }))
      const oldRequest = service.authenticatedFetch('/v1/messages', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'caller-key' },
        body: '{}'
      })
      await vi.waitFor(() => expect(requestCalls('/v1/messages')).toHaveLength(1))

      clock.mockReturnValue(Date.parse('2030-01-02T03:09:30Z'))
      await expect(service.authenticatedFetch('/v1/models')).resolves.toHaveProperty('status', 200)
      pendingOldRequest.resolve(cloudErrorResponse(409, 'REQUEST_REPLAYED'))
      expect(await (await oldRequest).json()).toEqual({ result: 'ok' })

      const requests = requestCalls('/v1/messages')
      expect(requests).toHaveLength(2)
      const [first, second] = requests.map(([, init]) => new Headers(init.headers))
      expect(first.get('Authorization')).toBe(`Bearer ${token('F')}`)
      expect(second.get('Authorization')).toBe(`Bearer ${token('H')}`)
      expect(first.get('Idempotency-Key')).toBe('caller-key')
      expect(second.get('Idempotency-Key')).toBe('caller-key')
      expect(second.get('Cherry-Request-ID')).not.toBe(first.get('Cherry-Request-ID'))
      expect(second.get('Cherry-Signature')).not.toBe(first.get('Cherry-Signature'))
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })

  it('never returns account data from a session that ended while the request was in flight', async () => {
    const service = await createSignedInService()
    const pendingPlans = deferred<Response>()
    mockModelSync()
    mockCloudRoute('/api/v1/account/plans', pendingPlans.promise)
    const plans = service.refreshAccount({ scopeId: service.getCurrentScopeId(), reason: 'focus_refresh' })
    await vi.waitFor(() => expect(requestCalls('/api/v1/account/plans')).toHaveLength(1))

    mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
    await service.revokeCurrentSession()
    pendingPlans.resolve(jsonResponse({ measured_at: '2026-09-21T00:00:00Z', entitlements: [], available_plans: [] }))

    await expect(plans).resolves.toHaveProperty('outcome', 'superseded')
  })

  it('does not retry an old replay after sign-out and a new login', async () => {
    const service = await createSignedInService()
    const pendingOldRequest = deferred<Response>()
    mockCloudRoute('/v1/messages', pendingOldRequest.promise)
    const oldRequest = service.authenticatedFetch('/v1/messages', { method: 'POST', body: '{}' })
    await vi.waitFor(() => expect(requestCalls('/v1/messages')).toHaveLength(1))

    mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
    await service.revokeCurrentSession()
    mockAuthorizationFlow()
    mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })
    await startAuthorization(service)
    await loopbackCallback()(portalCallback())
    await service['syncEntitledModels']()
    pendingOldRequest.resolve(cloudErrorResponse(409, 'REQUEST_REPLAYED'))

    expect(await oldRequest).toHaveProperty('status', 409)
    expect(requestCalls('/v1/messages')).toHaveLength(1)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it.each([
    [409, 'REQUEST_REPLAYED', 409, 'REQUEST_REPLAYED'],
    [409, 'REQUEST_REPLAYED', 401, 'AUTH_REQUIRED'],
    [401, 'AUTH_REQUIRED', 409, 'REQUEST_REPLAYED'],
    [401, 'AUTH_REQUIRED', 401, 'AUTH_REQUIRED']
  ])(
    'bounds recovery across mixed errors (%s %s then %s %s) without clearing login',
    async (status, code, retryStatus, retryCode) => {
      const service = await createSignedInService()
      mockCloudRoute('/v1/messages', cloudErrorResponse(status, code), cloudErrorResponse(retryStatus, retryCode))
      if (status === 401) mockCloudRoute('/api/v1/product-sessions/refresh', jsonResponse(refreshedTokenSet()))

      const response = await service.authenticatedFetch('/v1/messages', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'caller-key' },
        body: '{}'
      })

      expect(response.status).toBe(retryStatus)
      expect(await response.json()).toMatchObject({ error: { code: retryCode } })
      expect(requestCalls('/v1/messages')).toHaveLength(2)
      expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(status === 401 ? 1 : 0)
      expect(requestCalls('/v1/messages').map(([, init]) => new Headers(init.headers).get('Idempotency-Key'))).toEqual([
        'caller-key',
        'caller-key'
      ])
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    }
  )

  it.each([
    'REQUEST_ALREADY_COMPLETED',
    'REQUEST_OUTCOME_UNKNOWN',
    'REQUEST_IN_PROGRESS',
    'IDEMPOTENCY_KEY_CONFLICT',
    'REQUEST_CANCELLED'
  ])('returns business conflict %s without another request', async (code) => {
    const service = await createSignedInService()
    const failure = cloudErrorResponse(409, code)
    mockCloudRoute('/v1/messages', failure)

    expect(await service.authenticatedFetch('/v1/messages', { method: 'POST', body: '{}' })).toBe(failure)
    expect(requestCalls('/v1/messages')).toHaveLength(1)
    expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(0)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it.each([401, 409])('does not recover a request cancelled when its %s response arrives', async (status) => {
    const service = await createSignedInService()
    const controller = new AbortController()
    mockCloudRoute('/v1/messages', () => {
      controller.abort()
      return cloudErrorResponse(status, status === 401 ? 'AUTH_REQUIRED' : 'REQUEST_REPLAYED')
    })

    await expect(service.authenticatedFetch('/v1/messages', { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError'
    })

    expect(requestCalls('/v1/messages')).toHaveLength(1)
    expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(0)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it('does not start a refresh for an already cancelled request', async () => {
    const service = await createSignedInService()
    const controller = new AbortController()
    controller.abort()

    await expect(service.authenticatedFetch('/v1/messages', { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError'
    })

    expect(mocks.netFetch).not.toHaveBeenCalled()
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it('stops a cancelled waiter while another request finishes the shared refresh', async () => {
    const service = await createSignedInService()
    const controller = new AbortController()
    const pendingRefresh = deferred<Response>()
    mockCloudRoute(
      '/v1/messages',
      cloudErrorResponse(401, 'AUTH_REQUIRED'),
      cloudErrorResponse(401, 'AUTH_REQUIRED'),
      jsonResponse({ result: 'ok' })
    )
    mockCloudRoute('/api/v1/product-sessions/refresh', pendingRefresh.promise)
    const cancelled = service.authenticatedFetch('/v1/messages', { signal: controller.signal })
    const cancelledFailure = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    const other = service.authenticatedFetch('/v1/messages')
    await vi.waitFor(() => expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1))
    controller.abort()
    await cancelledFailure
    expect(requestCalls('/api/v1/product-sessions/refresh')[0][1].signal.aborted).toBe(false)
    pendingRefresh.resolve(jsonResponse(refreshedTokenSet()))

    expect(await (await other).json()).toEqual({ result: 'ok' })
    expect(requestCalls('/v1/messages')).toHaveLength(3)
    expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1)
    expect(mocks.savedSession).toMatchObject({ refreshToken: token('I') })
  })

  it.each([200, 401])('does not let an old refresh (%s) overwrite or clear a newer login', async (status) => {
    const service = await createSignedInService()
    const pendingRefresh = deferred<Response>()
    mockCloudRoute('/v1/messages', cloudErrorResponse(401, 'AUTH_REQUIRED'))
    mockCloudRoute('/api/v1/product-sessions/refresh', pendingRefresh.promise)
    const oldRequest = service.authenticatedFetch('/v1/messages')
    const oldResult =
      status === 200
        ? expect(oldRequest).rejects.toThrow('Cherry Cloud session changed while refresh was in progress')
        : expect(oldRequest).resolves.toHaveProperty('status', 401)
    await vi.waitFor(() => expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(1))
    mockCloudRoute('/api/v1/product-sessions/current', new Response(null, { status: 204 }))
    await service.revokeCurrentSession()
    mockAuthorizationFlow()
    mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })
    await startAuthorization(service)
    await loopbackCallback()(portalCallback())
    await service['syncEntitledModels']()
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const newCredentials = structuredClone(mocks.savedSession)
    pendingRefresh.resolve(
      status === 200 ? jsonResponse(refreshedTokenSet()) : cloudErrorResponse(401, 'REAUTH_REQUIRED')
    )

    await oldResult
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    expect(mocks.savedSession).toEqual(newCredentials)
    expect(requestCalls('/v1/messages')).toHaveLength(1)
  })

  it('returns a stream untouched and does not restart generation after a stream failure', async () => {
    const service = await createSignedInService()
    const streamController = deferred<ReadableStreamDefaultController<Uint8Array>>()
    mockCloudRoute(
      '/v1/messages',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: first\n\n'))
            streamController.resolve(controller)
          }
        }),
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    )

    const response = await service.authenticatedFetch('/v1/messages')
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first\n\n')
    ;(await streamController.promise).error(new Error('Stream disconnected'))
    await expect(reader.read()).rejects.toThrow('Stream disconnected')

    expect(requestCalls('/v1/messages')).toHaveLength(1)
    expect(requestCalls('/api/v1/product-sessions/refresh')).toHaveLength(0)
    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
  })

  it('keeps the current Session when persisted removal fails', async () => {
    const service = await createSignedInService()
    mocks.modelList.mockReturnValue([
      {
        id: 'cherryai-subscription::deepseek-free',
        providerId: 'cherryai-subscription',
        apiModelId: 'deepseek-free',
        name: 'DeepSeek Free',
        group: 'Cherry Cloud',
        isEnabled: true
      }
    ])
    mocks.sessionClear.mockImplementationOnce(() => {
      throw new Error('database is read-only')
    })

    await expect(service.revokeCurrentSession()).rejects.toThrow('database is read-only')

    expect(await service.getStatus()).toMatchObject({ phase: 'signed-in', accountId, displayName: 'Sora' })
    expect(mocks.savedSession).not.toBeNull()
    expect(mocks.modelCreate).not.toHaveBeenCalled()
    expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
    expect(mocks.netFetch).not.toHaveBeenCalled()
  })

  it('expires the Product Session without deleting its managed models', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2030-01-02T03:00:00Z'))
      mocks.appIsPackaged = true
      mockAuthorizationFlow(exchangeResponse(600, '2030-01-02T03:00:05Z'))
      mockModelSync({ ...accountSnapshot, entitlements: [] }, { data: [] })
      const service = await createService()
      await startAuthorization(service)
      await loopbackCallback()(portalCallback())
      await service['syncEntitledModels']()
      mocks.modelCreate.mockClear()
      mocks.modelBulkUpdate.mockClear()

      await vi.advanceTimersByTimeAsync(5_000)
      await Promise.resolve()
      await Promise.resolve()

      expect(mocks.sessionClear).toHaveBeenCalledOnce()
      expect(mocks.broadcast).toHaveBeenCalledWith(
        'cherry_cloud.status_changed',
        expect.objectContaining({
          phase: 'signed-out',
          accountId: null,
          displayName: null
        })
      )
      expect(await service.getStatus()).toMatchObject({ phase: 'signed-out', accountId: null, displayName: null })
      expect(mocks.savedSession).toBeNull()
      expect(mocks.modelCreate).not.toHaveBeenCalled()
      expect(mocks.modelBulkUpdate).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
