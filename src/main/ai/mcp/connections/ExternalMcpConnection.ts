import { EventEmitter } from 'events'
import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  auth,
  type AuthProvider,
  type AuthResult,
  computeScopeUnion,
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  InsufficientScopeError,
  isStrictScopeSuperset,
  OAuthError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  SseError,
  StreamableHTTPClientTransport,
  type Transport,
  UnauthorizedError,
  validateAuthorizationResponseIssuer
} from '@modelcontextprotocol/client'
import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/client/stdio'
import { net } from 'electron'

import { application } from '@application'
import type { McpServerType } from '@cherrystudio/protocol/domain/mcp'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { isOutsidePath } from '@main/utils/file'
import { defaultAppHeaders, mergeHeaders } from '@main/utils/http'
import { removeEnvProxy } from '@main/utils/processRunner'
import type { McpOAuthConfig, McpServer } from '@shared/data/types/mcpServer'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { McpConfigurationError, normalizeMcpTransportError } from '../failureFacts'
import { buildStdioEnvironment } from '../mcpLaunch'
import { resolveStdioLaunch } from '../mcpStdioLaunch'
import { CallBackServer } from '../oauth/callback'
import {
  McpAuthorizationCompleted,
  McpOAuthCoordinator,
  type McpAuthorizationLease
} from '../oauth/McpOAuthCoordinator'
import { McpOAuthClientProvider } from '../oauth/provider'
import { oauthStorageKey } from '../oauth/storage'
import { getBuiltinAutoInstallEnv } from '../servers/factory'
import { connectWithStdioHint, observeLegacyHandshake } from '../stdioLegacyHint'
import { ClientMcpConnection } from './ClientMcpConnection'
import type { McpConnection, McpConnectionEvents } from './McpConnection'

type UrlTransport = SSEClientTransport | StreamableHTTPClientTransport

export interface ExternalMcpConnectionLog {
  info(message: string, data?: unknown): void
  warn(message: string, data?: unknown): void
  stdio(message: string): void
}

function transportCandidates(server: McpServer): McpServerType[] | null {
  if (!server.baseUrl) return null
  if (server.type === 'sse') return ['sse', 'streamableHttp']
  if (server.type === 'streamableHttp') return ['streamableHttp', 'sse']
  return null
}

/**
 * QVeris prefers OAuth sign-in; its static Bearer header (from QVERIS_API_KEY) is only a
 * fallback credential, so the OAuth provider stays attached and a cached token overrides it.
 */
export function prefersOAuth(server: Pick<McpServer, 'installSource' | 'name' | 'headers'>): boolean {
  if (server.installSource === 'builtin' && server.name === BuiltinMcpServerNames.qveris) return true
  // `headers` reaches here unnormalized, so match Authorization case-insensitively.
  return !Object.keys(server.headers ?? {}).some((key) => key.toLowerCase() === 'authorization')
}

export function supportsExternalMcpOAuth(
  server: Pick<McpServer, 'installSource' | 'name' | 'headers' | 'baseUrl' | 'type'>
): boolean {
  return server.type !== 'inMemory' && Boolean(server.baseUrl) && prefersOAuth(server)
}

function isTransportFallbackError(error: unknown, candidate?: McpServerType): boolean {
  if (error instanceof SseError) return error.code === 405
  if (error instanceof SdkHttpError) {
    return candidate === 'sse' ? error.status === 405 : error.status === 404 || error.status === 405
  }
  return false
}

/**
 * @quirk mcp-closed-probe-legacy-fallback: Treat statusless SdkError(EraNegotiationFailed) as legacy fallback evidence
 * @why Legacy Streamable HTTP gateways can close server/discover (net::ERR_EMPTY_RESPONSE) with no HTTP status; the SDK emits plain EraNegotiationFailed
 * @revisit When @modelcontextprotocol/client natively retries initialize on closed server/discover probes
 */
function isLegacyProbeRejection(error: unknown): error is SdkError {
  if (!SdkError.isInstance(error) || error.code !== SdkErrorCode.EraNegotiationFailed) return false
  return SdkHttpError.isInstance(error) ? error.status >= 500 : true
}

