import fs from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import {
  InsufficientScopeError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError
} from '@modelcontextprotocol/client'
import { createMcpHandler, Server } from '@modelcontextprotocol/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock, openMock } = vi.hoisted(() => ({ fetchMock: vi.fn(), openMock: vi.fn() }))
vi.mock('open', () => ({ default: openMock }))
vi.mock('electron', () => ({
  app: {
    getLocale: () => 'en-US',
    getPreferredSystemLanguages: () => ['en-US']
  },
  net: { fetch: fetchMock },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

import { application } from '@application'
import type { McpServer } from '@shared/data/types/mcpServer'
import { shouldReportFailure } from '@shared/utils/errorReporting'

import { classifyMcpFailure } from '../../failureFacts'
import { McpAuthorizationCompleted, McpOAuthCoordinator } from '../../oauth/McpOAuthCoordinator'
import {
  DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL,
  DEFAULT_MCP_OAUTH_REDIRECT_URL,
  MCP_OAUTH_CLIENT_METADATA_URL_ENV,
  McpOAuthClientProvider
} from '../../oauth/provider'
import { oauthServerUrlHash } from '../../oauth/storage'
import {
  authorizeExternalMcpScope,
  createExternalMcpConnection,
  externalMcpConnectionInternals
} from '../ExternalMcpConnection'
import { fetchMcpHandler } from './fetchMcpHandler'

const probeRejectionBody = JSON.stringify({
  jsonRpcError: {
    code: -32603,
    message: 'Failed to handle request: Missing handler for request type: server/discover'
  },
  cause: null,
  localizedMessage: 'Failed to handle request',
  message: 'Failed to handle request'
})

const events = {
  toolsChanged: vi.fn(),
  promptsChanged: vi.fn(),
  resourcesChanged: vi.fn(),
  resourceUpdated: vi.fn(),
  log: vi.fn()
}

const server = {
  id: 'mx-ds-mcp',
  name: 'mx-ds-mcp',
  baseUrl: 'https://mx-ds-mcp.test/mcp',
  type: 'streamableHttp',
  headers: { Authorization: 'Bearer fixture' },
  isActive: true
} as McpServer

const createLog = () => ({ info: vi.fn(), warn: vi.fn(), stdio: vi.fn() })

function createLegacyHandler() {
  return createMcpHandler(
    () => {
      const mcp = new Server({ name: 'mx-ds-mcp', version: '1' }, { capabilities: { tools: {} } })
      mcp.setRequestHandler('tools/list', async () => ({
        tools: [{ name: 'mx_quote', inputSchema: { type: 'object' } }]
      }))
      return mcp
    },
    { legacy: 'stateless' }
  )
}

beforeEach(() => {
  fetchMock.mockReset()
  openMock.mockReset()
})

describe('ExternalMcpConnection transport fallback policy', () => {
  it.each(['auto', 'legacy'] as const)(
    'keeps a real refused TCP connection local during the %s handshake',
    async (mode) => {
      const listener = createServer()
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
      const port = (listener.address() as AddressInfo).port
      await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())))
      const methods: string[] = []
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        if (request.method === 'POST') {
          const method = (await request.clone().json()).method
          methods.push(method)
          if (mode === 'legacy' && method === 'server/discover') return new Response(null, { status: 404 })
        }
        return fetch(request)
      })
      const error = await createExternalMcpConnection({
        server: { ...server, baseUrl: `http://127.0.0.1:${port}/mcp` },
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        connectTimeoutMs: 5_000
      }).then(
        (connection) => connection.close(),
        (rejection: unknown) => rejection
      )
      expect(error).toBeInstanceOf(Error)
      expect(methods).toEqual(['server/discover', 'initialize'])
      const codes: unknown[] = []
      const seen = new Set<object>()
      let cause = error
      while (cause && typeof cause === 'object' && !seen.has(cause)) {
        seen.add(cause)
        if ('code' in cause) codes.push(cause.code)
        cause = 'cause' in cause ? cause.cause : undefined
      }
      expect(codes).toContain('ECONNREFUSED')
      expect(classifyMcpFailure(error, true)).toMatchObject({
        source: 'environment',
        kind: 'expected',
        reason: 'transport_unavailable'
      })
      expect(shouldReportFailure(classifyMcpFailure(error, false))).toBe(true)
    }
  )

  it.each([
    { error: new Error('net::ERR_CONNECTION_REFUSED'), eligible: false },
    { error: new TypeError('net::ERR_CONNECTION_REFUSED'), eligible: true },
    { error: new TypeError('Cannot read properties of undefined'), eligible: true },
    {
      error: new TypeError('Cannot read properties of undefined with a transport cause', {
        cause: Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' })
      }),
      eligible: true
    },
    {
      error: new Error('Request assembly failed with a nested TypeError', {
        cause: new TypeError('Cannot read properties of undefined', {
          cause: Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' })
        })
      }),
      eligible: true
    },
    {
      error: new ReferenceError('Network handler is undefined', {
        cause: Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' })
      }),
      eligible: true
    },
    {
      error: new SyntaxError('Invalid request data', {
        cause: Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' })
      }),
      eligible: true
    },
    {
      error: new SdkError(SdkErrorCode.NotConnected, 'Not connected', undefined, {
        cause: Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' })
      }),
      eligible: true
    }
  ])(
    'retains network provenance without hiding programming errors: $error.name $error.message',
    async ({ error, eligible }) => {
      fetchMock.mockRejectedValueOnce(error)
      const failure = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        connectTimeoutMs: 5_000
      }).then(
        (connection) => connection.close(),
        (rejection: unknown) => rejection
      )
      expect(failure).toBeInstanceOf(Error)
      expect(shouldReportFailure(classifyMcpFailure(failure, true))).toBe(eligible)
      expect(shouldReportFailure(classifyMcpFailure(failure, false))).toBe(true)
    }
  )

  it('coalesces authorization before credentials can be overwritten and releases failed attempts', async () => {
    const coordinator = new McpOAuthCoordinator()
    const controller = new AbortController()
    const first = await coordinator.begin('target', controller.signal)
    const concurrent = coordinator.begin('target', controller.signal)
    first.finish()
    await expect(concurrent).rejects.toBeInstanceOf(McpAuthorizationCompleted)
    const retry = await coordinator.begin('target', controller.signal)
    const waiting = coordinator.begin('target', controller.signal)
    controller.abort(new Error('cancelled'))
    await expect(waiting).rejects.toThrow('cancelled')
    expect(retry.signal.aborted).toBe(true)
    const fresh = await coordinator.begin('target', new AbortController().signal)
    coordinator.close()
    expect(fresh.signal.aborted).toBe(true)
  })
  it('tries the configured URL transport before its compatibility fallback', () => {
    const server = {
      baseUrl: 'https://example.com/mcp',
      type: 'sse'
    } as McpServer
    expect(externalMcpConnectionInternals.transportCandidates(server)).toEqual(['sse', 'streamableHttp'])

    server.type = 'streamableHttp'
    expect(externalMcpConnectionInternals.transportCandidates(server)).toEqual(['streamableHttp', 'sse'])
  })

  it('falls back only for endpoint-shape mismatch status codes', () => {
    expect(
      externalMcpConnectionInternals.isTransportFallbackError(
        new SdkHttpError(SdkErrorCode.ClientHttpFailedToOpenStream, 'HTTP request failed', { status: 405 })
      )
    ).toBe(true)
    expect(
      externalMcpConnectionInternals.isTransportFallbackError(
        new SdkHttpError(SdkErrorCode.SendFailed, 'Session not found', { status: 404 }),
        'sse'
      )
    ).toBe(false)
    expect(
      externalMcpConnectionInternals.isTransportFallbackError(
        new SdkHttpError(SdkErrorCode.SendFailed, 'Method not allowed', { status: 405 }),
        'sse'
      )
    ).toBe(true)
    expect(
      externalMcpConnectionInternals.isTransportFallbackError(
        new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, 'Unauthorized', { status: 401 })
      )
    ).toBe(false)
    expect(externalMcpConnectionInternals.isTransportFallbackError(new Error('network unavailable'))).toBe(false)
  })

  it('keeps OAuth enabled only for the built-in QVeris server when an API-key Bearer header is configured', () => {
    const qveris: McpServer = {
      id: 'qveris-builtin',
      name: '@cherry/qveris',
      installSource: 'builtin',
      headers: { Authorization: 'Bearer fixture' },
      isActive: true
    }
    expect(externalMcpConnectionInternals.prefersOAuth(qveris)).toBe(true)
    expect(externalMcpConnectionInternals.prefersOAuth({ ...qveris, headers: {} })).toBe(true)
    expect(externalMcpConnectionInternals.prefersOAuth({ ...qveris, installSource: 'manual' })).toBe(false)
    expect(externalMcpConnectionInternals.prefersOAuth({ ...qveris, name: 'manual-server' })).toBe(false)
  })

  it('prefers OAuth tokens over QVeris API key fallback and never leaks the API key to OAuth endpoints', async () => {
    const oauthDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qveris-oauth-test-'))
    const getPathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key: string, filename?: string) =>
        key === 'feature.mcp.oauth'
          ? path.resolve(oauthDir, filename ?? '')
          : path.resolve('/mock', key, filename ?? '')
      )
    const qverisUrl = 'https://mcp.qveris.ai/mcp'
    const authIssuer = 'https://auth.qveris.ai'
    const qverisServer: McpServer = {
      id: 'qveris-1',
      name: '@cherry/qveris',
      installSource: 'builtin',
      type: 'streamableHttp',
      baseUrl: qverisUrl,
      headers: { APP: 'Cherry Studio', Authorization: 'Bearer fallback-api-key' },
      isActive: true
    }

    const handler = createLegacyHandler()
    try {
      const mcpAuthHeaders: Array<string | null> = []
      const oauthAuthHeaders: Array<{ url: string; authorization: string | null }> = []

      // 1. No cached OAuth token + server rejects fallback API key with 401 -> OAuth discovery runs
      //    without leaking `Authorization: Bearer fallback-api-key` to discovery/registration/token endpoints.
      const seedProvider = new McpOAuthClientProvider({
        serverUrlHash: oauthServerUrlHash(qverisUrl),
        configDir: oauthDir
      })
      await seedProvider.saveClientInformation(
        { client_id: 'public-client', issuer: authIssuer },
        { issuer: authIssuer }
      )
      await seedProvider.saveTokens(
        {
          access_token: 'expired-oauth-token',
          refresh_token: 'refresh-1',
          token_type: 'Bearer',
          issuer: authIssuer
        },
        { issuer: authIssuer }
      )

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const url = request.url
        const authHeader = request.headers.get('authorization')

        if (url === qverisUrl) {
          mcpAuthHeaders.push(authHeader)
          if (authHeader !== 'Bearer fresh-oauth-token') {
            return new Response(null, {
              status: 401,
              headers: {
                'WWW-Authenticate':
                  'Bearer resource_metadata="https://mcp.qveris.ai/.well-known/oauth-protected-resource/mcp"'
              }
            })
          }
          return fetchMcpHandler(handler, input, init)
        }

        oauthAuthHeaders.push({ url, authorization: authHeader })
        if (url === 'https://mcp.qveris.ai/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: qverisUrl, authorization_servers: [authIssuer] })
        }
        if (url === `${authIssuer}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: authIssuer,
            authorization_endpoint: `${authIssuer}/oauth/authorize`,
            token_endpoint: `${authIssuer}/oauth/token`,
            registration_endpoint: `${authIssuer}/oauth/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256']
          })
        }
        if (url === `${authIssuer}/oauth/token`) {
          // Real QVeris AS rejects `/oauth/token` with 401 invalid_client if any Bearer header is present.
          if (authHeader) {
            return Response.json(
              { error: 'invalid_client', error_description: 'HTTP Basic client authentication is required' },
              { status: 401 }
            )
          }
          return Response.json({
            access_token: 'fresh-oauth-token',
            refresh_token: 'refresh-2',
            token_type: 'Bearer'
          })
        }
        throw new Error(`Unexpected request: ${url}`)
      })

      const refreshedConnection = await createExternalMcpConnection({
        server: qverisServer,
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        allowInteractiveAuthorization: false,
        connectTimeoutMs: 5_000
      })
      try {
        expect((await refreshedConnection.listTools()).map((tool) => tool.name)).toContain('mx_quote')
        // Cached OAuth token took priority over `fallback-api-key`, then refreshed cleanly to `fresh-oauth-token`.
        expect(mcpAuthHeaders[0]).toBe('Bearer expired-oauth-token')
        expect(mcpAuthHeaders).toContain('Bearer fresh-oauth-token')
        expect(mcpAuthHeaders).not.toContain('Bearer fallback-api-key')
        expect(oauthAuthHeaders.length).toBeGreaterThan(0)
        expect(oauthAuthHeaders.every((entry) => entry.authorization === null)).toBe(true)
      } finally {
        await refreshedConnection.close()
      }

      // 2. When no OAuth session exists yet, QVeris falls back to `QVERIS_API_KEY` on the MCP endpoint;
      //    if that key is rejected with 401 in background mode, OAuth discovery still stays clean and yields UnauthorizedError.
      await seedProvider.invalidateCredentials('all')
      mcpAuthHeaders.length = 0
      oauthAuthHeaders.length = 0

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const url = request.url
        const authHeader = request.headers.get('authorization')

        if (url === qverisUrl) {
          mcpAuthHeaders.push(authHeader)
          if (authHeader === 'Bearer valid-fallback-key') {
            return fetchMcpHandler(handler, input, init)
          }
          return new Response(null, {
            status: 401,
            headers: {
              'WWW-Authenticate':
                'Bearer resource_metadata="https://mcp.qveris.ai/.well-known/oauth-protected-resource/mcp"'
            }
          })
        }

        oauthAuthHeaders.push({ url, authorization: authHeader })
        if (url === 'https://mcp.qveris.ai/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: qverisUrl, authorization_servers: [authIssuer] })
        }
        if (url === `${authIssuer}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: authIssuer,
            authorization_endpoint: `${authIssuer}/oauth/authorize`,
            token_endpoint: `${authIssuer}/oauth/token`,
            registration_endpoint: `${authIssuer}/oauth/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256']
          })
        }
        if (url === `${authIssuer}/oauth/register`) {
          return Response.json({ ...seedProvider.clientMetadata, client_id: 'registered-client' })
        }
        throw new Error(`Unexpected request: ${url}`)
      })

      await expect(
        createExternalMcpConnection({
          server: qverisServer,
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          allowInteractiveAuthorization: false,
          connectTimeoutMs: 5_000
        })
      ).rejects.toSatisfy((err) => UnauthorizedError.isInstance(err))
      expect(mcpAuthHeaders[0]).toBe('Bearer fallback-api-key')
      expect(oauthAuthHeaders.every((entry) => entry.authorization === null)).toBe(true)

      const fallbackConnection = await createExternalMcpConnection({
        server: { ...qverisServer, headers: { APP: 'Cherry Studio', Authorization: 'Bearer valid-fallback-key' } },
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        allowInteractiveAuthorization: false,
        connectTimeoutMs: 5_000
      })
      await fallbackConnection.close()
    } finally {
      getPathSpy.mockRestore()
      await handler.close()
      await fs.rm(oauthDir, { recursive: true, force: true })
    }
  })
})

