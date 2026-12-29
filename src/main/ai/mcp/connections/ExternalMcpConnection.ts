import { EventEmitter } from 'events'
import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  auth,
  type AuthResult,
  computeScopeUnion,
  isStrictScopeSuperset,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  SseError,
  StreamableHTTPClientTransport,
  type Transport,
  UnauthorizedError
} from '@modelcontextprotocol/client'
import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/client/stdio'
import { net } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { isOutsidePath } from '@main/utils/file'
import { defaultAppHeaders, mergeHeaders } from '@main/utils/http'
import { removeEnvProxy } from '@main/utils/processRunner'
import type { McpServer, McpServerType } from '@shared/data/types/mcpServer'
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
import { oauthServerUrlHash } from '../oauth/storage'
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

function createOAuthFetch(
  serverUrl: URL,
  fallbackAuthorization?: string
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = input.toString()
    let requestInit = init
    if (fallbackAuthorization && target === serverUrl.href) {
      const merged = new Headers(init?.headers)
      if (!merged.has('authorization')) {
        merged.set('authorization', fallbackAuthorization)
        requestInit = { ...init, headers: merged }
      }
    }
    try {
      return await net.fetch(target, requestInit)
    } catch (error) {
      throw normalizeMcpTransportError(error)
    }
  }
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
  onAuthorizationStarted?: () => void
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
  const authProvider = new McpOAuthClientProvider({
    serverUrlHash: oauthServerUrlHash(server.baseUrl)
  })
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

  const headers = mergeHeaders(defaultAppHeaders(), server.headers)
  const fallbackAuthorization = prefersOAuth(server) ? headers.authorization : undefined
  const fetchFn = createOAuthFetch(serverUrl, fallbackAuthorization)
  let authError: unknown
  try {
    const existingTokens = await authProvider.tokens()
    const scope = computeScopeUnion(existingTokens?.scope, requiredScope)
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
      const code = params.get('code')
      if (!code) throw new UnauthorizedError(t('settings.mcp.oauth.not_completed'))
      const iss = params.get('iss') ?? undefined
      await authProvider.withAuthorizationCallback(() =>
        auth(authProvider, {
          serverUrl,
          authorizationCode: code,
          iss,
          scope,
          resourceMetadataUrl,
          fetchFn
        })
      )
    })
    log?.info('Completed OAuth scope step-up authorization', {
      requiredScope: requiredScope ?? null,
      grantedScope: (await authProvider.tokens())?.scope ?? null
    })
  } catch (error) {
    authError = error
    throw error
  } finally {
    authProvider.prepareAuthorization = undefined
    authProvider.beginAuthorization = undefined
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
  onAuthorizationStarted?: () => void
  signal?: AbortSignal
}): Promise<McpConnection> {
  const authProvider = new McpOAuthClientProvider({
    serverUrlHash: oauthServerUrlHash(server.baseUrl || '')
  })
  const headers = mergeHeaders(defaultAppHeaders(), server.headers)
  const useOAuth = prefersOAuth(server)
  const fallbackAuthorization = useOAuth ? headers.authorization : undefined
  // Keep fallback Bearer out of `requestInit.headers` so the SDK's OAuth `/token` requests stay public-client.
  const requestHeaders = useOAuth
    ? Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'authorization'))
    : headers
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
    if (server.baseUrl) {
      const serverUrl = new URL(server.baseUrl)
      const fetchUrl = createOAuthFetch(serverUrl, fallbackAuthorization)
      const type = typeOverride ?? server.type ?? 'sse'
      if (type === 'streamableHttp') {
        return wrapOAuthTransport(
          new StreamableHTTPClientTransport(serverUrl, {
            fetch: fetchUrl,
            requestInit: { headers: requestHeaders },
            ...(useOAuth ? { authProvider, onInsufficientScope: 'throw' as const } : {})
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
          const response = await fetchUrl(input, init)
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
          requestInit: { headers: requestHeaders },
          ...(useOAuth ? { authProvider } : {})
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

  const authenticate = async (transport: UrlTransport, operation: AuthOperation): Promise<void> => {
    const callback = callbackServer
    const lease = operation.lease
    if (!callback || !lease) throw new UnauthorizedError()
    try {
      const params = await callback.waitForAuthCallback(300_000, lease.signal)
      await authProvider.validateCallbackState(params)
      lease.signal.throwIfAborted()
      await authProvider.withAuthorizationCallback(() => transport.finishAuth(params))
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
    }
  }
}

export const externalMcpConnectionInternals = {
  isLegacyProbeRejection,
  isTransportFallbackError,
  transportCandidates,
  prefersOAuth
}