function createClient(
  appVersion: string,
  events: McpConnectionEvents,
  versionMode: 'auto' | 'legacy' = 'auto'
): ClientMcpConnection {
  return new ClientMcpConnection(
    { name: 'Cherry Studio', version: appVersion },
    {
      capabilities: {
        elicitation: { form: {}, url: {} },
        sampling: {},
        roots: {}
      },
      versionNegotiation:
        versionMode === 'auto' ? { mode: 'auto', probe: { timeoutMs: 10_000, maxRetries: 0 } } : { mode: 'legacy' }
    },
    events
  )
}

function createOAuthCallbackPreparer(
  authProvider: McpOAuthClientProvider,
  getCallbackServer: () => CallBackServer | undefined,
  setCallbackServer: (next: CallBackServer | undefined) => void
): () => Promise<void> {
  return async () => {
    const server =
      getCallbackServer() ??
      new CallBackServer({
        port: authProvider.config.callbackPort,
        path: authProvider.config.callbackPath,
        events: new EventEmitter()
      })
    setCallbackServer(server)
    try {
      await server.getServer
    } catch (error) {
      if (getCallbackServer() === server) setCallbackServer(undefined)
      await server.close().catch(() => undefined)
      const code = (error as NodeJS.ErrnoException)?.code
      throw new Error(
        t('settings.mcp.oauth.callback.listen_error', {
          port: authProvider.config.callbackPort,
          reason: code ?? (error instanceof Error ? error.message : String(error))
        }),
        { cause: error }
      )
    }
  }
}

export interface McpAuthorizationStartedInfo {
  authorizationUrl?: string
  browserOpenFailed?: boolean
  submitCallbackUrl?: (rawUrl: string) => void
}

interface OAuthChallengeContext {
  resourceMetadataUrl?: URL
  scope?: string
}

const MAX_OAUTH_REDIRECTS = 10
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function isSameOriginUrl(target: string, origin: string): boolean {
  try {
    return new URL(target).origin === origin
  } catch {
    return false
  }
}

function createOAuthFetch(
  serverUrl: URL,
  options?: {
    sameOriginHeaders?: Record<string, string>
    fallbackAuthorization?: string
  }
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const nonAuthSameOriginEntries = Object.entries(options?.sameOriginHeaders ?? {}).filter(
    ([key]) => key.toLowerCase() !== 'authorization'
  )
  const hasFallbackAuth = Boolean(options?.fallbackAuthorization)
  const hasOriginScopedHeaders = nonAuthSameOriginEntries.length > 0 || hasFallbackAuth

  const applySameOriginHeaders = (targetUrl: string, baseHeaders: Headers): Headers => {
    const hopHeaders = new Headers(baseHeaders)
    if (!isSameOriginUrl(targetUrl, serverUrl.origin)) return hopHeaders
    for (const [key, value] of nonAuthSameOriginEntries) {
      if (!hopHeaders.has(key)) hopHeaders.set(key, value)
    }
    if (options?.fallbackAuthorization && targetUrl === serverUrl.href && !hopHeaders.has('authorization')) {
      hopHeaders.set('authorization', options.fallbackAuthorization)
    }
    return hopHeaders
  }

  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const initialUrl = input instanceof Request ? input.url : input.toString()
    const baseHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))

    try {
      if (!hasOriginScopedHeaders) {
        return await net.fetch(input instanceof Request ? input : initialUrl, init)
      }
      if (init?.redirect === 'manual' || init?.redirect === 'error') {
        const headers = applySameOriginHeaders(initialUrl, baseHeaders)
        return input instanceof Request
          ? await net.fetch(new Request(input, { ...init, headers }))
          : await net.fetch(initialUrl, { ...init, headers })
      }

      // Follow redirects manually when origin-scoped headers apply so a 3xx jump cannot leak them cross-origin.
      let currentUrl = initialUrl
      let currentMethod = init?.method ?? (input instanceof Request ? input.method : 'GET')
      let currentBody = init?.body

      for (let hop = 0; ; hop++) {
        const headers = applySameOriginHeaders(currentUrl, baseHeaders)
        const response = await net.fetch(currentUrl, {
          ...init,
          method: currentMethod,
          headers,
          body: currentBody,
          redirect: 'manual'
        })

        const location = response.headers.get('location')
        if (!REDIRECT_STATUSES.has(response.status) || !location) {
          return response
        }

        await response.body?.cancel().catch(() => undefined)
        if (hop >= MAX_OAUTH_REDIRECTS) {
          throw new Error(`Too many redirects while fetching ${initialUrl}`)
        }

        const nextUrl = new URL(location, currentUrl).toString()
        if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
          baseHeaders.delete('authorization')
          baseHeaders.delete('cookie')
        }
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) && currentMethod.toUpperCase() === 'POST')
        ) {
          currentMethod = 'GET'
          currentBody = undefined
          baseHeaders.delete('content-length')
          baseHeaders.delete('content-type')
        }
        currentUrl = nextUrl
      }
    } catch (error) {
      throw normalizeMcpTransportError(error)
    }
  }
}