describe('ExternalMcpConnection legacy probe rejection', () => {
  it('connects and lists tools when a legacy server rejects server/discover with HTTP 500', async () => {
    const handler = createLegacyHandler()
    const log = createLog()
    let rejectedProbes = 0
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') {
        rejectedProbes++
        return new Response(probeRejectionBody, { status: 500 })
      }
      return fetchMcpHandler(handler, input, init)
    })
    try {
      const connection = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log,
        connectTimeoutMs: 5_000
      })
      try {
        expect(connection.era).toBe('legacy')
        expect((await connection.listTools()).map((tool) => tool.name)).toContain('mx_quote')
        expect(rejectedProbes).toBeGreaterThan(0)
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('legacy'), expect.anything())
      } finally {
        await connection.close()
      }
    } finally {
      await handler.close()
    }
  })

  it('connects as legacy when server/discover returns an HTML 5xx body', async () => {
    const handler = createLegacyHandler()
    const log = createLog()
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') {
        return new Response('<html>502 Bad Gateway</html>', { status: 500 })
      }
      return fetchMcpHandler(handler, input, init)
    })
    try {
      const connection = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log,
        connectTimeoutMs: 5_000
      })
      try {
        expect(connection.era).toBe('legacy')
        expect((await connection.listTools()).map((tool) => tool.name)).toContain('mx_quote')
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('legacy'), expect.anything())
      } finally {
        await connection.close()
      }
    } finally {
      await handler.close()
    }
  })

  it('connects as legacy when server/discover returns a bare empty 5xx body', async () => {
    const handler = createLegacyHandler()
    const log = createLog()
    let rejectedProbes = 0
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') {
        rejectedProbes++
        return new Response(null, {
          status: 500,
          headers: { 'content-type': 'application/json;charset=utf-8' }
        })
      }
      return fetchMcpHandler(handler, input, init)
    })
    try {
      const connection = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log,
        connectTimeoutMs: 5_000
      })
      try {
        expect(connection.era).toBe('legacy')
        expect((await connection.listTools()).map((tool) => tool.name)).toContain('mx_quote')
        expect(rejectedProbes).toBeGreaterThan(0)
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('legacy'), expect.anything())
      } finally {
        await connection.close()
      }
    } finally {
      await handler.close()
    }
  })

  it('returns the original probe error if the legacy handshake also fails', async () => {
    const handler = createLegacyHandler()
    const log = createLog()
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST') {
        const method = (await request.clone().json()).method
        if (method === 'server/discover') return new Response(probeRejectionBody, { status: 500 })
        if (method === 'initialize') return new Response('<html>502 Bad Gateway</html>', { status: 502 })
      }
      return fetchMcpHandler(handler, input, init)
    })
    try {
      const error = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log,
        connectTimeoutMs: 5_000
      }).then(
        () => null,
        (rejection: unknown) => rejection
      )
      expect(SdkHttpError.isInstance(error)).toBe(true)
      expect(error).toMatchObject({ code: SdkErrorCode.EraNegotiationFailed, status: 500 })
      expect(log.warn).toHaveBeenCalledWith('Legacy retry failed', expect.anything())
    } finally {
      await handler.close()
    }
  })

  it('keeps a modern server on the modern connection path', async () => {
    const handler = createMcpHandler(
      () => new Server({ name: 'modern-mcp', version: '1' }, { capabilities: { tools: {} } }),
      { legacy: 'reject' }
    )
    const log = createLog()
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
      fetchMcpHandler(handler, input, init)
    )
    try {
      const connection = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log,
        connectTimeoutMs: 5_000
      })
      try {
        expect(connection.era).toBe('modern')
        expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('legacy'), expect.anything())
      } finally {
        await connection.close()
      }
    } finally {
      await handler.close()
    }
  })

  it('initializes directly when legacy mode is requested', async () => {
    const handler = createLegacyHandler()
    const methods: string[] = []
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST') methods.push((await request.clone().json()).method)
      return fetchMcpHandler(handler, request)
    })
    try {
      const connection = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        connectTimeoutMs: 5_000,
        versionMode: 'legacy'
      })
      try {
        expect(connection.era).toBe('legacy')
        await expect(connection.listTools()).resolves.toMatchObject([{ name: 'mx_quote' }])
        expect(methods.filter((method) => !method.startsWith('notifications/'))).toEqual(['initialize', 'tools/list'])
      } finally {
        await connection.close()
      }
    } finally {
      await handler.close()
    }
  })

  it('connects and lists tools as legacy when server/discover closes without an HTTP response', async () => {
    const handler = createLegacyHandler()
    const methods: string[] = []
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST') {
        const method = (await request.clone().json()).method
        methods.push(method)
        if (method === 'server/discover') throw new Error('net::ERR_EMPTY_RESPONSE')
      }
      return fetchMcpHandler(handler, input, init)
    })
    try {
      const connection = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        connectTimeoutMs: 5_000
      })
      try {
        expect(connection.era).toBe('legacy')
        expect((await connection.listTools()).map((tool) => tool.name)).toContain('mx_quote')
        expect(methods.filter((method) => method === 'server/discover')).toHaveLength(1)
        expect(methods.filter((method) => method === 'initialize')).toHaveLength(1)
      } finally {
        await connection.close()
      }
    } finally {
      await handler.close()
    }
  })

  it('returns the original closed-probe error after exactly one failed legacy handshake', async () => {
    const handler = createLegacyHandler()
    const probeError = new Error('net::ERR_EMPTY_RESPONSE')
    const methods: string[] = []
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST') {
        const method = (await request.clone().json()).method
        methods.push(method)
        if (method === 'server/discover') throw probeError
        if (method === 'initialize') return new Response('<html>502 Bad Gateway</html>', { status: 502 })
      }
      return fetchMcpHandler(handler, input, init)
    })
    try {
      const error = await createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        connectTimeoutMs: 5_000
      }).then(
        () => null,
        (rejection: unknown) => rejection
      )
      expect(SdkError.isInstance(error)).toBe(true)
      expect(SdkHttpError.isInstance(error)).toBe(false)
      expect(error).toMatchObject({
        code: SdkErrorCode.EraNegotiationFailed,
        message: expect.stringContaining('net::ERR_EMPTY_RESPONSE'),
        cause: expect.objectContaining({ message: 'net::ERR_EMPTY_RESPONSE' })
      })
      expect(methods).toEqual(['server/discover', 'initialize'])
    } finally {
      await handler.close()
    }
  })

  it('does not retry as legacy when the caller aborts an in-flight probe', async () => {
    const controller = new AbortController()
    const methods: string[] = []
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST') {
        const method = (await request.clone().json()).method
        methods.push(method)
        if (method === 'server/discover') controller.abort(new Error('cancelled'))
      }
      throw new Error('net::ERR_EMPTY_RESPONSE')
    })
    await expect(
      createExternalMcpConnection({
        server,
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        connectTimeoutMs: 5_000,
        signal: controller.signal
      })
    ).rejects.toBeInstanceOf(Error)
    expect(methods).toEqual(['server/discover'])
  })

  it('retries a network failure as legacy once and returns the original probe error', async () => {
    const probeError = new Error('network unavailable')
    const methods: string[] = []
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST') methods.push((await request.clone().json()).method)
      throw probeError
    })
    const error = await createExternalMcpConnection({
      server,
      appVersion: '0.0.0-test',
      events,
      log: createLog(),
      connectTimeoutMs: 5_000
    }).then(
      () => null,
      (rejection: unknown) => rejection
    )
    expect(SdkError.isInstance(error)).toBe(true)
    expect(SdkHttpError.isInstance(error)).toBe(false)
    expect(error).toMatchObject({
      code: SdkErrorCode.EraNegotiationFailed,
      message: expect.stringContaining('network unavailable'),
      cause: probeError
    })
    expect(methods).toEqual(['server/discover', 'initialize'])
  })

  it('keeps HTTP 401 as an authentication failure', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }))
    const error = await createExternalMcpConnection({
      server,
      appVersion: '0.0.0-test',
      events,
      log: createLog(),
      connectTimeoutMs: 5_000
    }).then(
      () => null,
      (rejection: unknown) => rejection
    )
    expect(SdkHttpError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ code: SdkErrorCode.ClientHttpAuthentication, status: 401 })
  })

  it.each([
    ['reporter wrapper', probeRejectionBody],
    ['standard error envelope', '{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"missing handler"}}'],
    ['arbitrary wrapper', '{"problem":{"code":-32000,"message":"unsupported method"}}']
  ])('recognizes a protocol error in the %s', (_name, text) => {
    expect(
      externalMcpConnectionInternals.isLegacyProbeRejection(
        new SdkHttpError(SdkErrorCode.EraNegotiationFailed, 'Probe failed', { status: 500, statusText: '', text })
      )
    ).toBe(true)
  })

  it.each([
    ['HTML body', SdkErrorCode.EraNegotiationFailed, 500, '<html>502 Bad Gateway</html>'],
    ['HTTP error code', SdkErrorCode.EraNegotiationFailed, 500, '{"code":500,"message":"Internal Server Error"}'],
    ['empty body', SdkErrorCode.EraNegotiationFailed, 500, ''],
    ['invalid JSON', SdkErrorCode.EraNegotiationFailed, 500, 'not JSON'],
    ['non-integer error code', SdkErrorCode.EraNegotiationFailed, 500, '{"error":{"code":-32603.5,"message":"bad"}}'],
    ['missing error message', SdkErrorCode.EraNegotiationFailed, 500, '{"error":{"code":-32603}}'],
    ['undefined text', SdkErrorCode.EraNegotiationFailed, 500, undefined]
  ])('recognizes a bare probe 5xx for %s', (_name, code, status, text) => {
    expect(
      externalMcpConnectionInternals.isLegacyProbeRejection(
        new SdkHttpError(code, 'Probe failed', { status, statusText: '', text })
      )
    ).toBe(true)
  })

  it.each([
    ['HTTP 404', SdkErrorCode.EraNegotiationFailed, 404, probeRejectionBody],
    ['HTTP 401', SdkErrorCode.ClientHttpAuthentication, 401, probeRejectionBody],
    ['HTTP 403', SdkErrorCode.ClientHttpForbidden, 403, probeRejectionBody],
    ['authentication code with HTTP 500', SdkErrorCode.ClientHttpAuthentication, 500, probeRejectionBody]
  ])('rejects %s as legacy probe evidence', (_name, code, status, text) => {
    expect(
      externalMcpConnectionInternals.isLegacyProbeRejection(
        new SdkHttpError(code, 'Probe failed', { status, statusText: '', text })
      )
    ).toBe(false)
  })

  it('recognizes a non-HTTP SDK probe failure as legacy probe evidence', () => {
    expect(
      externalMcpConnectionInternals.isLegacyProbeRejection(
        new SdkError(SdkErrorCode.EraNegotiationFailed, 'Version negotiation probe failed: network unavailable')
      )
    ).toBe(true)
  })

  it('rejects bare network errors and SDK timeouts as legacy probe evidence', () => {
    expect(externalMcpConnectionInternals.isLegacyProbeRejection(new Error('network unavailable'))).toBe(false)
    expect(
      externalMcpConnectionInternals.isLegacyProbeRejection(
        new SdkError(SdkErrorCode.RequestTimeout, 'Version negotiation probe timed out')
      )
    ).toBe(false)
  })
})

