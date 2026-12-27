import { randomUUID } from 'crypto'
import { AsyncLocalStorage } from 'node:async_hooks'

import type {
  OAuthClientInformationContext,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens
} from '@modelcontextprotocol/client'
import { UnauthorizedError, validateClientMetadataUrl } from '@modelcontextprotocol/client'
import open from 'open'
import { sanitizeUrl } from 'strict-url-sanitise'

import { application } from '@application'
import { loggerService } from '@logger'

import { JsonFileStorage } from './storage'
import type { OAuthProviderConfig, OAuthProviderOptions } from './types'

const logger = loggerService.withContext('Mcp:OAuthClientProvider')

const DEFAULT_CALLBACK_PORT = 12346
const DEFAULT_CALLBACK_PATH = '/oauth/callback'
const DEFAULT_CLIENT_NAME = 'Cherry Studio'
const DEFAULT_CLIENT_URI = 'https://cherryai.com'
export const DEFAULT_MCP_OAUTH_REDIRECT_URL = `http://localhost:${DEFAULT_CALLBACK_PORT}${DEFAULT_CALLBACK_PATH}`
export const DEFAULT_MCP_OAUTH_LOCALHOST_REDIRECT_URL = DEFAULT_MCP_OAUTH_REDIRECT_URL
export const DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL = 'https://cherryai.com/oauth/client-metadata.json'
export const MCP_OAUTH_CLIENT_METADATA_URL_ENV = 'CHERRY_MCP_OAUTH_CLIENT_METADATA_URL'

const DISABLED_ENV_VALUES = new Set(['off', 'none', 'false'])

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

  return redirectUrl === DEFAULT_MCP_OAUTH_REDIRECT_URL || redirectUrl === DEFAULT_MCP_OAUTH_LOCALHOST_REDIRECT_URL ? DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL : undefined
}

export class McpOAuthClientProvider implements OAuthClientProvider {
  private storage: JsonFileStorage
  private readonly authorizationFlow = new AsyncLocalStorage<{
    discovery?: OAuthDiscoveryState
    callback: boolean
    redirectUrl?: string
  }>()
  private registeredRedirectUrl?: string
  public readonly config: OAuthProviderConfig
  public prepareAuthorization?: () => Promise<void>
  public beginAuthorization?: () => Promise<void>

  constructor(options: OAuthProviderOptions) {
    const configDir = application.getPath('feature.mcp.oauth')
    const callbackPort = options.callbackPort || DEFAULT_CALLBACK_PORT
    const callbackPath = options.callbackPath || DEFAULT_CALLBACK_PATH
    const redirectUrl = `http://localhost:${callbackPort}${callbackPath}`
    this.config = {
      serverUrlHash: options.serverUrlHash,
      callbackPort,
      callbackPath,
      configDir: options.configDir || configDir,
      clientName: options.clientName || DEFAULT_CLIENT_NAME,
      clientUri: options.clientUri || DEFAULT_CLIENT_URI,
      clientMetadataUrl: resolveClientMetadataUrl(options.clientMetadataUrl, redirectUrl)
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

  get clientMetadata() {
    return {
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      application_type: 'native' as const,
      client_name: this.config.clientName,
      client_uri: this.config.clientUri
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
    try {
      await open(sanitizeUrl(authorizationUrl.toString()))
      logger.debug('Browser opened automatically.')
    } catch (error) {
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
    return flow?.callback ? flow.discovery : undefined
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