function createOAuthProviderForServer(
  server: McpServer,
  fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
): McpOAuthClientProvider {
  const oauth = server.oauth
  return new McpOAuthClientProvider({
    serverUrlHash: oauthStorageKey(server.baseUrl || '', oauth),
    callbackPort: oauth?.callbackPort,
    clientId: oauth?.clientId,
    clientSecret: oauth?.clientSecret,
    scopes: oauth?.scopes,
    authServerMetadataUrl: oauth?.authServerMetadataUrl,
    fetchFn
  })
}

async function resolveChallengeScope(
  authProvider: McpOAuthClientProvider,
  serverOAuth: McpOAuthConfig | undefined,
  challengeScope: string | undefined
): Promise<string | undefined> {
  if (serverOAuth?.scopes) return serverOAuth.scopes
  if (serverOAuth?.authServerMetadataUrl) {
    const metadata = (await authProvider.discoveryState())?.authorizationServerMetadata
    const supported = metadata?.scopes_supported?.join(' ').trim()
    if (supported) return supported
  }
  return challengeScope
}

function createTransportAuthProvider(
  authProvider: McpOAuthClientProvider,
  serverOAuth: McpOAuthConfig | undefined,
  onChallenge: (challenge: OAuthChallengeContext) => void
): AuthProvider {
  return {
    token: async () => (await authProvider.tokens())?.access_token,
    onUnauthorized: async (ctx) => {
      const { resourceMetadataUrl, scope: challengeScope } = extractWWWAuthenticateParams(ctx.response)
      const scope = await resolveChallengeScope(authProvider, serverOAuth, challengeScope)
      onChallenge({ resourceMetadataUrl, scope })
      if (
        (await auth(authProvider, {
          serverUrl: ctx.serverUrl,
          resourceMetadataUrl,
          scope,
          fetchFn: ctx.fetchFn
        })) !== 'AUTHORIZED'
      ) {
        throw new UnauthorizedError()
      }
    }
  }
}

async function finishOAuthAuthorizationCallback({
  authProvider,
  params,
  serverUrl,
  fetchFn,
  challenge
}: {
  authProvider: McpOAuthClientProvider
  params: URLSearchParams
  serverUrl: URL
  fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  challenge?: OAuthChallengeContext
}): Promise<void> {
  await authProvider.withAuthorizationCallback(async () => {
    const code = params.get('code')
    const iss = params.get('iss') ?? undefined
    if (code) {
      const result = await auth(authProvider, {
        serverUrl,
        authorizationCode: code,
        iss,
        resourceMetadataUrl: challenge?.resourceMetadataUrl,
        scope: challenge?.scope,
        fetchFn
      })
      if (result !== 'AUTHORIZED') throw new UnauthorizedError(t('settings.mcp.oauth.not_completed'))
      return
    }

    let metadata = (await authProvider.discoveryState())?.authorizationServerMetadata
    if (!metadata) {
      try {
        metadata = (
          await discoverOAuthServerInfo(serverUrl, {
            fetchFn,
            resourceMetadataUrl: challenge?.resourceMetadataUrl
          })
        ).authorizationServerMetadata
      } catch {
        metadata = undefined
      }
    }
    if (!metadata) throw new UnauthorizedError(t('settings.mcp.oauth.not_completed'))
    validateAuthorizationResponseIssuer({
      iss,
      expectedIssuer: metadata.issuer,
      issParameterSupported: metadata.authorization_response_iss_parameter_supported === true
    })
    const error = params.get('error')
    if (error) {
      throw new OAuthError(error, params.get('error_description') ?? error, params.get('error_uri') ?? undefined)
    }
    throw new UnauthorizedError(t('settings.mcp.oauth.not_completed'))
  })
}