describe('ExternalMcpConnection OAuth + fallback composition', () => {
  const oauthServerUrl = 'https://oauth-legacy-mcp.test/mcp'
  const oauthIssuer = 'https://auth.oauth-legacy-mcp.test'
  const oauthServer: McpServer = {
    id: 'oauth-legacy-mcp',
    name: 'oauth-legacy-mcp',
    type: 'streamableHttp',
    baseUrl: oauthServerUrl,
    isActive: true
  }

  function mockOAuthEndpoints(url: string): Response | null {
    if (url === 'https://oauth-legacy-mcp.test/.well-known/oauth-protected-resource/mcp') {
      return Response.json({ resource: oauthServerUrl, authorization_servers: [oauthIssuer] })
    }
    if (url === `${oauthIssuer}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: oauthIssuer,
        authorization_endpoint: `${oauthIssuer}/oauth/authorize`,
        token_endpoint: `${oauthIssuer}/oauth/token`,
        registration_endpoint: `${oauthIssuer}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256']
      })
    }
    if (url === `${oauthIssuer}/oauth/register`) {
      return Response.json({
        client_id: 'oauth-legacy-client',
        redirect_uris: ['http://127.0.0.1:12346/oauth/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code']
      })
    }
    if (url === `${oauthIssuer}/oauth/token`) {
      return Response.json({
        access_token: 'fresh-oauth-token',
        refresh_token: 'refresh-1',
        token_type: 'Bearer'
      })
    }
    return null
  }

  function unauthorizedResponse(): Response {
    return new Response(null, {
      status: 401,
      headers: {
        'WWW-Authenticate':
          'Bearer resource_metadata="https://oauth-legacy-mcp.test/.well-known/oauth-protected-resource/mcp"'
      }
    })
  }

  function installInteractiveCallbackOpenMock(): void {
    openMock.mockImplementation(async (rawUrl: string) => {
      const authUrl = new URL(rawUrl)
      const redirectUri = authUrl.searchParams.get('redirect_uri')
      const state = authUrl.searchParams.get('state')
      expect(redirectUri).toBeTruthy()
      expect(state).toBeTruthy()
      const callbackUrl = new URL(redirectUri!)
      callbackUrl.searchParams.set('code', 'oauth-code-1')
      callbackUrl.searchParams.set('state', state!)
      callbackUrl.searchParams.set('iss', oauthIssuer)
      const response = await fetch(callbackUrl)
      expect(response.status).toBe(200)
    })
  }

  async function withTempOAuthDir<T>(fn: () => Promise<T>): Promise<T> {
    const oauthDir = await fs.mkdtemp(path.join(os.tmpdir(), 'external-mcp-oauth-fallback-'))
    const getPathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key: string, filename?: string) =>
        key === 'feature.mcp.oauth'
          ? path.resolve(oauthDir, filename ?? '')
          : path.resolve('/mock', key, filename ?? '')
      )
    try {
      return await fn()
    } finally {
      getPathSpy.mockRestore()
      await fs.rm(oauthDir, { recursive: true, force: true })
    }
  }

  it('falls back to legacy mode when an OAuth-protected legacy server rejects authenticated server/discover with HTTP 500', async () => {
    await withTempOAuthDir(async () => {
      const handler = createLegacyHandler()
      const log = createLog()
      installInteractiveCallbackOpenMock()
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const oauthResponse = mockOAuthEndpoints(request.url)
        if (oauthResponse) return oauthResponse
        if (request.url === oauthServerUrl) {
          if (request.headers.get('authorization') !== 'Bearer fresh-oauth-token') {
            return unauthorizedResponse()
          }
          if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') {
            return new Response(probeRejectionBody, { status: 500 })
          }
          return fetchMcpHandler(handler, input, init)
        }
        throw new Error(`Unexpected request: ${request.url}`)
      })

      try {
        const connection = await createExternalMcpConnection({
          server: oauthServer,
          appVersion: '0.0.0-test',
          events,
          log,
          connectTimeoutMs: 5_000
        })
        try {
          expect(connection.era).toBe('legacy')
          expect((await connection.listTools()).map((tool) => tool.name)).toContain('mx_quote')
          expect(openMock).toHaveBeenCalledTimes(1)
          expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('legacy'), expect.anything())
        } finally {
          await connection.close()
        }
      } finally {
        await handler.close()
      }
    })
  })

  it('completes interactive OAuth when server/discover returns HTTP 500 before auth and legacy initialize returns 401', async () => {
    await withTempOAuthDir(async () => {
      const handler = createLegacyHandler()
      const log = createLog()
      installInteractiveCallbackOpenMock()
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const oauthResponse = mockOAuthEndpoints(request.url)
        if (oauthResponse) return oauthResponse
        if (request.url === oauthServerUrl) {
          if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') {
            return new Response(probeRejectionBody, { status: 500 })
          }
          if (request.headers.get('authorization') !== 'Bearer fresh-oauth-token') {
            return unauthorizedResponse()
          }
          return fetchMcpHandler(handler, input, init)
        }
        throw new Error(`Unexpected request: ${request.url}`)
      })

      try {
        const connection = await createExternalMcpConnection({
          server: oauthServer,
          appVersion: '0.0.0-test',
          events,
          log,
          connectTimeoutMs: 5_000
        })
        try {
          expect(connection.era).toBe('legacy')
          expect((await connection.listTools()).map((tool) => tool.name)).toContain('mx_quote')
          expect(openMock).toHaveBeenCalledTimes(1)
        } finally {
          await connection.close()
        }
      } finally {
        await handler.close()
      }
    })
  })

  it('preserves UnauthorizedError instead of masking it as probe HTTP 500 during non-interactive legacy fallback', async () => {
    await withTempOAuthDir(async () => {
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const oauthResponse = mockOAuthEndpoints(request.url)
        if (oauthResponse) return oauthResponse
        if (request.url === oauthServerUrl) {
          if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') {
            return new Response(probeRejectionBody, { status: 500 })
          }
          return unauthorizedResponse()
        }
        throw new Error(`Unexpected request: ${request.url}`)
      })

      await expect(
        createExternalMcpConnection({
          server: oauthServer,
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          allowInteractiveAuthorization: false,
          connectTimeoutMs: 5_000
        })
      ).rejects.toSatisfy((error) => UnauthorizedError.isInstance(error))
    })
  })

  it('propagates OAuth callback listen errors instead of masking them as probe HTTP 500 during legacy fallback', async () => {
    await withTempOAuthDir(async () => {
      const blocker = createServer()
      await new Promise<void>((resolve, reject) => {
        blocker.once('error', reject)
        blocker.listen(12346, '127.0.0.1', () => resolve())
      })
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const oauthResponse = mockOAuthEndpoints(request.url)
        if (oauthResponse) return oauthResponse
        if (request.url === oauthServerUrl) {
          if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') {
            return new Response(probeRejectionBody, { status: 500 })
          }
          return unauthorizedResponse()
        }
        throw new Error(`Unexpected request: ${request.url}`)
      })

      try {
        const error = await createExternalMcpConnection({
          server: oauthServer,
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          connectTimeoutMs: 5_000
        }).then(
          (connection) => connection.close(),
          (rejection: unknown) => rejection
        )
        expect(error).toBeInstanceOf(Error)
        expect((error as Error & { cause?: NodeJS.ErrnoException }).cause?.code).toBe('EADDRINUSE')
      } finally {
        await new Promise<void>((resolve, reject) => blocker.close((err) => (err ? reject(err) : resolve())))
      }
    })
  })

  it('falls back to the alternate URL transport when authenticated streamableHttp returns HTTP 405 after OAuth', async () => {
    await withTempOAuthDir(async () => {
      const log = createLog()
      const sseFallbackAuthHeaders: Array<string | null> = []
      installInteractiveCallbackOpenMock()
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const oauthResponse = mockOAuthEndpoints(request.url)
        if (oauthResponse) return oauthResponse
        if (request.url === oauthServerUrl) {
          const authHeader = request.headers.get('authorization')
          if (authHeader !== 'Bearer fresh-oauth-token') {
            return unauthorizedResponse()
          }
          if (request.method === 'POST') {
            return new Response('Method Not Allowed', { status: 405 })
          }
          if (request.method === 'GET') {
            sseFallbackAuthHeaders.push(authHeader)
            return new Response('Service Unavailable', { status: 503 })
          }
        }
        throw new Error(`Unexpected request: ${request.url}`)
      })

      await expect(
        createExternalMcpConnection({
          server: oauthServer,
          appVersion: '0.0.0-test',
          events,
          log,
          connectTimeoutMs: 5_000
        })
      ).rejects.toBeInstanceOf(Error)
      expect(openMock).toHaveBeenCalledTimes(1)
      expect(log.warn).toHaveBeenCalledWith('Transport mismatch; trying fallback', { candidate: 'streamableHttp' })
      expect(sseFallbackAuthHeaders).toEqual(['Bearer fresh-oauth-token'])
    })
  })

  it('falls back to the alternate URL transport when server/discover returns HTTP 500, legacy initialize triggers OAuth, and authenticated initialize returns HTTP 405', async () => {
    await withTempOAuthDir(async () => {
      const log = createLog()
      const sseFallbackAuthHeaders: Array<string | null> = []
      installInteractiveCallbackOpenMock()
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const oauthResponse = mockOAuthEndpoints(request.url)
        if (oauthResponse) return oauthResponse
        if (request.url === oauthServerUrl) {
          const authHeader = request.headers.get('authorization')
          if (request.method === 'POST') {
            const method = (await request.clone().json()).method
            if (method === 'server/discover') {
              return new Response(probeRejectionBody, { status: 500 })
            }
            if (authHeader !== 'Bearer fresh-oauth-token') {
              return unauthorizedResponse()
            }
            return new Response('Method Not Allowed', { status: 405 })
          }
          if (request.method === 'GET') {
            sseFallbackAuthHeaders.push(authHeader)
            return new Response('Service Unavailable', { status: 503 })
          }
        }
        throw new Error(`Unexpected request: ${request.url}`)
      })

      await expect(
        createExternalMcpConnection({
          server: oauthServer,
          appVersion: '0.0.0-test',
          events,
          log,
          connectTimeoutMs: 5_000
        })
      ).rejects.toBeInstanceOf(Error)
      expect(openMock).toHaveBeenCalledTimes(1)
      expect(log.warn).toHaveBeenCalledWith('Transport mismatch; trying fallback', { candidate: 'streamableHttp' })
      expect(sseFallbackAuthHeaders).toEqual(['Bearer fresh-oauth-token'])
    })
  })

  it('does not open a second browser sign-in when the server rejects a freshly issued token with no refresh token', async () => {
    await withTempOAuthDir(async () => {
      const seenAuthHeaders: Array<string | null> = []
      installInteractiveCallbackOpenMock()
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        if (request.url === `${oauthIssuer}/oauth/token`) {
          return Response.json({
            access_token: 'rejected-oauth-token',
            token_type: 'Bearer'
          })
        }
        const oauthResponse = mockOAuthEndpoints(request.url)
        if (oauthResponse) return oauthResponse
        if (request.url === oauthServerUrl) {
          if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') {
            return new Response(probeRejectionBody, { status: 500 })
          }
          seenAuthHeaders.push(request.headers.get('authorization'))
          return unauthorizedResponse()
        }
        throw new Error(`Unexpected request: ${request.url}`)
      })

      await expect(
        createExternalMcpConnection({
          server: oauthServer,
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          connectTimeoutMs: 5_000
        })
      ).rejects.toSatisfy((error) => UnauthorizedError.isInstance(error))
      expect(openMock).toHaveBeenCalledTimes(1)
      expect(seenAuthHeaders).toEqual([null, 'Bearer rejected-oauth-token'])
    })
  })

  it('connects via CIMD when the authorization server advertises client_id_metadata_document_supported without a registration endpoint', async () => {
    const previousEnvUrl = process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV]
    delete process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV]
    try {
      await withTempOAuthDir(async () => {
        const handler = createLegacyHandler()
        const tokenRequests: URLSearchParams[] = []
        installInteractiveCallbackOpenMock()
        fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          const url = request.url
          if (url === 'https://oauth-legacy-mcp.test/.well-known/oauth-protected-resource/mcp') {
            return Response.json({ resource: oauthServerUrl, authorization_servers: [oauthIssuer] })
          }
          if (url === `${oauthIssuer}/.well-known/oauth-authorization-server`) {
            return Response.json({
              issuer: oauthIssuer,
              authorization_endpoint: `${oauthIssuer}/oauth/authorize`,
              token_endpoint: `${oauthIssuer}/oauth/token`,
              response_types_supported: ['code'],
              grant_types_supported: ['authorization_code', 'refresh_token'],
              token_endpoint_auth_methods_supported: ['none'],
              code_challenge_methods_supported: ['S256'],
              authorization_response_iss_parameter_supported: true,
              client_id_metadata_document_supported: true
            })
          }
          if (url === `${oauthIssuer}/oauth/token`) {
            const params = new URLSearchParams(await request.clone().text())
            tokenRequests.push(params)
            return Response.json({
              access_token: 'fresh-oauth-token',
              refresh_token: 'refresh-1',
              token_type: 'Bearer'
            })
          }
          if (url === oauthServerUrl) {
            if (request.headers.get('authorization') !== 'Bearer fresh-oauth-token') {
              return unauthorizedResponse()
            }
            return fetchMcpHandler(handler, input, init)
          }
          throw new Error(`Unexpected request: ${url}`)
        })

        try {
          const connection = await createExternalMcpConnection({
            server: oauthServer,
            appVersion: '0.0.0-test',
            events,
            log: createLog(),
            connectTimeoutMs: 5_000
          })
          try {
            expect((await connection.listTools()).map((tool) => tool.name)).toContain('mx_quote')
            expect(openMock).toHaveBeenCalledTimes(1)
            const openedUrl = new URL(openMock.mock.calls[0]?.[0] as string)
            expect(openedUrl.searchParams.get('client_id')).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)
            expect(openedUrl.searchParams.get('redirect_uri')).toBe(DEFAULT_MCP_OAUTH_REDIRECT_URL)
            expect(tokenRequests).toHaveLength(1)
            expect(tokenRequests[0]?.get('client_id')).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)
            expect(tokenRequests[0]?.get('grant_type')).toBe('authorization_code')
          } finally {
            await connection.close()
          }
        } finally {
          await handler.close()
        }
      })
    } finally {
      if (previousEnvUrl === undefined) delete process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV]
      else process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV] = previousEnvUrl
    }
  })

  it('recreates missing plugin data stdio cwd before launching transport', async () => {
    const pluginDataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-stdio-cwd-test-'))
    const missingSubdir = path.join(pluginDataRoot, 'acme-tools', 'work')
    const cwdMarkerFile = path.join(pluginDataRoot, 'observed-cwd.txt')
    const getPathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key: string, filename?: string) =>
        key === 'feature.plugins.data'
          ? path.resolve(pluginDataRoot, filename ?? '')
          : path.resolve('/mock', key, filename ?? '')
      )

    const inlineServerScript = [
      'const fs = require("node:fs");',
      'fs.writeFileSync(process.env.CWD_MARKER, process.cwd(), "utf8");',
      'let buf = "";',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk.toString("utf8");',
      '  const lines = buf.split("\\n");',
      '  buf = lines.pop() || "";',
      '  for (const line of lines) {',
      '    if (!line.trim()) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.id == null) continue;',
      '    const result = msg.method === "initialize"',
      '      ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "cwd-test", version: "1.0.0" } }',
      '      : {};',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
      '  }',
      '});'
    ].join(' ')

    let connection: Awaited<ReturnType<typeof createExternalMcpConnection>> | undefined
    try {
      await expect(fs.stat(missingSubdir)).rejects.toMatchObject({ code: 'ENOENT' })
      connection = await createExternalMcpConnection({
        server: {
          id: 'plugin-stdio-1',
          name: 'Plugin Stdio',
          type: 'stdio',
          installSource: 'plugin',
          sourcePluginId: 'acme-tools',
          command: process.execPath,
          args: ['-e', inlineServerScript],
          cwd: missingSubdir,
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            CWD_MARKER: cwdMarkerFile
          },
          isActive: true
        },
        appVersion: '0.0.0-test',
        events,
        log: createLog(),
        connectTimeoutMs: 5_000
      })

      const stat = await fs.stat(missingSubdir)
      expect(stat.isDirectory()).toBe(true)
      const observedCwd = await fs.readFile(cwdMarkerFile, 'utf8')
      expect(observedCwd).toBe(await fs.realpath(missingSubdir))
    } finally {
      await connection?.close().catch(() => undefined)
      getPathSpy.mockRestore()
      await fs.rm(pluginDataRoot, { recursive: true, force: true })
    }
  })

  it('aborts stdio launch resolution before creating plugin directories when signal is aborted', async () => {
    const pluginDataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-stdio-abort-test-'))
    const missingSubdir = path.join(pluginDataRoot, 'acme-tools', 'work')
    const getPathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key: string, filename?: string) =>
        key === 'feature.plugins.data'
          ? path.resolve(pluginDataRoot, filename ?? '')
          : path.resolve('/mock', key, filename ?? '')
      )

    const controller = new AbortController()
    const abortError = new Error('Connect cancelled before stdio launch')
    controller.abort(abortError)

    try {
      await expect(
        createExternalMcpConnection({
          server: {
            id: 'plugin-stdio-abort-1',
            name: 'Plugin Stdio Abort',
            type: 'stdio',
            installSource: 'plugin',
            sourcePluginId: 'acme-tools',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            cwd: missingSubdir,
            isActive: true
          },
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          connectTimeoutMs: 5_000,
          signal: controller.signal
        })
      ).rejects.toBe(abortError)

      await expect(fs.stat(missingSubdir)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      getPathSpy.mockRestore()
      await fs.rm(pluginDataRoot, { recursive: true, force: true })
    }
  })

  it('rejects authorizeExternalMcpScope for servers using static Authorization headers', async () => {
    await expect(
      authorizeExternalMcpScope({
        server: {
          ...server,
          headers: { authorization: 'Bearer static-secret' }
        },
        requiredScope: 'write:repo'
      })
    ).rejects.toThrow(/static Authorization header/i)
  })
})

