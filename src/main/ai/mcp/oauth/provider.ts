import { randomUUID } from 'crypto'
import { AsyncLocalStorage } from 'node:async_hooks'

import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens
} from '@modelcontextprotocol/client'
import {
  AuthorizationServerMismatchError,
  UnauthorizedError,
  validateClientMetadataUrl
} from '@modelcontextprotocol/client'
import open from 'open'

import { application } from '@application'
import { loggerService } from '@logger'
import { sanitizeUrl } from '@shared/utils/url'

import { JsonFileStorage } from './storage'
import {
  AuthorizationServerMetadataSchema,
  DEFAULT_MCP_OAUTH_CALLBACK_PORT,
  type OAuthProviderConfig,
  type OAuthProviderOptions
} from './types'

const logger = loggerService.withContext('Mcp:OAuthClientProvider')

const DEFAULT_CALLBACK_PORT = DEFAULT_MCP_OAUTH_CALLBACK_PORT
const DEFAULT_CALLBACK_PATH = '/oauth/callback'
const DEFAULT_CLIENT_NAME = 'Cherry Studio'
const DEFAULT_CLIENT_URI = 'https://cherryai.com'
export const DEFAULT_MCP_OAUTH_REDIRECT_URL = `http://localhost:${DEFAULT_CALLBACK_PORT}${DEFAULT_CALLBACK_PATH}`
export const DEFAULT_MCP_OAUTH_LOCALHOST_REDIRECT_URL = DEFAULT_MCP_OAUTH_REDIRECT_URL
export const DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL = 'https://cherryai.com/oauth/client-metadata.json'
export const MCP_OAUTH_CLIENT_METADATA_URL_ENV = 'CHERRY_MCP_OAUTH_CLIENT_METADATA_URL'