async function acquireWindowAuthLease(
  oauthCoordinator: McpOAuthCoordinator,
  serverUrlHash: string,
  signal: AbortSignal,
  windowId: string | undefined,
  requireWindowWhenMissing: boolean
): Promise<McpAuthorizationLease> {
  const window = windowId ? application.get('WindowManager').getWindow(windowId) : undefined
  if ((requireWindowWhenMissing && !window) || (!requireWindowWhenMissing && Boolean(windowId) && !window)) {
    throw new UnauthorizedError(t('settings.mcp.oauth.required'))
  }
  const windowClosed = new AbortController()
  const close = () => windowClosed.abort(new Error('MCP authorization window closed'))
  window?.once('closed', close)
  try {
    const lease = await oauthCoordinator.begin(serverUrlHash, AbortSignal.any([signal, windowClosed.signal]))
    lease.signal.addEventListener('abort', () => window?.removeListener('closed', close), { once: true })
    return lease
  } catch (error) {
    window?.removeListener('closed', close)
    throw error
  }
}

/** Runs explicit OAuth scope step-up after a connected server tool call rejects with `403 insufficient_scope`. */
export async function authorizeExternalMcpScope({
  server,
  oauthCoordinator = new McpOAuthCoordinator(),
  authorizationWindowId,
  requiredScope,
  resourceMetadataUrl,
  onAuthorizationStarted,
  signal,
  log
}: {
  server: McpServer
  oauthCoordinator?: McpOAuthCoordinator
  authorizationWindowId?: string
  requiredScope?: string
  resourceMetadataUrl?: URL
  onAuthorizationStarted?: (info?: McpAuthorizationStartedInfo) => void
  signal?: AbortSignal
  log?: ExternalMcpConnectionLog
}): Promise<void> {
  if (!server.baseUrl) {
    throw new McpConfigurationError(`MCP server ${server.name} does not configure an HTTP endpoint for OAuth`)
  }
  if (!prefersOAuth(server)) {
    throw new McpConfigurationError(`MCP server ${server.name} uses a static Authorization header instead of OAuth`)
  }
  const serverUrl = new URL(server.baseUrl)
  const headers = mergeHeaders(defaultAppHeaders(), server.headers)
  const fallbackAuthorization = prefersOAuth(server) ? headers.authorization : undefined
  const requestHeaders = Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'authorization'))
  const fetchFn = createOAuthFetch(serverUrl, {
    sameOriginHeaders: requestHeaders,
    fallbackAuthorization
  })
  const authProvider = createOAuthProviderForServer(server, fetchFn)
  const operation: { signal: AbortSignal; lease?: McpAuthorizationLease } = {
    signal: AbortSignal.any([AbortSignal.timeout(300_000), ...(signal ? [signal] : [])])
  }
  let callbackServer: CallBackServer | undefined
  authProvider.prepareAuthorization = createOAuthCallbackPreparer(
    authProvider,
    () => callbackServer,
    (next) => {
      callbackServer = next
    }
  )
  authProvider.onAuthorizationUrl = ({ url, browserOpened }) => {
    onAuthorizationStarted?.({
      authorizationUrl: url,
      browserOpenFailed: !browserOpened,
      submitCallbackUrl: (rawUrl: string) => {
        if (!callbackServer) throw new Error(t('settings.mcp.oauth.callback.no_pending'))
        callbackServer.submitCallbackUrl(rawUrl)
      }
    })
  }
  authProvider.beginAuthorization = async () => {
    operation.lease = await acquireWindowAuthLease(
      oauthCoordinator,
      authProvider.config.serverUrlHash,
      operation.signal,
      authorizationWindowId,
      false
    )
    onAuthorizationStarted?.()
  }

  let authError: unknown
  try {
    const existingTokens = await authProvider.tokens()
    const baseScope = server.oauth?.scopes
      ? computeScopeUnion(existingTokens?.scope, server.oauth.scopes)
      : existingTokens?.scope
    const scope = requiredScope ? computeScopeUnion(baseScope, requiredScope) : baseScope
    const forceReauthorization = isStrictScopeSuperset(scope, existingTokens?.scope) || Boolean(requiredScope)
    await authProvider.withAuthorizationFlow(async () => {
      let result: AuthResult
      try {
        result = await auth(authProvider, {
          serverUrl,
          scope,
          resourceMetadataUrl,
          forceReauthorization,
          fetchFn
        })
      } catch (error) {
        if (error instanceof McpAuthorizationCompleted) {
          authProvider.reloadCredentials()
          return
        }
        throw error
      }
      if (result === 'AUTHORIZED') {
        return
      }
      const callback = callbackServer
      const lease = operation.lease
      if (!callback || !lease) throw new UnauthorizedError(t('settings.mcp.oauth.required'))
      const params = await callback.waitForAuthCallback(300_000, lease.signal)
      await authProvider.validateCallbackState(params)
      lease.signal.throwIfAborted()
      await finishOAuthAuthorizationCallback({
        authProvider,
        params,
        serverUrl,
        fetchFn,
        challenge: { resourceMetadataUrl, scope }
      })
    })
    const grantedScope = (await authProvider.tokens())?.scope
    if (requiredScope && grantedScope && isStrictScopeSuperset(requiredScope, grantedScope)) {
      throw new InsufficientScopeError({
        requiredScope,
        resourceMetadataUrl,
        errorDescription: `OAuth server granted scope "${grantedScope}", which does not satisfy required scope "${requiredScope}"`
      })
    }
    log?.info('Completed OAuth scope step-up authorization', {
      requiredScope: requiredScope ?? null,
      grantedScope: grantedScope ?? null
    })
  } catch (error) {
    authError = error
    throw error
  } finally {
    authProvider.prepareAuthorization = undefined
    authProvider.beginAuthorization = undefined
    authProvider.onAuthorizationUrl = undefined
    const callback = callbackServer
    callbackServer = undefined
    await callback?.close().catch(() => undefined)
    if (operation.lease) {
      const lease = operation.lease
      operation.lease = undefined
      lease.finish(authError)
    }
  }
}