describe('ExternalMcpConnection per-server OAuth enhancements', () => {
  const mcpUrl = 'https://mcp-oauth.test/mcp'
  const asOrigin = 'https://auth.external.test'

  async function withTempOAuthDir<T>(fn: () => Promise<T>): Promise<T> {
    const oauthDir = await fs.mkdtemp(path.join(os.tmpdir(), 'external-mcp-oauth-enhancements-'))
    const getPathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key: string, filename?: string) =>
        key === 'feature.mcp.oauth'
          ? path.resolve(oauthDir, filename ?? '')
          : path.resolve('/mock', key, filename ?? '')
      )
    try {
      return await fn()
    } finally {
      getPathSpy.mockRestore()
      await fs.rm(oauthDir, { recursive: true, force: true })
    }
  }

  async function findFreePort(): Promise<number> {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const { port } = probe.address() as AddressInfo
    await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())))
    return port
  }

  it('uses pre-configured clientId, clientSecret (Basic auth), and callbackPort without calling /register', async () => {
    await withTempOAuthDir(async () => {
      const callbackPort = await findFreePort()
      const handler = createLegacyHandler()
      const seenPaths: string[] = []
      let tokenAuthHeader: string | null = null
      let observedRedirectUri: string | null = null

      openMock.mockImplementation(async (rawUrl: string) => {
        const authUrl = new URL(rawUrl)
        observedRedirectUri = authUrl.searchParams.get('redirect_uri')
        expect(authUrl.searchParams.get('client_id')).toBe('static-client-id')
        const cb = new URL(observedRedirectUri!)
        cb.searchParams.set('code', 'preconfig-code')
        cb.searchParams.set('state', authUrl.searchParams.get('state')!)
        cb.searchParams.set('iss', asOrigin)
        expect((await fetch(cb)).status).toBe(200)
      })

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        seenPaths.push(req.url)
        if (req.url === 'https://mcp-oauth.test/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: mcpUrl, authorization_servers: [asOrigin] })
        }
        if (req.url === `${asOrigin}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
            code_challenge_methods_supported: ['S256']
          })
        }
        if (req.url === `${asOrigin}/register`) {
          throw new Error('/register must not be called when clientId is pre-configured')
        }
        if (req.url === `${asOrigin}/token`) {
          tokenAuthHeader = req.headers.get('authorization')
          return Response.json({ access_token: 'preconfig-access-token', token_type: 'Bearer' })
        }
        if (req.url === mcpUrl) {
          if (req.headers.get('authorization') !== 'Bearer preconfig-access-token') {
            return new Response(null, {
              status: 401,
              headers: {
                'WWW-Authenticate':
                  'Bearer resource_metadata="https://mcp-oauth.test/.well-known/oauth-protected-resource/mcp"'
              }
            })
          }
          return fetchMcpHandler(handler, input, init)
        }
        throw new Error(`Unexpected URL: ${req.url}`)
      })

      try {
        const connection = await createExternalMcpConnection({
          server: {
            id: 'preconfig-srv',
            name: 'Preconfig Server',
            type: 'streamableHttp',
            baseUrl: mcpUrl,
            oauth: {
              clientId: 'static-client-id',
              clientSecret: 'top-secret',
              callbackPort
            },
            isActive: true
          },
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          connectTimeoutMs: 5_000
        })
        await connection.close()
        expect(observedRedirectUri).toBe(`http://127.0.0.1:${callbackPort}/oauth/callback`)
        expect(seenPaths).not.toContain(`${asOrigin}/register`)
        expect(tokenAuthHeader).toBe(`Basic ${Buffer.from('static-client-id:top-secret').toString('base64')}`)
      } finally {
        await handler.close()
      }
    })
  })

  it('pins oauth.scopes over WWW-Authenticate and PRM scopes while still appending offline_access when supported', async () => {
    await withTempOAuthDir(async () => {
      const handler = createLegacyHandler()
      let requestedScope: string | null = null

      openMock.mockImplementation(async (rawUrl: string) => {
        const authUrl = new URL(rawUrl)
        requestedScope = authUrl.searchParams.get('scope')
        const cb = new URL(authUrl.searchParams.get('redirect_uri')!)
        cb.searchParams.set('code', 'scoped-code')
        cb.searchParams.set('state', authUrl.searchParams.get('state')!)
        cb.searchParams.set('iss', asOrigin)
        await fetch(cb)
      })

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.url === 'https://mcp-oauth.test/.well-known/oauth-protected-resource/mcp') {
          return Response.json({
            resource: mcpUrl,
            authorization_servers: [asOrigin],
            scopes_supported: ['admin:all', 'user:write']
          })
        }
        if (req.url === `${asOrigin}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            scopes_supported: ['read:user', 'offline_access'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256']
          })
        }
        if (req.url === `${asOrigin}/register`) {
          return Response.json({
            client_id: 'scoped-client',
            redirect_uris: ['http://127.0.0.1:12346/oauth/callback']
          })
        }
        if (req.url === `${asOrigin}/token`) {
          return Response.json({ access_token: 'scoped-token', token_type: 'Bearer' })
        }
        if (req.url === mcpUrl) {
          if (req.headers.get('authorization') !== 'Bearer scoped-token') {
            return new Response(null, {
              status: 401,
              headers: {
                'WWW-Authenticate':
                  'Bearer scope="admin:all", resource_metadata="https://mcp-oauth.test/.well-known/oauth-protected-resource/mcp"'
              }
            })
          }
          return fetchMcpHandler(handler, input, init)
        }
        throw new Error(`Unexpected URL: ${req.url}`)
      })

      try {
        const connection = await createExternalMcpConnection({
          server: {
            id: 'scoped-srv',
            name: 'Scoped Server',
            type: 'streamableHttp',
            baseUrl: mcpUrl,
            oauth: { scopes: 'read:user' },
            isActive: true
          },
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          connectTimeoutMs: 5_000
        })
        await connection.close()
        expect(requestedScope).toBe('read:user offline_access')
      } finally {
        await handler.close()
      }
    })
  })

  it('bypasses well-known AS discovery with oauth.authServerMetadataUrl and applies its scopes_supported when oauth.scopes is unset', async () => {
    await withTempOAuthDir(async () => {
      const handler = createLegacyHandler()
      const overrideMetadataUrl = 'https://proxy.internal.test/oauth/metadata.json'
      const requestedUrls: string[] = []
      let requestedScope: string | null = null

      openMock.mockImplementation(async (rawUrl: string) => {
        const authUrl = new URL(rawUrl)
        requestedScope = authUrl.searchParams.get('scope')
        const cb = new URL(authUrl.searchParams.get('redirect_uri')!)
        cb.searchParams.set('code', 'override-code')
        cb.searchParams.set('state', authUrl.searchParams.get('state')!)
        cb.searchParams.set('iss', asOrigin)
        await fetch(cb)
      })

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        requestedUrls.push(req.url)
        if (req.url === overrideMetadataUrl) {
          return Response.json({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            scopes_supported: ['proxy:read'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256']
          })
        }
        if (req.url.includes('/.well-known/oauth-authorization-server')) {
          throw new Error(
            'Must not query default /.well-known/oauth-authorization-server when authServerMetadataUrl is set'
          )
        }
        if (req.url === 'https://mcp-oauth.test/.well-known/oauth-protected-resource/mcp') {
          return Response.json({
            resource: mcpUrl,
            authorization_servers: ['https://ignored-as.test'],
            scopes_supported: ['upstream:broad']
          })
        }
        if (req.url === `${asOrigin}/register`) {
          return Response.json({
            client_id: 'override-client',
            redirect_uris: ['http://127.0.0.1:12346/oauth/callback']
          })
        }
        if (req.url === `${asOrigin}/token`) {
          return Response.json({ access_token: 'override-token', token_type: 'Bearer' })
        }
        if (req.url === mcpUrl) {
          if (req.headers.get('authorization') !== 'Bearer override-token') {
            return new Response(null, { status: 401 })
          }
          return fetchMcpHandler(handler, input, init)
        }
        throw new Error(`Unexpected URL: ${req.url}`)
      })

      try {
        const connection = await createExternalMcpConnection({
          server: {
            id: 'override-srv',
            name: 'Override Metadata Server',
            type: 'streamableHttp',
            baseUrl: mcpUrl,
            oauth: { authServerMetadataUrl: overrideMetadataUrl },
            isActive: true
          },
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          connectTimeoutMs: 5_000
        })
        await connection.close()
        expect(requestedUrls).toContain(overrideMetadataUrl)
        expect(requestedScope).toBe('proxy:read')
      } finally {
        await handler.close()
      }
    })
  })

  it('completes OAuth via submitCallbackUrl fallback when browser launch fails', async () => {
    await withTempOAuthDir(async () => {
      const handler = createLegacyHandler()
      openMock.mockRejectedValueOnce(new Error('xdg-open failed'))

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.url === 'https://mcp-oauth.test/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: mcpUrl, authorization_servers: [asOrigin] })
        }
        if (req.url === `${asOrigin}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256']
          })
        }
        if (req.url === `${asOrigin}/register`) {
          return Response.json({
            client_id: 'manual-client',
            redirect_uris: ['http://127.0.0.1:12346/oauth/callback']
          })
        }
        if (req.url === `${asOrigin}/token`) {
          return Response.json({ access_token: 'manual-token', token_type: 'Bearer' })
        }
        if (req.url === mcpUrl) {
          if (req.headers.get('authorization') !== 'Bearer manual-token') {
            return new Response(null, { status: 401 })
          }
          return fetchMcpHandler(handler, input, init)
        }
        throw new Error(`Unexpected URL: ${req.url}`)
      })

      const startedEvents: Array<{ url?: string; browserOpenFailed?: boolean }> = []
      try {
        const connection = await createExternalMcpConnection({
          server: {
            id: 'manual-cb-srv',
            name: 'Manual Callback Server',
            type: 'streamableHttp',
            baseUrl: mcpUrl,
            isActive: true
          },
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          connectTimeoutMs: 5_000,
          onAuthorizationStarted: (info) => {
            if (info?.authorizationUrl) {
              startedEvents.push({ url: info.authorizationUrl, browserOpenFailed: info.browserOpenFailed })
              const authUrl = new URL(info.authorizationUrl)
              const pasted = new URL(authUrl.searchParams.get('redirect_uri')!)
              pasted.searchParams.set('code', 'manual-code')
              pasted.searchParams.set('state', authUrl.searchParams.get('state')!)
              pasted.searchParams.set('iss', asOrigin)
              info.submitCallbackUrl?.(pasted.toString())
            }
          }
        })
        await connection.close()
        expect(startedEvents).toEqual([
          { url: expect.stringContaining(`${asOrigin}/authorize`), browserOpenFailed: true }
        ])
      } finally {
        await handler.close()
      }
    })
  })

  it('forwards non-Authorization custom headers only to same-origin requests during connect and scope step-up', async () => {
    await withTempOAuthDir(async () => {
      const handler = createLegacyHandler()
      const seenHeaders: Array<{ url: string; proxyHeader: string | null }> = []

      let lastRequestedScope: string | null = null
      openMock.mockImplementation(async (rawUrl: string) => {
        const authUrl = new URL(rawUrl)
        lastRequestedScope = authUrl.searchParams.get('scope')
        const cb = new URL(authUrl.searchParams.get('redirect_uri')!)
        cb.searchParams.set('code', 'proxy-code')
        cb.searchParams.set('state', authUrl.searchParams.get('state')!)
        cb.searchParams.set('iss', asOrigin)
        await fetch(cb)
      })

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        seenHeaders.push({ url: req.url, proxyHeader: req.headers.get('x-proxy-key') })

        if (req.url === 'https://mcp-oauth.test/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: mcpUrl, authorization_servers: [asOrigin] })
        }
        if (req.url === `${asOrigin}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256']
          })
        }
        if (req.url === `${asOrigin}/register`) {
          return Response.json({
            client_id: 'proxy-client',
            redirect_uris: ['http://127.0.0.1:12346/oauth/callback']
          })
        }
        if (req.url === `${asOrigin}/token`) {
          return Response.json({
            access_token: 'proxy-token',
            token_type: 'Bearer',
            scope: lastRequestedScope ?? 'read'
          })
        }
        if (req.url === mcpUrl) {
          if (req.headers.get('authorization') !== 'Bearer proxy-token') {
            return new Response(null, { status: 401 })
          }
          return fetchMcpHandler(handler, input, init)
        }
        throw new Error(`Unexpected URL: ${req.url}`)
      })

      const proxyServer: McpServer = {
        id: 'proxy-srv',
        name: 'Proxy Server',
        type: 'streamableHttp',
        baseUrl: mcpUrl,
        headers: { 'X-Proxy-Key': 'gw-secret' },
        isActive: true
      }

      try {
        const connection = await createExternalMcpConnection({
          server: proxyServer,
          appVersion: '0.0.0-test',
          events,
          log: createLog(),
          connectTimeoutMs: 5_000
        })
        await connection.close()

        const sameOriginHits = seenHeaders.filter((entry) => new URL(entry.url).origin === 'https://mcp-oauth.test')
        const crossOriginHits = seenHeaders.filter((entry) => new URL(entry.url).origin === asOrigin)
        expect(sameOriginHits.length).toBeGreaterThan(0)
        expect(sameOriginHits.every((entry) => entry.proxyHeader === 'gw-secret')).toBe(true)
        expect(crossOriginHits.length).toBeGreaterThan(0)
        expect(crossOriginHits.every((entry) => entry.proxyHeader === null)).toBe(true)

        seenHeaders.length = 0
        await authorizeExternalMcpScope({
          server: proxyServer,
          requiredScope: 'write',
          resourceMetadataUrl: new URL('https://mcp-oauth.test/.well-known/oauth-protected-resource/mcp')
        })
        const stepUpSameOrigin = seenHeaders.filter((entry) => new URL(entry.url).origin === 'https://mcp-oauth.test')
        const stepUpCrossOrigin = seenHeaders.filter((entry) => new URL(entry.url).origin === asOrigin)
        expect(stepUpSameOrigin.length).toBeGreaterThan(0)
        expect(stepUpSameOrigin.every((entry) => entry.proxyHeader === 'gw-secret')).toBe(true)
        expect(stepUpCrossOrigin.every((entry) => entry.proxyHeader === null)).toBe(true)
      } finally {
        await handler.close()
      }
    })
  })

  it('strips same-origin custom headers on cross-origin 3xx redirects while keeping them on same-origin redirects', async () => {
    await withTempOAuthDir(async () => {
      const mcpUrl = 'https://mcp-redirect.test/mcp'
      const asOrigin = 'https://external-as.test'
      const seenHops: Array<{ url: string; proxyHeader: string | null }> = []
      const seenAuthorizeScopes: Array<string | null> = []

      openMock.mockImplementation(async (rawUrl: string) => {
        const authUrl = new URL(rawUrl)
        seenAuthorizeScopes.push(authUrl.searchParams.get('scope'))
        const cb = new URL(authUrl.searchParams.get('redirect_uri')!)
        cb.searchParams.set('code', 'redirect-code')
        cb.searchParams.set('state', authUrl.searchParams.get('state')!)
        cb.searchParams.set('iss', asOrigin)
        await fetch(cb)
      })

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        seenHops.push({ url: req.url, proxyHeader: req.headers.get('x-proxy-key') })

        // Same-origin metadata URL redirects to another path on same origin, then redirects cross-origin to AS.
        if (req.url === 'https://mcp-redirect.test/custom-as-metadata') {
          return new Response(null, { status: 302, headers: { location: '/custom-as-metadata-v2' } })
        }
        if (req.url === 'https://mcp-redirect.test/custom-as-metadata-v2') {
          return new Response(null, { status: 302, headers: { location: `${asOrigin}/oauth-metadata` } })
        }
        if (req.url === `${asOrigin}/oauth-metadata`) {
          return Response.json({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256'],
            authorization_response_iss_parameter_supported: true
          })
        }
        if (req.url === `${asOrigin}/register`) {
          return Response.json({
            client_id: 'redirect-client',
            redirect_uris: ['http://127.0.0.1:12346/oauth/callback']
          })
        }
        if (req.url === `${asOrigin}/token`) {
          return Response.json({ access_token: 'redirect-tok', token_type: 'Bearer', scope: 'read write' })
        }
        throw new Error(`Unexpected URL: ${req.url}`)
      })

      const server: McpServer = {
        id: 'redirect-srv',
        name: 'Redirect Server',
        type: 'streamableHttp',
        baseUrl: mcpUrl,
        headers: { 'X-Proxy-Key': 'gw-secret' },
        oauth: {
          scopes: 'read',
          authServerMetadataUrl: 'https://mcp-redirect.test/custom-as-metadata'
        },
        isActive: true
      }

      await authorizeExternalMcpScope({
        server,
        requiredScope: 'write'
      })

      // Hop 1 & 2 (same-origin) keep X-Proxy-Key; Hop 3 (cross-origin redirect target) strips it.
      expect(seenHops.find((h) => h.url === 'https://mcp-redirect.test/custom-as-metadata')?.proxyHeader).toBe(
        'gw-secret'
      )
      expect(seenHops.find((h) => h.url === 'https://mcp-redirect.test/custom-as-metadata-v2')?.proxyHeader).toBe(
        'gw-secret'
      )
      expect(seenHops.find((h) => h.url === `${asOrigin}/oauth-metadata`)?.proxyHeader).toBeNull()

      // Escalation preserves requiredScope ('write') alongside configured scopes ('read').
      expect(seenAuthorizeScopes[0]?.split(' ').sort()).toEqual(['read', 'write'])
    })
  })

  it('rejects scope escalation with InsufficientScopeError when the AS does not grant requiredScope', async () => {
    await withTempOAuthDir(async () => {
      const mcpUrl = 'https://mcp-downscope.test/mcp'
      const asOrigin = 'https://downscope-as.test'
      const seenAuthorizeScopes: Array<string | null> = []

      openMock.mockImplementation(async (rawUrl: string) => {
        const authUrl = new URL(rawUrl)
        seenAuthorizeScopes.push(authUrl.searchParams.get('scope'))
        const cb = new URL(authUrl.searchParams.get('redirect_uri')!)
        cb.searchParams.set('code', 'downscope-code')
        cb.searchParams.set('state', authUrl.searchParams.get('state')!)
        cb.searchParams.set('iss', asOrigin)
        await fetch(cb)
      })

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.url === 'https://mcp-downscope.test/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: mcpUrl, authorization_servers: [asOrigin] })
        }
        if (req.url === `${asOrigin}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256'],
            authorization_response_iss_parameter_supported: true
          })
        }
        if (req.url === `${asOrigin}/register`) {
          return Response.json({
            client_id: 'downscope-client',
            redirect_uris: ['http://127.0.0.1:12346/oauth/callback']
          })
        }
        if (req.url === `${asOrigin}/token`) {
          // AS ignores 'write' and returns only 'read'.
          return Response.json({ access_token: 'read-only-tok', token_type: 'Bearer', scope: 'read' })
        }
        throw new Error(`Unexpected URL: ${req.url}`)
      })

      const server: McpServer = {
        id: 'downscope-srv',
        name: 'Downscope Server',
        type: 'streamableHttp',
        baseUrl: mcpUrl,
        oauth: { scopes: 'read' },
        isActive: true
      }

      await expect(
        authorizeExternalMcpScope({
          server,
          requiredScope: 'write'
        })
      ).rejects.toBeInstanceOf(InsufficientScopeError)

      expect(seenAuthorizeScopes[0]?.split(' ').sort()).toEqual(['read', 'write'])
    })
  })
})