const DISABLED_ENV_VALUES = new Set(['off', 'none', 'false'])
const MAX_METADATA_REDIRECTS = 10
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function resolveClientMetadataUrl(configuredUrl: string | null | undefined, redirectUrl: string): string | undefined {
  if (configuredUrl === null) return undefined
  if (typeof configuredUrl === 'string') {
    const trimmed = configuredUrl.trim()
    validateClientMetadataUrl(trimmed)
    return trimmed || undefined
  }

  const trimmedEnv = process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV]?.trim()
  if (trimmedEnv) {
    if (DISABLED_ENV_VALUES.has(trimmedEnv.toLowerCase())) return undefined
    try {
      validateClientMetadataUrl(trimmedEnv)
      return trimmedEnv
    } catch (error) {
      logger.warn('Ignoring invalid CHERRY_MCP_OAUTH_CLIENT_METADATA_URL; falling back to default', {
        value: trimmedEnv,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  return redirectUrl === DEFAULT_MCP_OAUTH_REDIRECT_URL || redirectUrl === DEFAULT_MCP_OAUTH_LOCALHOST_REDIRECT_URL
    ? DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL
    : undefined
}

function issuersMatch(expected: string, actual: string): boolean {
  return expected.replace(/\/$/, '') === actual.replace(/\/$/, '')
}

function validateAuthServerMetadataUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`OAuth authServerMetadataUrl must be a valid HTTPS URL, got: ${trimmed}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`OAuth authServerMetadataUrl must use HTTPS, got: ${trimmed}`)
  }
  return parsed.toString()
}

export class McpOAuthClientProvider implements OAuthClientProvider {
  private storage: JsonFileStorage
  private readonly fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  private readonly authorizationFlow = new AsyncLocalStorage<{
    discovery?: OAuthDiscoveryState
    callback: boolean
    redirectUrl?: string
  }>()
  private registeredRedirectUrl?: string
  public readonly config: OAuthProviderConfig
  public prepareAuthorization?: () => Promise<void>
  public beginAuthorization?: () => Promise<void>
  public onAuthorizationUrl?: (info: { url: string; browserOpened: boolean }) => void

  constructor(options: OAuthProviderOptions) {
    const configDir = application.getPath('feature.mcp.oauth')
    const callbackPort = options.callbackPort || DEFAULT_CALLBACK_PORT
    const callbackPath = options.callbackPath || DEFAULT_CALLBACK_PATH
    const redirectUrl = `http://localhost:${callbackPort}${callbackPath}`
    this.fetchFn = options.fetchFn ?? fetch
    this.config = {
      serverUrlHash: options.serverUrlHash,
      callbackPort,
      callbackPath,
      configDir: options.configDir || configDir,
      clientName: options.clientName || DEFAULT_CLIENT_NAME,
      clientUri: options.clientUri || DEFAULT_CLIENT_URI,
      clientMetadataUrl: resolveClientMetadataUrl(options.clientMetadataUrl, redirectUrl),
      clientId: options.clientId?.trim() || undefined,
      clientSecret: options.clientSecret || undefined,
      scopes: options.scopes?.trim() || undefined,
      authServerMetadataUrl: validateAuthServerMetadataUrl(options.authServerMetadataUrl)
    }
    this.storage = new JsonFileStorage(this.config.serverUrlHash, this.config.configDir)
  }

  get redirectUrl(): string {
    const flow = this.authorizationFlow.getStore()
    return (flow ? flow.redirectUrl : this.registeredRedirectUrl) ?? this.defaultRedirectUrl
  }

  private get defaultRedirectUrl(): string {
    return `http://localhost:${this.config.callbackPort}${this.config.callbackPath}`
  }

  get clientMetadataUrl(): string | undefined {
    return this.config.clientMetadataUrl
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: this.config.clientSecret ? 'client_secret_basic' : 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      application_type: 'native' as const,
      client_name: this.config.clientName,
      client_uri: this.config.clientUri,
      ...(this.config.scopes ? { scope: this.config.scopes } : {})
    }
  }

  async state(): Promise<string> {
    await this.beginAuthorization?.()
    const discovery = this.authorizationFlow.getStore()?.discovery
    if (discovery) await this.storage.saveDiscoveryState(discovery)
    const state = randomUUID()
    await this.storage.saveState(state)
    return state
  }

  reloadCredentials(): void {
    this.storage = new JsonFileStorage(this.config.serverUrlHash, this.config.configDir)
    this.registeredRedirectUrl = undefined
  }

  withAuthorizationFlow<T>(callback: () => Promise<T>): Promise<T> {
    return this.authorizationFlow.run({ callback: false }, callback)
  }

  async withAuthorizationCallback<T>(callback: () => Promise<T>): Promise<T> {
    const discovery = this.authorizationFlow.getStore()?.discovery ?? (await this.storage.getDiscoveryState())
    return this.authorizationFlow.run({ discovery, callback: true }, callback)
  }

  async validateCallbackState(params: URLSearchParams): Promise<void> {
    const expected = await this.storage.getState()
    const actual = params.get('state')
    await this.storage.saveState(undefined)
    if (!expected || !actual || expected !== actual) {
      throw new Error('OAuth callback state mismatch')
    }
  }

  async clientInformation(ctx?: OAuthClientInformationContext): Promise<StoredOAuthClientInformation | undefined> {
    if (this.config.clientId) {
      const boundIssuer = await this.storage.getBoundClientIssuer(this.config.clientId)
      if (boundIssuer) {
        if (ctx?.issuer && !issuersMatch(boundIssuer, ctx.issuer)) {
          throw new AuthorizationServerMismatchError(boundIssuer, ctx.issuer)
        }
        return {
          client_id: this.config.clientId,
          ...(this.config.clientSecret ? { client_secret: this.config.clientSecret } : {}),
          issuer: boundIssuer
        }
      }
      return {
        client_id: this.config.clientId,
        ...(this.config.clientSecret ? { client_secret: this.config.clientSecret } : {})
      }
    }
    const info = await this.storage.getClientInformation(ctx)
    const legacyRedirectUrl = `http://127.0.0.1:${this.config.callbackPort}${this.config.callbackPath}`
    const redirects = info && 'redirect_uris' in info ? info.redirect_uris : undefined
    // Existing clients without metadata predate the localhost default. Do not
    // change their registered URI when the SDK reuses the saved client ID.
    const redirectUrl =
      info && !redirects?.includes(this.defaultRedirectUrl) && (!redirects || redirects.includes(legacyRedirectUrl))
        ? legacyRedirectUrl
        : this.defaultRedirectUrl
    const flow = this.authorizationFlow.getStore()
    if (flow) flow.redirectUrl = redirectUrl
    else this.registeredRedirectUrl = redirectUrl
    return info
  }

  async saveClientInformation(info: StoredOAuthClientInformation, ctx?: OAuthClientInformationContext): Promise<void> {
    if (this.config.clientId) {
      if (info.client_id !== this.config.clientId) return
      const issuer = ctx?.issuer ?? info.issuer
      if (!issuer) return
      const boundIssuer = await this.storage.getBoundClientIssuer(this.config.clientId)
      if (boundIssuer && !issuersMatch(boundIssuer, issuer)) return
      await this.storage.saveClientInformation({ client_id: this.config.clientId, issuer }, { issuer })
      return
    }
    await this.storage.saveClientInformation(info, ctx)
  }

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    return this.storage.getTokens(ctx)
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> {
    await this.storage.saveTokens(tokens, ctx)
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    // Only an active authorized request can consume the callback and finish authorization.
    const prepareAuthorization = this.prepareAuthorization
    if (!prepareAuthorization) throw new UnauthorizedError()
    const state = await this.storage.getState()
    if (!state) throw new Error('OAuth authorization state is missing')
    authorizationUrl.searchParams.set('state', state)
    await prepareAuthorization()
    if (this.prepareAuthorization !== prepareAuthorization) throw new UnauthorizedError()
    const sanitized = sanitizeUrl(authorizationUrl.toString())
    try {
      await open(sanitized)
      logger.debug('Browser opened automatically.')
      this.onAuthorizationUrl?.({ url: sanitized, browserOpened: true })
    } catch (error) {
      if (this.onAuthorizationUrl) {
        logger.warn('Could not open browser automatically; waiting for manual callback URL submission.', {
          error: error instanceof Error ? error.message : String(error)
        })
        this.onAuthorizationUrl({ url: sanitized, browserOpened: false })
        return
      }
      logger.error('Could not open browser automatically.')
      throw error
    }
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.storage.saveCodeVerifier(codeVerifier)
  }

  async codeVerifier(): Promise<string> {
    return this.storage.getCodeVerifier()
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    const flow = this.authorizationFlow.getStore()
    // Persist the redirect binding only after state() acquires the authorization lease.
    if (flow) flow.discovery = state
    else await this.storage.saveDiscoveryState(state)
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const flow = this.authorizationFlow.getStore()
    // New challenges must rediscover endpoints; callbacks stay bound to the redirect's issuer.
    if (flow?.callback) return flow.discovery
    if (!this.config.authServerMetadataUrl) return undefined
    if (flow?.discovery) return flow.discovery

    // Follow metadata redirects hop-by-hop with redirect: 'manual' so every hop enforces HTTPS
    // and re-runs fetchFn's same-origin header scoping.
    let currentUrl = this.config.authServerMetadataUrl
    let response: Response
    for (let hop = 0; ; hop++) {
      response = await this.fetchFn(currentUrl, {
        headers: { Accept: 'application/json' },
        redirect: 'manual'
      })
      const location = response.headers.get('location')
      if (!REDIRECT_STATUSES.has(response.status) || !location) {
        break
      }
      await response.body?.cancel().catch(() => undefined)
      if (hop >= MAX_METADATA_REDIRECTS) {
        throw new Error(
          `Too many redirects loading OAuth authorization server metadata from ${this.config.authServerMetadataUrl}`
        )
      }
      const nextUrl = new URL(location, currentUrl)
      if (nextUrl.protocol !== 'https:') {
        throw new Error(`OAuth authServerMetadataUrl redirect must use HTTPS, got: ${nextUrl.toString()}`)
      }
      currentUrl = nextUrl.toString()
    }
    if (!response.ok) {
      await response.text?.().catch(() => undefined)
      throw new Error(
        `HTTP ${response.status} loading OAuth authorization server metadata from ${this.config.authServerMetadataUrl}`
      )
    }
    const metadata = AuthorizationServerMetadataSchema.parse(await response.json())
    const state: OAuthDiscoveryState = {
      authorizationServerUrl: metadata.issuer,
      authorizationServerMetadata: metadata
    }
    if (flow) flow.discovery = state
    return state
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    logger.debug(`Invalidating credentials with scope: ${scope}`)
    const discovery = this.authorizationFlow.getStore()?.discovery
    const ctx = discovery
      ? { issuer: discovery.authorizationServerMetadata?.issuer ?? discovery.authorizationServerUrl }
      : undefined
    await this.storage.clear(scope, ctx)
    const clearsLegacyClient =
      scope === 'tokens' && !(discovery ?? (await this.storage.getDiscoveryState()))?.authorizationServerUrl
    if (clearsLegacyClient) await this.storage.clear('client', ctx)
    if (scope === 'all' || scope === 'client' || clearsLegacyClient) {
      // The SDK snapshots registration metadata before its next client lookup.
      // Once that client is discarded, select the new-client URI before retrying.
      const flow = this.authorizationFlow.getStore()
      if (flow) flow.redirectUrl = undefined
      else this.registeredRedirectUrl = undefined
    }
  }
}