export async function createExternalMcpConnection({
  server,
  appVersion,
  events,
  log,
  connectTimeoutMs,
  versionMode = 'auto',
  stdioServerKey,
  oauthCoordinator = new McpOAuthCoordinator(),
  allowInteractiveAuthorization = true,
  authorizationWindowId,
  onAuthorizationStarted,
  signal
}: {
  server: McpServer
  appVersion: string
  events: McpConnectionEvents
  log: ExternalMcpConnectionLog
  connectTimeoutMs: number
  versionMode?: 'auto' | 'legacy'
  stdioServerKey?: string
  oauthCoordinator?: McpOAuthCoordinator
  allowInteractiveAuthorization?: boolean
  authorizationWindowId?: string
  onAuthorizationStarted?: (info?: McpAuthorizationStartedInfo) => void
  signal?: AbortSignal
}): Promise<McpConnection> {
  const headers = mergeHeaders(defaultAppHeaders(), server.headers)
  const useOAuth = prefersOAuth(server)
  const fallbackAuthorization = useOAuth ? headers.authorization : undefined
  // Keep fallback Bearer out of `requestInit.headers` so the SDK's OAuth `/token` requests stay public-client.
  const requestHeaders = useOAuth
    ? Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'authorization'))
    : headers
  const serverUrl = server.baseUrl ? new URL(server.baseUrl) : undefined
  const oauthFetch = serverUrl
    ? createOAuthFetch(serverUrl, {
        sameOriginHeaders: useOAuth ? requestHeaders : undefined,
        fallbackAuthorization
      })
    : undefined
  const authProvider = createOAuthProviderForServer(server, oauthFetch ?? fetch)
  const args = [...(server.args || [])]
  const lifetime = new AbortController()
  type AuthOperation = { signal: AbortSignal; lease?: McpAuthorizationLease }
  const authOperations = new AsyncLocalStorage<AuthOperation>()
  const initialAuthorization: AuthOperation = {
    signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(connectTimeoutMs), ...(signal ? [signal] : [])])
  }
  let connecting = true
  let connected = false
  let authorizationAttempted = false
  let interactiveAuthAvailable = allowInteractiveAuthorization
  let activeConnection: ClientMcpConnection | undefined
  let lastChallenge: OAuthChallengeContext | undefined
  const transportAuthProvider = createTransportAuthProvider(authProvider, server.oauth, (challenge) => {
    lastChallenge = challenge
  })
  authProvider.beginAuthorization = async () => {
    if (connecting) authorizationAttempted = true
    const operation = authOperations.getStore() ?? initialAuthorization
    const interactionContext = connecting ? undefined : activeConnection?.getInteractionContext()
    const windowId = connecting ? authorizationWindowId : interactionContext?.windowId
    if (connecting ? !interactiveAuthAvailable : !interactionContext?.allowInteractiveAuthorization)
      throw new UnauthorizedError(t('settings.mcp.oauth.required'))
    operation.lease = await acquireWindowAuthLease(
      oauthCoordinator,
      authProvider.config.serverUrlHash,
      operation.signal,
      windowId,
      !connecting
    )
    if (connecting) onAuthorizationStarted?.()
  }

  const createTransport = async (typeOverride?: McpServerType): Promise<Transport> => {
    if (serverUrl && oauthFetch) {
      const type = typeOverride ?? server.type ?? 'sse'
      if (type === 'streamableHttp') {
        return wrapOAuthTransport(
          new StreamableHTTPClientTransport(serverUrl, {
            fetch: oauthFetch,
            // Only forward requestInit.headers when OAuth is off; OAuth custom headers are scoped by origin in oauthFetch.
            ...(useOAuth
              ? { authProvider: transportAuthProvider, onInsufficientScope: 'throw' as const }
              : { requestInit: { headers: requestHeaders } })
          })
        )
      }
      if (type === 'sse') {
        const postResponse = new AsyncLocalStorage<{ status?: number; statusText?: string }>()
        const sseFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          const store = postResponse.getStore()
          const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
          const reqHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
          const isJsonPost =
            Boolean(store) &&
            method === 'POST' &&
            (reqHeaders.get('content-type')?.toLowerCase().includes('application/json') ?? false)
          if (isJsonPost && store) {
            store.status = undefined
            store.statusText = undefined
          }
          const response = await oauthFetch(input, init)
          if (isJsonPost && store) {
            // SSEClientTransport routes 401 through authProvider instead of throwing its plain POST Error.
            if (response.status === 401 && useOAuth) {
              store.status = undefined
              store.statusText = undefined
            } else {
              store.status = response.status
              store.statusText = response.statusText
            }
          }
          return response
        }
        const transport = new SSEClientTransport(serverUrl, {
          fetch: sseFetch,
          ...(useOAuth ? { authProvider: transportAuthProvider } : { requestInit: { headers: requestHeaders } })
        })
        const wire: Transport = transport
        const send = wire.send.bind(wire)
        wire.send = (message, options) => {
          const state: { status?: number; statusText?: string } = {}
          return postResponse.run(state, async () => {
            try {
              return await send(message, options)
            } catch (error) {
              if (
                error instanceof Error &&
                error.constructor === Error &&
                state.status !== undefined &&
                (state.status < 200 || state.status >= 300)
              ) {
                throw new SdkHttpError(
                  SdkErrorCode.SendFailed,
                  error.message,
                  { status: state.status, statusText: state.statusText ?? '' },
                  { cause: error }
                )
              }
              throw error
            }
          })
        }
        return wrapOAuthTransport(transport)
      }
      throw new Error(`Unsupported URL transport: ${type}`)
    }

    if (!server.command) {
      throw new McpConfigurationError('Either baseUrl or command must be provided')
    }

    const { launch, loginShellEnv, serverEnv } = await resolveStdioLaunch({
      server,
      args,
      logger: loggerService.withContext('ExternalMcpConnection', { serverId: server.id }),
      signal: initialAuthorization.signal
    })
    if (launch.unavailableReason) throw new McpConfigurationError(launch.unavailableReason)
    if (launch.resolution === 'unresolved') {
      log.warn('Could not resolve the stdio command; attempting the configured command', { command: launch.command })
    }
    Object.assign(serverEnv, launch.env, getBuiltinAutoInstallEnv(server))
    if (launch.command.includes('bun')) removeEnvProxy(loginShellEnv)

    const cwd = server.cwd || server.dxtPath
    if (server.installSource === 'plugin' && server.sourcePluginId) {
      const pluginDataDir = path.resolve(application.getPath('feature.plugins.data', server.sourcePluginId))
      const relCwd = cwd ? path.relative(pluginDataDir, path.resolve(cwd)) : null
      if (relCwd !== null && !isOutsidePath(relCwd)) {
        await fs.promises.mkdir(path.resolve(cwd!), { recursive: true })
      } else if (serverEnv.PLUGIN_DATA && path.resolve(serverEnv.PLUGIN_DATA) === pluginDataDir) {
        await fs.promises.mkdir(pluginDataDir, { recursive: true })
      }
    }
    const parameters: StdioServerParameters = {
      command: launch.command,
      args: launch.args,
      env: buildStdioEnvironment(loginShellEnv, serverEnv),
      stderr: 'pipe',
      ...(cwd ? { cwd } : {})
    }
    const transport = new StdioClientTransport(parameters)
    transport.stderr?.on('data', (data) => log.stdio(data.toString().trim()))
    return transport
  }

  let callbackServer: CallBackServer | undefined
  authProvider.prepareAuthorization = createOAuthCallbackPreparer(
    authProvider,
    () => callbackServer,
    (next) => {
      callbackServer = next
    }
  )
  authProvider.onAuthorizationUrl = ({ url, browserOpened }) => {
    if (!connecting) return
    onAuthorizationStarted?.({
      authorizationUrl: url,
      browserOpenFailed: !browserOpened,
      submitCallbackUrl: (rawUrl: string) => {
        if (!callbackServer) throw new Error(t('settings.mcp.oauth.callback.no_pending'))
        callbackServer.submitCallbackUrl(rawUrl)
      }
    })
  }

  const releasePendingAuthorization = async (operation: AuthOperation, reason: unknown): Promise<void> => {
    const callback = callbackServer
    callbackServer = undefined
    await callback?.close().catch(() => undefined)
    if (operation.lease) {
      const lease = operation.lease
      operation.lease = undefined
      lease.finish(reason)
    }
  }

  const authenticate = async (_transport: UrlTransport, operation: AuthOperation): Promise<void> => {
    const callback = callbackServer
    const lease = operation.lease
    if (!callback || !lease || !serverUrl || !oauthFetch) throw new UnauthorizedError()
    try {
      const params = await callback.waitForAuthCallback(300_000, lease.signal)
      await authProvider.validateCallbackState(params)
      lease.signal.throwIfAborted()
      await finishOAuthAuthorizationCallback({
        authProvider,
        params,
        serverUrl,
        fetchFn: oauthFetch,
        challenge: lastChallenge
      })
      await callback.close()
      callbackServer = undefined
      lease.finish()
    } catch (error) {
      await callback.close().catch(() => undefined)
      callbackServer = undefined
      lease.finish(error)
      throw error
    } finally {
      operation.lease = undefined
    }
  }

  function wrapOAuthTransport<T extends UrlTransport>(transport: T): T {
    if (!useOAuth) return transport
    const wire: Transport = transport
    const send = wire.send.bind(wire)
    wire.send = (message, options) => {
      if (connecting) return send(message, options)
      const operation: AuthOperation = {
        signal: AbortSignal.any([lifetime.signal, ...(options?.requestSignal ? [options.requestSignal] : [])])
      }
      return authOperations.run(operation, () =>
        authProvider.withAuthorizationFlow(async () => {
          for (let attempt = 0; ; attempt++) {
            operation.signal.throwIfAborted()
            try {
              return await send(message, options)
            } catch (error) {
              // These errors arise from a rejected HTTP auth challenge, before the tool was accepted.
              if (attempt < 2 && error instanceof McpAuthorizationCompleted) {
                authProvider.reloadCredentials()
                continue
              }
              if (attempt < 2 && UnauthorizedError.isInstance(error) && operation.lease) {
                await authenticate(transport, operation)
                continue
              }
              if (operation.lease) {
                await releasePendingAuthorization(operation, error)
              }
              throw error
            }
          }
        })
      )
    }
    return transport
  }

  const finishConnection = (connection: ClientMcpConnection): McpConnection => {
    connected = true
    connecting = false
    activeConnection = connection
    connection.addCloseHook(async () => {
      lifetime.abort()
      authProvider.prepareAuthorization = undefined
      authProvider.beginAuthorization = undefined
      authProvider.onAuthorizationUrl = undefined
      await callbackServer?.close().catch(() => undefined)
      callbackServer = undefined
    })
    return connection
  }

  const isUrlTransport = (transport: Transport): transport is UrlTransport =>
    transport instanceof SSEClientTransport || transport instanceof StreamableHTTPClientTransport

  const connectWithOAuth = async (
    candidate: McpServerType | undefined,
    versionMode: 'auto' | 'legacy',
    usePrior = false
  ): Promise<{ connection: ClientMcpConnection; authenticated: boolean }> => {
    let connection = createClient(appVersion, events, versionMode)
    activeConnection = connection
    let transport = await createTransport(candidate)
    const stdio = transport instanceof StdioClientTransport ? transport : undefined
    const waitForRejectedChild = stdio && usePrior ? observeLegacyHandshake(stdio) : undefined
    const { signal } = initialAuthorization
    // The SDK's disposable probe ignores the request signal, but observes close() on the session transport.
    const stopProbe = () => void stdio?.close().catch(() => undefined)
    try {
      if (stdio) {
        signal.throwIfAborted()
        signal.addEventListener('abort', stopProbe, { once: true })
      }
      await authProvider.withAuthorizationFlow(() =>
        connection.connect(transport, {
          timeout: connectTimeoutMs,
          signal,
          prior: usePrior ? { kind: 'legacy' } : undefined
        })
      )
      if (stdio) signal.throwIfAborted()
      return { connection, authenticated: false }
    } catch (error) {
      if (
        isUrlTransport(transport) &&
        ((callbackServer && UnauthorizedError.isInstance(error)) || error instanceof McpAuthorizationCompleted)
      ) {
        try {
          if (error instanceof McpAuthorizationCompleted) authProvider.reloadCredentials()
          else await authenticate(transport, initialAuthorization)
          interactiveAuthAvailable = false
          await connection.close().catch(() => undefined)
          connection = createClient(appVersion, events, versionMode)
          activeConnection = connection
          transport = await createTransport(candidate)
          await authProvider.withAuthorizationFlow(() =>
            connection.connect(transport, { timeout: connectTimeoutMs, signal: initialAuthorization.signal })
          )
          return { connection, authenticated: true }
        } catch (oauthError) {
          await connection.close().catch(() => undefined)
          throw oauthError
        }
      }
      await connection.close().catch(() => undefined)
      if (stdio) signal.throwIfAborted()
      await waitForRejectedChild?.(error, signal)
      throw error
    } finally {
      if (stdio) signal.removeEventListener('abort', stopProbe)
    }
  }

  try {
    const candidates = transportCandidates(server) ?? [undefined]
    let lastError: unknown

    for (const candidate of candidates) {
      try {
        const { connection, authenticated } =
          stdioServerKey && !server.baseUrl && versionMode === 'auto'
            ? await connectWithStdioHint(
                server.id,
                stdioServerKey,
                appVersion,
                initialAuthorization.signal,
                (usePrior) => connectWithOAuth(candidate, versionMode, usePrior)
              )
            : await connectWithOAuth(candidate, versionMode)
        if (authenticated) log.info('Server authenticated', { era: connection.era })
        else log.info('Server connected', { era: connection.era, serverVersion: connection.serverVersion })
        return finishConnection(connection)
      } catch (error) {
        lastError = error
        await releasePendingAuthorization(initialAuthorization, error)

        if (
          versionMode === 'auto' &&
          isLegacyProbeRejection(error) &&
          !initialAuthorization.signal.aborted &&
          Boolean(server.baseUrl)
        ) {
          log.warn('Server rejected probe; retrying in legacy mode', {
            status: SdkHttpError.isInstance(error) ? error.status : undefined,
            message: error.message
          })
          authorizationAttempted = false
          try {
            const { connection, authenticated } = await connectWithOAuth(candidate, 'legacy')
            if (authenticated) log.info('Server authenticated', { era: connection.era })
            else log.info('Server connected', { era: connection.era, serverVersion: connection.serverVersion })
            return finishConnection(connection)
          } catch (legacyError) {
            await releasePendingAuthorization(initialAuthorization, legacyError)
            if (candidate && candidate !== candidates.at(-1) && isTransportFallbackError(legacyError, candidate)) {
              lastError = legacyError
              log.warn('Transport mismatch; trying fallback', { candidate })
              continue
            }
            if (
              authorizationAttempted ||
              UnauthorizedError.isInstance(legacyError) ||
              legacyError instanceof McpAuthorizationCompleted
            ) {
              throw legacyError
            }
            log.warn('Legacy retry failed', legacyError)
            throw error
          }
        }
        if (candidate && candidate !== candidates.at(-1) && isTransportFallbackError(error, candidate)) {
          log.warn('Transport mismatch; trying fallback', { candidate })
          continue
        }
        throw error
      }
    }

    throw lastError ?? new Error('Failed to connect to MCP server')
  } finally {
    if (!connected) {
      lifetime.abort()
      await releasePendingAuthorization(initialAuthorization, new Error('MCP connection authorization failed'))
      authProvider.prepareAuthorization = undefined
      authProvider.beginAuthorization = undefined
      authProvider.onAuthorizationUrl = undefined
    }
  }
}

export const externalMcpConnectionInternals = {
  isLegacyProbeRejection,
  isTransportFallbackError,
  transportCandidates,
  prefersOAuth
}