describe('cached stdio handshake', () => {
  it.each(['version mismatch', 'exit', 'deadline', 'cancel'] as const)(
    'handles %s after learning a legacy server',
    async (scenario) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-upgrade-'))
      const trace = path.join(dir, 'trace')
      const script = `
        const fs = require('node:fs')
        const trace = process.argv[1]
        const record = value => fs.appendFileSync(trace, value + '\\n')
        record('spawn')
        const upgraded = fs.existsSync(trace + '.upgrade')
        const scenario = process.argv[2]
        if (upgraded && scenario === 'version mismatch' && fs.existsSync(trace + '.prior')) {
          const pid = Number(fs.readFileSync(trace + '.prior', 'utf8'))
          try {
            process.kill(pid, 0)
            record('overlap')
          } catch (error) {
            if (error.code !== 'ESRCH') throw error
          }
        }
        if (upgraded && scenario === 'exit') process.exit(1)
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
          const { method, id } = JSON.parse(line)
          if (id == null) return
          record(method)
          const send = payload => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...payload }))
          const unsupported = { error: { code: -32601, message: 'Method not found' } }
          if (method === 'server/discover') {
            if (!upgraded) return send(unsupported)
            const reply = () => send({ result: { supportedVersions: ['2026-07-28'], capabilities: {} } })
            if (scenario === 'deadline') {
              fs.writeFileSync(trace + '.pid', String(process.pid))
              return setTimeout(reply, 2500)
            }
            reply()
          } else if (method === 'initialize') {
            if (upgraded && scenario === 'deadline') return send(unsupported)
            if (upgraded && scenario === 'version mismatch') {
              fs.writeFileSync(trace + '.prior', String(process.pid))
              process.stdin.once('end', () => setTimeout(() => process.exit(0), 1000))
            }
            send({ result: { protocolVersion: upgraded ? '2026-07-28' : '2025-03-26',
              capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } })
          }
        })
      `
      const controller = new AbortController()
      const open = (connectTimeoutMs: number) =>
        createExternalMcpConnection({
          server: {
            id: dir,
            name: 'fixture',
            type: 'stdio',
            isActive: true,
            command: process.execPath,
            args: ['-e', script, trace, scenario]
          },
          stdioServerKey: dir,
          signal: controller.signal,
          appVersion: '1',
          events,
          log: createLog(),
          connectTimeoutMs
        })
      try {
        const first = await open(10000)
        await first.close()
        await fs.writeFile(trace, '')
        await fs.writeFile(trace + '.upgrade', '')
        const reconnect = open(scenario === 'deadline' ? 1500 : 10000).then(async (connection) => {
          const era = connection.era
          await connection.close()
          return era
        })
        const launches = async () => (await fs.readFile(trace, 'utf8')).trim().split('\n')
        if (scenario === 'cancel') {
          controller.abort()
          await expect(reconnect).rejects.toMatchObject({ name: 'AbortError' })
          expect(await fs.readFile(trace, 'utf8')).toBe('')
        } else if (scenario === 'exit') {
          await expect(reconnect).rejects.toMatchObject({ code: SdkErrorCode.ConnectionClosed })
          expect(await launches()).toEqual(['spawn'])
        } else if (scenario === 'deadline') {
          await expect(reconnect).rejects.toMatchObject({ name: 'TimeoutError' })
          expect(await launches()).toEqual(['spawn', 'initialize', 'spawn', 'server/discover'])
          const pid = Number(await fs.readFile(trace + '.pid', 'utf8'))
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        } else {
          await expect(reconnect).resolves.toBe('modern')
          expect(await launches()).toEqual(['spawn', 'initialize', 'spawn', 'server/discover', 'spawn'])
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
    },
    20000
  )
})
