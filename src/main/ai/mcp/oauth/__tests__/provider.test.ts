import fs from 'fs/promises'
import http from 'http'
import os from 'os'
import path from 'path'

import {
  auth,
  AuthorizationServerMismatchError,
  Client,
  IssuerMismatchError,
  OAuthError,
  OAuthErrorCode,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens
} from '@modelcontextprotocol/client'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { openMock } = vi.hoisted(() => ({ openMock: vi.fn() }))
vi.mock('open', () => ({ default: openMock }))
import {
  DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL,
  DEFAULT_MCP_OAUTH_REDIRECT_URL,
  MCP_OAUTH_CLIENT_METADATA_URL_ENV,
  McpOAuthClientProvider
} from '../provider'

// The provider constructor reads application.getPath('feature.mcp.oauth'); the
// unified mock supplies a deterministic path so construction never touches Electron.
// We pass an explicit configDir per test, so storage actually lands in a temp dir.
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({})
})
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

const CLIENT_INFO = { client_id: 'cid', client_secret: 'csecret' } as StoredOAuthClientInformation
const TOKENS = { access_token: 'at', token_type: 'Bearer', refresh_token: 'rt' } as StoredOAuthTokens

describe('McpOAuthClientProvider authorization redirect', () => {
  let configDir: string

  beforeEach(async () => {
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-redirect-test-'))
    openMock.mockClear()
  })

  afterEach(async () => {
    await fs.rm(configDir, { recursive: true, force: true })
  })

  it('uses localhost and ensures the saved state is sent to the authorization server', async () => {
    const provider = new McpOAuthClientProvider({ serverUrlHash: 'redirect-test', configDir })
    const state = await provider.state()
    provider.prepareAuthorization = vi.fn()
    const authorizationUrl = new URL('https://auth.example.com/authorize')

    await provider.redirectToAuthorization(authorizationUrl)

    expect(provider.clientMetadata.redirect_uris).toEqual([provider.redirectUrl])
    expect(provider.redirectUrl).toContain('http://localhost:')
    expect(authorizationUrl.searchParams.get('state')).toBe(state)
    expect(openMock).toHaveBeenCalledWith(authorizationUrl.toString())
  })

  it.each(['ipv4', 'legacy', 'localhost', 'new', 'ipv4-recovery', 'legacy-recovery', 'localhost-recovery'] as const)(
    'keeps the registered redirect through %s client authorization and a restarted callback',
    async (registration) => {
      const recovery = registration.endsWith('-recovery')
      const savedRegistration = registration.replace('-recovery', '')
      let refreshes = 0
      const issuer = 'https://auth.example.com'
      const serverUrl = 'https://resource.example.com/mcp'
      const resourceMetadataUrl = 'https://resource.example.com/metadata'
      const ipv4 = 'http://127.0.0.1:12346/oauth/callback'
      const localhost = 'http://localhost:12346/oauth/callback'
      let registeredRedirect = savedRegistration === 'localhost' || registration === 'new' ? localhost : ipv4
      let registrations = 0
      const metadata = {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true
      }
      const seed = new McpOAuthClientProvider({ serverUrlHash: 'redirect-test', configDir })
      if (registration !== 'new') {
        await seed.saveClientInformation({
          client_id: 'saved-client',
          ...(savedRegistration === 'legacy' ? {} : { redirect_uris: [registeredRedirect] })
        })
      }
      if (recovery) {
        await seed.saveTokens({ access_token: 'expired', refresh_token: 'old-refresh', token_type: 'Bearer' })
      }
      const fetchFn: typeof fetch = async (input, init) => {
        const url = input.toString()
        if (url === resourceMetadataUrl) {
          return Response.json({ resource: serverUrl, authorization_servers: [issuer] })
        }
        if (url === `${issuer}/.well-known/oauth-authorization-server`) return Response.json(metadata)
        if (url === `${issuer}/register`) {
          registrations++
          const body = JSON.parse(String(init?.body))
          registeredRedirect = body.redirect_uris[0]
          return Response.json({ ...body, client_id: 'new-client' })
        }
        if (url.startsWith(`${issuer}/authorize?`)) {
          return new Response(null, {
            status: new URL(url).searchParams.get('redirect_uri') === registeredRedirect ? 200 : 400
          })
        }
        if (url === `${issuer}/token`) {
          const params = new URLSearchParams(String(init?.body))
          if (params.get('grant_type') === 'refresh_token') {
            refreshes++
            expect(params.get('client_id')).toBe('saved-client')
            return Response.json({ error: 'invalid_client' }, { status: 400 })
          }
          expect(new URLSearchParams(String(init?.body)).get('redirect_uri')).toBe(registeredRedirect)
          return Response.json({ access_token: 'renewed-token', token_type: 'Bearer' })
        }
        throw new Error(`Unexpected OAuth request: ${url}`)
      }
      const provider = new McpOAuthClientProvider({ serverUrlHash: 'redirect-test', configDir })
      provider.prepareAuthorization = vi.fn()
      await expect(
        provider.withAuthorizationFlow(() =>
          auth(provider, { serverUrl, resourceMetadataUrl: new URL(resourceMetadataUrl), fetchFn })
        )
      ).resolves.toBe('REDIRECT')
      const authorizationUrl = new URL(openMock.mock.calls[0][0])
      expect((await fetchFn(authorizationUrl)).status).toBe(200)
      expect(authorizationUrl.searchParams.get('state')).toBeTruthy()
      expect(registrations).toBe(registration === 'new' || recovery ? 1 : 0)

      expect(refreshes).toBe(recovery ? 1 : 0)
      // Callback processing can restart with a new provider. The saved client and
      // issuer binding must select the same redirect for the code exchange.
      const callback = new McpOAuthClientProvider({ serverUrlHash: 'redirect-test', configDir })
      await callback.validateCallbackState(new URLSearchParams({ state: authorizationUrl.searchParams.get('state')! }))
      await expect(
        callback.withAuthorizationCallback(() =>
          auth(callback, { serverUrl, authorizationCode: 'code', iss: issuer, fetchFn })
        )
      ).resolves.toBe('AUTHORIZED')
      expect(registrations).toBe(registration === 'new' || recovery ? 1 : 0)
    }
  )

  it('isolates the selected redirect between concurrent issuer flows and resets it for a new client', async () => {
    const provider = new McpOAuthClientProvider({ serverUrlHash: 'redirect-test', configDir })
    const oldIssuer = { issuer: 'https://old.example.com' }
    const newIssuer = { issuer: 'https://new.example.com' }
    const ipv4 = 'http://127.0.0.1:12346/oauth/callback'
    const localhost = 'http://localhost:12346/oauth/callback'
    await provider.saveClientInformation({ client_id: 'old-client', redirect_uris: [ipv4] }, oldIssuer)
    await provider.saveClientInformation({ client_id: 'new-client', redirect_uris: [localhost] }, newIssuer)
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    await Promise.all([
      provider.withAuthorizationFlow(async () => {
        await provider.clientInformation(oldIssuer)
        await ready
        expect(provider.redirectUrl).toBe(ipv4)
        // A client miss must not reuse the previous issuer's URI.
        await provider.clientInformation({ issuer: 'https://fresh.example.com' })
        expect(provider.redirectUrl).toBe(localhost)
      }),
      provider.withAuthorizationFlow(async () => {
        await provider.clientInformation(newIssuer)
        expect(provider.redirectUrl).toBe(localhost)
        release()
      })
    ])
    // Consumers outside the connection wrapper still select a saved client's URI.
    await provider.clientInformation(oldIssuer)
    expect(provider.redirectUrl).toBe(ipv4)
    provider.reloadCredentials()
    expect(provider.redirectUrl).toBe(localhost)
  })

  it('does not open an authorization request without a persisted state', async () => {
    const provider = new McpOAuthClientProvider({ serverUrlHash: 'redirect-test', configDir })
    provider.prepareAuthorization = vi.fn()

    await expect(provider.redirectToAuthorization(new URL('https://auth.example.com/authorize'))).rejects.toThrow(
      'OAuth authorization state is missing'
    )
    expect(openMock).not.toHaveBeenCalled()
  })
})

describe('McpOAuthClientProvider.invalidateCredentials', () => {
  let configDir: string
  const serverUrlHash = 'hash-1'

  const makeProvider = () => new McpOAuthClientProvider({ serverUrlHash, configDir })

  const seedRegisteredClient = async (authServerUrl?: string) => {
    const seed = makeProvider()
    if (authServerUrl) {
      await seed.saveDiscoveryState({ authorizationServerUrl: authServerUrl })
    }
    await seed.saveClientInformation(CLIENT_INFO)
    await seed.saveTokens(TOKENS)
    await seed.saveCodeVerifier('verifier-xyz')
  }

  beforeEach(async () => {
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-invalidate-test-'))
  })

  afterEach(async () => {
    await fs.rm(configDir, { recursive: true, force: true })
  })

  it.each(['flow', 'direct'] as const)(
    'resets only discarded-client redirects in %s use before metadata is read',
    async (mode) => {
      for (const scope of ['all', 'client', 'tokens', 'verifier', 'discovery'] as const) {
        for (const knownIssuer of [true, false]) {
          const provider = makeProvider()
          await provider.invalidateCredentials('all')
          await seedRegisteredClient(knownIssuer ? 'https://auth.example.com' : undefined)
          provider.reloadCredentials()
          const check = async () => {
            await provider.clientInformation()
            expect(provider.redirectUrl).toContain('http://127.0.0.1:')
            await provider.invalidateCredentials(scope)
            const discarded = scope === 'all' || scope === 'client' || (scope === 'tokens' && !knownIssuer)
            // Read metadata before a lookup, in the same order used by SDK recovery.
            expect(provider.clientMetadata.redirect_uris).toEqual([
              `http://${discarded ? 'localhost' : '127.0.0.1'}:12346/oauth/callback`
            ])
          }
          if (mode === 'flow') await provider.withAuthorizationFlow(check)
          else await check()
        }
      }
    }
  )

  it("scope 'tokens' clears only the tokens when the auth server is known", async () => {
    await seedRegisteredClient('https://auth.example.com')
    const provider = makeProvider()
    await provider.invalidateCredentials('tokens')

    expect(await provider.tokens()).toBeUndefined()
    expect(await provider.clientInformation()).toMatchObject({ client_id: 'cid' })
    expect(await provider.codeVerifier()).toBe('verifier-xyz')
  })

  it("scope 'tokens' on a legacy client (no recorded auth server) also clears the stale client", async () => {
    await seedRegisteredClient()
    const provider = makeProvider()
    await provider.invalidateCredentials('tokens')

    expect(await provider.tokens()).toBeUndefined()
    expect(await provider.clientInformation()).toBeUndefined()
    expect(await provider.codeVerifier()).toBe('verifier-xyz')
  })

  it("scope 'client' clears only the client information", async () => {
    await seedRegisteredClient('https://auth.example.com')
    const provider = makeProvider()
    await provider.invalidateCredentials('client')

    expect(await provider.clientInformation()).toBeUndefined()
    expect(await provider.tokens()).toMatchObject({ access_token: 'at' })
    expect(await provider.codeVerifier()).toBe('verifier-xyz')
  })

  it("scope 'verifier' clears only the code verifier", async () => {
    await seedRegisteredClient('https://auth.example.com')
    const provider = makeProvider()
    await provider.invalidateCredentials('verifier')

    // Empty verifier is treated as "none" by the storage getter.
    await expect(provider.codeVerifier()).rejects.toThrow(/No code verifier/)
    expect(await provider.tokens()).toMatchObject({ access_token: 'at' })
    expect(await provider.clientInformation()).toMatchObject({ client_id: 'cid' })
  })

  it("scope 'all' clears every stored credential", async () => {
    await seedRegisteredClient('https://auth.example.com')
    const provider = makeProvider()
    await provider.invalidateCredentials('all')

    expect(await provider.tokens()).toBeUndefined()
    expect(await provider.clientInformation()).toBeUndefined()
    await expect(provider.codeVerifier()).rejects.toThrow(/No code verifier/)
  })

  it("scope 'discovery' leaves stored credentials untouched", async () => {
    await seedRegisteredClient('https://auth.example.com')
    const provider = makeProvider()
    await provider.invalidateCredentials('discovery')

    expect(await provider.tokens()).toMatchObject({ access_token: 'at' })
    expect(await provider.clientInformation()).toMatchObject({ client_id: 'cid' })
    expect(await provider.codeVerifier()).toBe('verifier-xyz')
  })

  it.each(['tokens', 'client'] as const)(
    'invalidates %s for the authorization flow issuer rather than the last saved issuer',
    async (scope) => {
      const provider = makeProvider()
      const current = { issuer: 'https://current.example.com' }
      const other = { issuer: 'https://other.example.com' }
      for (const ctx of [current, other]) {
        await provider.saveClientInformation({ client_id: ctx.issuer }, ctx)
        await provider.saveTokens({ access_token: ctx.issuer, token_type: 'Bearer' }, ctx)
      }
      await provider.withAuthorizationFlow(async () => {
        await provider.saveDiscoveryState({
          authorizationServerUrl: `${current.issuer}/`,
          authorizationServerMetadata: {
            issuer: current.issuer,
            authorization_endpoint: `${current.issuer}/authorize`,
            token_endpoint: `${current.issuer}/token`,
            response_types_supported: ['code']
          }
        })
        await provider.invalidateCredentials(scope)
      })

      const reader = makeProvider()
      expect(await reader.clientInformation(other)).toEqual({ client_id: other.issuer })
      expect(await reader.tokens(other)).toMatchObject({ access_token: other.issuer })
      expect(await reader.clientInformation(current)).toEqual(
        scope === 'client' ? undefined : { client_id: current.issuer }
      )
      expect(await reader.tokens(current)).toEqual(
        scope === 'tokens' ? undefined : { access_token: current.issuer, token_type: 'Bearer' }
      )
    }
  )

  it('rejects a callback with a mismatched state and consumes the saved state', async () => {
    const provider = makeProvider()
    const state = await provider.state()

    await expect(provider.validateCallbackState(new URLSearchParams({ state: `${state}-wrong` }))).rejects.toThrow(
      /state mismatch/
    )
    await expect(provider.validateCallbackState(new URLSearchParams({ state }))).rejects.toThrow(/state mismatch/)
  })
})

describe('McpOAuthClientProvider.saveDiscoveryState', () => {
  let configDir: string
  const serverUrlHash = 'hash-2'

  const makeProvider = () => new McpOAuthClientProvider({ serverUrlHash, configDir })

  beforeEach(async () => {
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-discovery-test-'))
  })

  afterEach(async () => {
    await fs.rm(configDir, { recursive: true, force: true })
  })

  it('keeps credentials isolated when the authorization server changes', async () => {
    const seed = makeProvider()
    const oldIssuer = { issuer: 'https://old-auth.example.com' }
    const newIssuer = { issuer: 'https://new-auth.example.com' }
    await seed.saveDiscoveryState({ authorizationServerUrl: oldIssuer.issuer })
    await seed.saveClientInformation(CLIENT_INFO, oldIssuer)
    await seed.saveTokens(TOKENS, oldIssuer)

    const provider = makeProvider()
    await provider.saveDiscoveryState({ authorizationServerUrl: newIssuer.issuer })

    expect(await provider.clientInformation(newIssuer)).toBeUndefined()
    expect(await provider.tokens(newIssuer)).toBeUndefined()
    expect(await provider.clientInformation(oldIssuer)).toEqual(CLIENT_INFO)
    expect(await provider.tokens(oldIssuer)).toEqual(TOKENS)
  })

  it('keeps the client when the authorization server is unchanged', async () => {
    const seed = makeProvider()
    await seed.saveDiscoveryState({ authorizationServerUrl: 'https://auth.example.com' })
    await seed.saveClientInformation(CLIENT_INFO)
    await seed.saveTokens(TOKENS)

    const provider = makeProvider()
    await provider.saveDiscoveryState({ authorizationServerUrl: 'https://auth.example.com' })

    expect(await provider.clientInformation()).toMatchObject({ client_id: 'cid' })
    expect(await provider.tokens()).toMatchObject({ access_token: 'at' })
  })

  it('keeps a legacy client whose auth server was never recorded', async () => {
    const seed = makeProvider()
    await seed.saveClientInformation(CLIENT_INFO)
    await seed.saveTokens(TOKENS)

    const provider = makeProvider()
    await provider.saveDiscoveryState({ authorizationServerUrl: 'https://auth.example.com' })

    expect(await provider.clientInformation()).toMatchObject({ client_id: 'cid' })
    expect(await provider.tokens()).toMatchObject({ access_token: 'at' })
  })

  it.each(['issuer', 'endpoints'] as const)(
    'rediscovers changed %s on a challenge and pins the callback to the redirect issuer',
    async (change) => {
      const serverUrl = 'https://resource.example.com/mcp'
      const oldIssuer = 'https://old-auth.example.com'
      const issuer = change === 'issuer' ? 'https://new-auth.example.com' : oldIssuer
      const oldMetadataUrl = 'https://resource.example.com/old-metadata'
      const resourceMetadataUrl = change === 'issuer' ? 'https://resource.example.com/new-metadata' : oldMetadataUrl
      const metadata = (authIssuer: string, version: string) => ({
        issuer: authIssuer,
        authorization_endpoint: `${authIssuer}/${version}/authorize`,
        token_endpoint: `${authIssuer}/${version}/token`,
        registration_endpoint: `${authIssuer}/${version}/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true
      })
      const oldDiscovery: OAuthDiscoveryState = {
        authorizationServerUrl: oldIssuer,
        resourceMetadataUrl: oldMetadataUrl,
        resourceMetadata: { resource: serverUrl, authorization_servers: [oldIssuer] },
        authorizationServerMetadata: metadata(oldIssuer, 'old')
      }
      const seed = makeProvider()
      await seed.saveDiscoveryState(oldDiscovery)
      await seed.saveClientInformation({ client_id: 'old-client', issuer: oldIssuer }, { issuer: oldIssuer })
      await seed.saveTokens(
        { access_token: 'old-token', token_type: 'Bearer', issuer: oldIssuer },
        { issuer: oldIssuer }
      )

      const provider = makeProvider()
      const redirect = vi.spyOn(provider, 'redirectToAuthorization').mockResolvedValue()
      const requests: string[] = []
      const tokenRequests: URLSearchParams[] = []
      let callbackPending = false
      let endpointVersion = 'new'
      const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
        authProvider: provider,
        fetch: async (input, init) => {
          const url = input.toString()
          requests.push(url)
          if (url === serverUrl) {
            if (new Headers(init?.headers).get('authorization') === 'Bearer renewed-token') {
              return Response.json({ jsonrpc: '2.0', id: 1, result: {} })
            }
            return new Response(null, {
              status: 401,
              headers: { 'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"` }
            })
          }
          if (url === `${issuer}/${endpointVersion}/token`) {
            tokenRequests.push(new URLSearchParams(String(init?.body)))
            return Response.json({ access_token: 'renewed-token', token_type: 'Bearer', refresh_token: 'new-refresh' })
          }
          if (callbackPending) throw new Error(`Callback unexpectedly rediscovered ${url}`)
          if (url === resourceMetadataUrl) {
            return Response.json({ resource: serverUrl, authorization_servers: [issuer] })
          }
          if (url === `${issuer}/.well-known/oauth-authorization-server`) {
            return Response.json(metadata(issuer, endpointVersion))
          }
          if (url === `${issuer}/new/register`) {
            return Response.json({ ...provider.clientMetadata, client_id: 'new-client' })
          }
          throw new Error(`Unexpected OAuth request: ${url}`)
        }
      })

      await expect(
        provider.withAuthorizationFlow(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }))
      ).rejects.toBeInstanceOf(UnauthorizedError)
      expect(redirect.mock.calls[0]?.[0].toString()).toContain(`${issuer}/new/authorize`)
      expect(redirect.mock.calls[0]?.[0].searchParams.get('state')).toBeTruthy()
      expect(requests).toContain(resourceMetadataUrl)
      if (change === 'issuer') {
        expect(await provider.tokens({ issuer })).toBeUndefined()
        expect(await provider.clientInformation({ issuer: oldIssuer })).toMatchObject({ client_id: 'old-client' })
      }

      // Another challenge cannot overwrite an in-flight redirect's persisted binding.
      await provider.withAuthorizationFlow(() => provider.saveDiscoveryState(oldDiscovery))
      callbackPending = true
      await expect(
        provider.withAuthorizationCallback(() =>
          transport.finishAuth(
            new URLSearchParams({ code: 'authorization-code', iss: 'https://wrong-issuer.example.com' })
          )
        )
      ).rejects.toBeInstanceOf(IssuerMismatchError)
      expect(tokenRequests).toHaveLength(0)
      await provider.withAuthorizationCallback(() =>
        transport.finishAuth(new URLSearchParams({ code: 'authorization-code', iss: issuer }))
      )
      expect(tokenRequests[0]?.get('client_id')).toBe(change === 'issuer' ? 'new-client' : 'old-client')
      expect(tokenRequests[0]?.get('grant_type')).toBe('authorization_code')
      expect(await provider.tokens({ issuer })).toMatchObject({ access_token: 'renewed-token', issuer })

      // A later refresh needs no window, and rediscovers endpoints at the same issuer.
      callbackPending = false
      endpointVersion = 'latest'
      await provider.saveTokens(
        { access_token: 'expired-token', token_type: 'Bearer', refresh_token: 'new-refresh', issuer },
        { issuer }
      )
      await provider.withAuthorizationFlow(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }))
      expect(tokenRequests[1]?.get('grant_type')).toBe('refresh_token')
      expect(requests).toContain(`${issuer}/latest/token`)
      expect(redirect).toHaveBeenCalledTimes(1)
      await transport.close()
    }
  )
})

describe('upgrade from credentials saved before issuer stamping', () => {
  let configDir: string
  let server: http.Server
  let base: string
  const tokenRequests: URLSearchParams[] = []

  beforeEach(async () => {
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-oauth-upgrade-'))
    tokenRequests.length = 0
    const mcp = createMcpHandler(() => new McpServer({ name: 'fixture', version: '1' }), { legacy: 'stateless' })
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url!, base)
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = Buffer.concat(chunks).toString()
      const json = (status: number, value: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value))
      }
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource'))
        return json(200, { resource: `${base}/mcp`, authorization_servers: [base] })
      if (url.pathname === '/.well-known/oauth-authorization-server')
        return json(200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'],
          code_challenge_methods_supported: ['S256']
        })
      if (url.pathname === '/token') {
        const params = new URLSearchParams(body)
        tokenRequests.push(params)
        if (params.get('grant_type') !== 'refresh_token' || params.get('refresh_token') !== 'old-refresh')
          return json(400, { error: 'invalid_grant' })
        return json(200, {
          access_token: 'new-access',
          token_type: 'Bearer',
          refresh_token: 'new-refresh',
          expires_in: 3600
        })
      }
      if (req.headers.authorization !== 'Bearer new-access')
        return json(
          401,
          { error: 'invalid_token' },
          {
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`
          }
        )
      const response = await mcp.fetch(
        new Request(url, { method: req.method, headers: req.headers as HeadersInit, body: body || undefined })
      )
      res
        .writeHead(response.status, Object.fromEntries(response.headers))
        .end(Buffer.from(await response.arrayBuffer()))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fs.rm(configDir, { recursive: true, force: true })
  })

  it('renews an expired pre-upgrade token silently instead of asking the user to sign in again', async () => {
    await fs.writeFile(
      path.join(configDir, 'upgrade_oauth.json'),
      JSON.stringify({
        clientInfo: { client_id: 'old-client' },
        tokens: { access_token: 'old-access', refresh_token: 'old-refresh', token_type: 'Bearer' },
        lastUpdated: 1
      })
    )
    const provider = new McpOAuthClientProvider({ serverUrlHash: 'upgrade', configDir })
    const redirect = vi.spyOn(provider, 'redirectToAuthorization')
    const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: 'legacy' } })

    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider }))
    await client.close()

    expect(redirect).not.toHaveBeenCalled()
    expect(tokenRequests.map((params) => params.get('client_id'))).toEqual(['old-client'])
    await expect(provider.tokens({ issuer: base })).resolves.toMatchObject({ access_token: 'new-access', issuer: base })
  })
})

describe('McpOAuthClientProvider CIMD support', () => {
  let configDir: string
  let previousEnvUrl: string | undefined
  const serverUrlHash = 'cimd-hash'

  beforeEach(async () => {
    previousEnvUrl = process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV]
    delete process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV]
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-cimd-test-'))
  })

  afterEach(async () => {
    if (previousEnvUrl === undefined) delete process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV]
    else process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV] = previousEnvUrl
    vi.restoreAllMocks()
    await fs.rm(configDir, { recursive: true, force: true })
  })

  describe('clientMetadataUrl resolution and validation', () => {
    it('exposes the official default clientMetadataUrl when using the default callback URL', () => {
      const provider = new McpOAuthClientProvider({ serverUrlHash, configDir })
      expect(provider.redirectUrl).toBe(DEFAULT_MCP_OAUTH_REDIRECT_URL)
      expect(provider.clientMetadataUrl).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)
    })

    it.each([
      ['custom callbackPort', { callbackPort: 23456 }],
      ['custom callbackPath', { callbackPath: '/custom/callback' }]
    ])('disables the official default clientMetadataUrl when %s is set without an override', (_, override) => {
      const provider = new McpOAuthClientProvider({ serverUrlHash, configDir, ...override })
      expect(provider.clientMetadataUrl).toBeUndefined()
    })

    it('disables CIMD when clientMetadataUrl is null or empty string', () => {
      process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV] = 'https://env.example.com/oauth/client.json'
      expect(
        new McpOAuthClientProvider({ serverUrlHash, configDir, clientMetadataUrl: null }).clientMetadataUrl
      ).toBeUndefined()
      expect(
        new McpOAuthClientProvider({ serverUrlHash, configDir, clientMetadataUrl: '' }).clientMetadataUrl
      ).toBeUndefined()
      expect(
        new McpOAuthClientProvider({ serverUrlHash, configDir, clientMetadataUrl: '   ' }).clientMetadataUrl
      ).toBeUndefined()
    })

    it('preserves an explicit valid HTTPS clientMetadataUrl verbatim', () => {
      const customUrl = 'https://custom.example.com/oauth/client-metadata.json?v=1'
      const provider = new McpOAuthClientProvider({ serverUrlHash, configDir, clientMetadataUrl: customUrl })
      expect(provider.clientMetadataUrl).toBe(customUrl)
    })

    it.each([
      ['non-HTTPS scheme', 'http://example.com/meta.json'],
      ['root URL without path', 'https://example.com'],
      ['root slash path', 'https://example.com/'],
      ['malformed URL', 'not-a-url']
    ])(
      'delegates validation and rejects invalid explicit clientMetadataUrl (%s) with InvalidClientMetadata',
      (_, invalidUrl) => {
        let caught: unknown
        try {
          new McpOAuthClientProvider({ serverUrlHash, configDir, clientMetadataUrl: invalidUrl })
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(OAuthError)
        expect((caught as OAuthError).code).toBe(OAuthErrorCode.InvalidClientMetadata)
      }
    )

    it('supports overriding or disabling clientMetadataUrl via CHERRY_MCP_OAUTH_CLIENT_METADATA_URL', () => {
      const envUrl = 'https://dev.example.com/oauth/client.json'
      process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV] = envUrl
      const customPortProvider = new McpOAuthClientProvider({ serverUrlHash, configDir, callbackPort: 23456 })
      expect(customPortProvider.clientMetadataUrl).toBe(envUrl)

      for (const disabledValue of ['off', 'NONE', 'False']) {
        process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV] = disabledValue
        const disabledProvider = new McpOAuthClientProvider({ serverUrlHash, configDir })
        expect(disabledProvider.clientMetadataUrl).toBeUndefined()
      }

      process.env[MCP_OAUTH_CLIENT_METADATA_URL_ENV] = 'https://example.com/'
      const fallbackDefault = new McpOAuthClientProvider({ serverUrlHash, configDir })
      expect(fallbackDefault.clientMetadataUrl).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)

      const fallbackCustomPort = new McpOAuthClientProvider({ serverUrlHash, configDir, callbackPort: 23456 })
      expect(fallbackCustomPort.clientMetadataUrl).toBeUndefined()
    })
  })

  describe('CIMD protocol flows', () => {
    const serverUrl = 'https://cimd-resource.example.com/mcp'
    const resourceMetadataUrl = 'https://cimd-resource.example.com/.well-known/oauth-protected-resource/mcp'
    const issuer = 'https://cimd-auth.example.com'

    it.each([false, true])(
      'authorizes and silently refreshes via CIMD when client_id_metadata_document_supported=true (registration_endpoint present=%s)',
      async (includeRegistrationEndpoint) => {
        const provider = new McpOAuthClientProvider({ serverUrlHash, configDir })
        const redirect = vi.spyOn(provider, 'redirectToAuthorization').mockResolvedValue()
        const requests: string[] = []
        const tokenRequests: Array<{ params: URLSearchParams; authHeader: string | null }> = []
        let registerCalls = 0
        let expectedToken = 'cimd-access-1'

        const makeFetch = () => async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input.toString()
          requests.push(url)
          if (url === serverUrl) {
            if (new Headers(init?.headers).get('authorization') === `Bearer ${expectedToken}`) {
              return Response.json({ jsonrpc: '2.0', id: 1, result: {} })
            }
            return new Response(null, {
              status: 401,
              headers: { 'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"` }
            })
          }
          if (url === resourceMetadataUrl) {
            return Response.json({ resource: serverUrl, authorization_servers: [issuer] })
          }
          if (url === `${issuer}/.well-known/oauth-authorization-server`) {
            return Response.json({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              ...(includeRegistrationEndpoint ? { registration_endpoint: `${issuer}/register` } : {}),
              response_types_supported: ['code'],
              grant_types_supported: ['authorization_code', 'refresh_token'],
              code_challenge_methods_supported: ['S256'],
              token_endpoint_auth_methods_supported: ['none'],
              authorization_response_iss_parameter_supported: true,
              client_id_metadata_document_supported: true
            })
          }
          if (url === `${issuer}/register`) {
            registerCalls++
            return Response.json({ ...provider.clientMetadata, client_id: 'dcr-should-not-run' })
          }
          if (url === `${issuer}/token`) {
            const params = new URLSearchParams(String(init?.body))
            tokenRequests.push({ params, authHeader: new Headers(init?.headers).get('authorization') })
            if (params.get('grant_type') === 'authorization_code') {
              return Response.json({
                access_token: 'cimd-access-1',
                refresh_token: 'cimd-refresh-1',
                token_type: 'Bearer',
                expires_in: 3600
              })
            }
            if (params.get('grant_type') === 'refresh_token') {
              return Response.json({
                access_token: 'cimd-access-2',
                refresh_token: 'cimd-refresh-2',
                token_type: 'Bearer',
                expires_in: 3600
              })
            }
          }
          throw new Error(`Unexpected OAuth request: ${url}`)
        }

        const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
          authProvider: provider,
          fetch: makeFetch()
        })

        await expect(
          provider.withAuthorizationFlow(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }))
        ).rejects.toBeInstanceOf(UnauthorizedError)

        const authUrl = redirect.mock.calls[0]?.[0]
        expect(authUrl).toBeInstanceOf(URL)
        expect(authUrl?.searchParams.get('client_id')).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)
        expect(authUrl?.searchParams.get('redirect_uri')).toBe(DEFAULT_MCP_OAUTH_REDIRECT_URL)
        expect(registerCalls).toBe(0)

        await provider.withAuthorizationCallback(() =>
          transport.finishAuth(new URLSearchParams({ code: 'cimd-auth-code', iss: issuer }))
        )

        expect(tokenRequests[0]?.params.get('grant_type')).toBe('authorization_code')
        expect(tokenRequests[0]?.params.get('client_id')).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)
        expect(tokenRequests[0]?.authHeader).toBeNull()
        await transport.close()

        // A fresh provider instance reloads persisted CIMD client_id and refreshes silently.
        const reloadedProvider = new McpOAuthClientProvider({ serverUrlHash, configDir })
        const reloadedRedirect = vi.spyOn(reloadedProvider, 'redirectToAuthorization').mockResolvedValue()
        expect(await reloadedProvider.clientInformation({ issuer })).toEqual({
          client_id: DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL,
          issuer
        })

        expectedToken = 'cimd-access-2'
        const reloadedTransport = new StreamableHTTPClientTransport(new URL(serverUrl), {
          authProvider: reloadedProvider,
          fetch: makeFetch()
        })
        await reloadedProvider.withAuthorizationFlow(() =>
          reloadedTransport.send({ jsonrpc: '2.0', id: 2, method: 'ping' })
        )

        expect(reloadedRedirect).not.toHaveBeenCalled()
        expect(tokenRequests[1]?.params.get('grant_type')).toBe('refresh_token')
        expect(tokenRequests[1]?.params.get('client_id')).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)
        expect(registerCalls).toBe(0)
        await reloadedTransport.close()
      }
    )

    it('falls back to dynamic client registration when client_id_metadata_document_supported is absent or false', async () => {
      const provider = new McpOAuthClientProvider({ serverUrlHash, configDir })
      const redirect = vi.spyOn(provider, 'redirectToAuthorization').mockResolvedValue()
      let registerCalls = 0

      const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
        authProvider: provider,
        fetch: async (input) => {
          const url = input.toString()
          if (url === serverUrl) {
            return new Response(null, {
              status: 401,
              headers: { 'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"` }
            })
          }
          if (url === resourceMetadataUrl) {
            return Response.json({ resource: serverUrl, authorization_servers: [issuer] })
          }
          if (url === `${issuer}/.well-known/oauth-authorization-server`) {
            return Response.json({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              registration_endpoint: `${issuer}/register`,
              response_types_supported: ['code'],
              grant_types_supported: ['authorization_code', 'refresh_token'],
              code_challenge_methods_supported: ['S256'],
              token_endpoint_auth_methods_supported: ['none'],
              client_id_metadata_document_supported: false
            })
          }
          if (url === `${issuer}/register`) {
            registerCalls++
            return Response.json({ ...provider.clientMetadata, client_id: 'dcr-fallback-client' })
          }
          throw new Error(`Unexpected OAuth request: ${url}`)
        }
      })

      await expect(
        provider.withAuthorizationFlow(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }))
      ).rejects.toBeInstanceOf(UnauthorizedError)

      expect(registerCalls).toBe(1)
      expect(redirect.mock.calls[0]?.[0].searchParams.get('client_id')).toBe('dcr-fallback-client')
      await transport.close()
    })

    it('recovers from invalid_client on stale DCR credentials by switching to CIMD', async () => {
      const seed = new McpOAuthClientProvider({ serverUrlHash, configDir })
      await seed.saveClientInformation({ client_id: 'stale-dcr-client', issuer }, { issuer })
      await seed.saveTokens(
        { access_token: 'stale-access', refresh_token: 'stale-refresh', token_type: 'Bearer', issuer },
        { issuer }
      )

      const provider = new McpOAuthClientProvider({ serverUrlHash, configDir })
      const redirect = vi.spyOn(provider, 'redirectToAuthorization').mockResolvedValue()
      const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
        authProvider: provider,
        fetch: async (input, init) => {
          const url = input.toString()
          if (url === serverUrl) {
            return new Response(null, {
              status: 401,
              headers: { 'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"` }
            })
          }
          if (url === resourceMetadataUrl) {
            return Response.json({ resource: serverUrl, authorization_servers: [issuer] })
          }
          if (url === `${issuer}/.well-known/oauth-authorization-server`) {
            return Response.json({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              response_types_supported: ['code'],
              grant_types_supported: ['authorization_code', 'refresh_token'],
              code_challenge_methods_supported: ['S256'],
              token_endpoint_auth_methods_supported: ['none'],
              client_id_metadata_document_supported: true
            })
          }
          if (url === `${issuer}/token`) {
            const params = new URLSearchParams(String(init?.body))
            if (params.get('client_id') === 'stale-dcr-client') {
              return Response.json({ error: 'invalid_client' }, { status: 400 })
            }
          }
          throw new Error(`Unexpected OAuth request: ${url}`)
        }
      })

      await expect(
        provider.withAuthorizationFlow(() => transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }))
      ).rejects.toBeInstanceOf(UnauthorizedError)

      expect(redirect.mock.calls[0]?.[0].searchParams.get('client_id')).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)
      expect(await provider.clientInformation({ issuer })).toEqual({
        client_id: DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL,
        issuer
      })
      await transport.close()
    })
  })
})

describe('McpOAuthClientProvider pre-configured OAuth & manual fallback', () => {
  let configDir: string

  beforeEach(async () => {
    openMock.mockReset()
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-provider-config-'))
  })

  afterEach(async () => {
    await fs.rm(configDir, { recursive: true, force: true })
  })

  it('uses pre-configured clientId, clientSecret, callbackPort, and scopes with issuer binding and rejects cross-issuer reuse', async () => {
    const provider = new McpOAuthClientProvider({
      serverUrlHash: 'preconfig-1',
      configDir,
      callbackPort: 8080,
      clientId: ' preconfig-client ',
      clientSecret: 'preconfig-secret',
      scopes: ' read write '
    })

    expect(provider.redirectUrl).toBe('http://localhost:8080/oauth/callback')
    expect(provider.clientMetadata).toMatchObject({
      redirect_uris: ['http://localhost:8080/oauth/callback'],
      token_endpoint_auth_method: 'client_secret_basic',
      scope: 'read write'
    })
    // Before any issuer is bound, first use returns the configured client without stamping ctx.issuer.
    expect(await provider.clientInformation({ issuer: 'https://auth.example.com' })).toEqual({
      client_id: 'preconfig-client',
      client_secret: 'preconfig-secret'
    })

    // Ignores dynamic registration info that does not match the configured clientId.
    await provider.saveClientInformation({ client_id: 'dynamic-client', issuer: 'https://auth.example.com' })
    expect(await provider.clientInformation({ issuer: 'https://auth.example.com' })).toEqual({
      client_id: 'preconfig-client',
      client_secret: 'preconfig-secret'
    })

    // Once bound to issuer A, subsequent reads match issuer A and reject issuer B without leaking secrets.
    await provider.saveClientInformation(
      { client_id: 'preconfig-client', issuer: 'https://auth.example.com' },
      { issuer: 'https://auth.example.com' }
    )
    expect(await provider.clientInformation({ issuer: 'https://auth.example.com/' })).toEqual({
      client_id: 'preconfig-client',
      client_secret: 'preconfig-secret',
      issuer: 'https://auth.example.com'
    })
    await expect(provider.clientInformation({ issuer: 'https://other-as.example.com' })).rejects.toBeInstanceOf(
      AuthorizationServerMismatchError
    )

    // After invalidating credentials, the configured client can bind cleanly again.
    await provider.invalidateCredentials('all')
    expect(await provider.clientInformation({ issuer: 'https://other-as.example.com' })).toEqual({
      client_id: 'preconfig-client',
      client_secret: 'preconfig-secret'
    })
  })

  it('rejects advertised authorization server changes before sending pre-configured clientSecret to a new issuer', async () => {
    const serverUrl = 'https://mcp-pinned.example.com/mcp'
    const issuerA = 'https://auth-a.example.com'
    const issuerB = 'https://auth-b.example.com'
    let activeIssuer = issuerA
    const bRequests: string[] = []

    const fetchFn = async (input: RequestInfo | URL) => {
      const url = input.toString()
      if (url.startsWith(issuerB)) bRequests.push(url)
      if (url.startsWith('https://mcp-pinned.example.com/.well-known/oauth-protected-resource')) {
        return Response.json({ resource: serverUrl, authorization_servers: [activeIssuer] })
      }
      if (url === `${activeIssuer}/.well-known/oauth-authorization-server`) {
        return Response.json({
          issuer: activeIssuer,
          authorization_endpoint: `${activeIssuer}/authorize`,
          token_endpoint: `${activeIssuer}/token`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic']
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }

    const provider = new McpOAuthClientProvider({
      serverUrlHash: 'preconfig-issuer-isolation',
      configDir,
      clientId: 'pinned-client',
      clientSecret: 'super-secret'
    })
    provider.prepareAuthorization = async () => undefined
    openMock.mockResolvedValue(undefined)

    expect(await provider.withAuthorizationFlow(() => auth(provider, { serverUrl, fetchFn }))).toBe('REDIRECT')

    activeIssuer = issuerB
    await expect(provider.withAuthorizationFlow(() => auth(provider, { serverUrl, fetchFn }))).rejects.toBeInstanceOf(
      AuthorizationServerMismatchError
    )
    expect(bRequests).toEqual([`${issuerB}/.well-known/oauth-authorization-server`])
  })

  it('prefers pre-configured clientId over default CIMD metadata URL during authorization', async () => {
    const provider = new McpOAuthClientProvider({
      serverUrlHash: 'preconfig-over-cimd',
      configDir,
      clientId: 'static-client-id',
      clientSecret: 'static-client-secret'
    })

    expect(provider.redirectUrl).toBe(DEFAULT_MCP_OAUTH_REDIRECT_URL)
    expect(provider.clientMetadataUrl).toBe(DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL)
    expect(await provider.clientInformation({ issuer: 'https://auth.example.com' })).toEqual({
      client_id: 'static-client-id',
      client_secret: 'static-client-secret'
    })
  })

  it('rejects non-HTTPS authServerMetadataUrl and resolves configured HTTPS metadata with callback issuer binding', async () => {
    expect(
      () =>
        new McpOAuthClientProvider({
          serverUrlHash: 'bad-meta',
          configDir,
          authServerMetadataUrl: 'http://insecure.example.com/.well-known/openid-configuration'
        })
    ).toThrow(/HTTPS/i)

    const customMetadataUrl = 'https://proxy.example.com/custom-as-metadata.json'
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      expect(input.toString()).toBe(customMetadataUrl)
      return Response.json({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        response_types_supported: ['code'],
        scopes_supported: ['openid', 'offline_access']
      })
    })
    const provider = new McpOAuthClientProvider({
      serverUrlHash: 'custom-meta',
      configDir,
      authServerMetadataUrl: customMetadataUrl,
      fetchFn
    })

    await provider.withAuthorizationFlow(async () => {
      const state = await provider.discoveryState()
      expect(state?.authorizationServerUrl).toBe('https://auth.example.com')
      expect(state?.authorizationServerMetadata?.token_endpoint).toBe('https://auth.example.com/token')
      await provider.state()
    })

    const callbackReader = new McpOAuthClientProvider({
      serverUrlHash: 'custom-meta',
      configDir,
      authServerMetadataUrl: customMetadataUrl,
      fetchFn
    })
    await callbackReader.withAuthorizationCallback(async () => {
      const bound = await callbackReader.discoveryState()
      expect(bound?.authorizationServerMetadata?.issuer).toBe('https://auth.example.com')
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('follows authServerMetadataUrl redirects with redirect: manual and rejects non-HTTPS redirect targets', async () => {
    const seenRedirects: Array<RequestRedirect | undefined> = []
    const httpsRedirectFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirects.push(init?.redirect)
      const url = input.toString()
      if (url === 'https://mcp.example.com/custom-as-metadata') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://auth.example.com/.well-known/oauth-authorization-server' }
        })
      }
      if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
        return Response.json({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          response_types_supported: ['code']
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const provider = new McpOAuthClientProvider({
      serverUrlHash: 'meta-redirect-https',
      configDir,
      authServerMetadataUrl: 'https://mcp.example.com/custom-as-metadata',
      fetchFn: httpsRedirectFetch
    })

    const state = await provider.discoveryState()
    expect(state?.authorizationServerUrl).toBe('https://auth.example.com')
    expect(seenRedirects).toEqual(['manual', 'manual'])

    const downgradeFetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://insecure.example.com/.well-known/oauth-authorization-server' }
      })
    })
    const downgradeProvider = new McpOAuthClientProvider({
      serverUrlHash: 'meta-redirect-downgrade',
      configDir,
      authServerMetadataUrl: 'https://mcp.example.com/custom-as-metadata',
      fetchFn: downgradeFetch
    })

    await expect(downgradeProvider.discoveryState()).rejects.toThrow(/HTTPS/i)
    expect(downgradeFetch).toHaveBeenCalledTimes(1)
  })

  it('reports authorizationUrl when open succeeds or fails while onAuthorizationUrl is registered', async () => {
    const provider = new McpOAuthClientProvider({ serverUrlHash: 'manual-fallback', configDir })
    provider.prepareAuthorization = async () => undefined
    // The provider stamps the pending authorization state onto the URL it opens.
    const state = await provider.state()
    const seen: Array<{ url: string; browserOpened: boolean }> = []
    provider.onAuthorizationUrl = (info) => seen.push(info)

    openMock.mockResolvedValueOnce(undefined)
    await provider.redirectToAuthorization(new URL('https://auth.example.com/authorize?client_id=abc'))
    expect(seen).toEqual([
      { url: `https://auth.example.com/authorize?client_id=abc&state=${state}`, browserOpened: true }
    ])

    openMock.mockRejectedValueOnce(new Error('No browser available'))
    await provider.redirectToAuthorization(new URL('https://auth.example.com/authorize?client_id=def'))
    expect(seen[1]).toEqual({
      url: `https://auth.example.com/authorize?client_id=def&state=${state}`,
      browserOpened: false
    })

    provider.onAuthorizationUrl = undefined
    openMock.mockRejectedValueOnce(new Error('Still no browser'))
    await expect(provider.redirectToAuthorization(new URL('https://auth.example.com/authorize'))).rejects.toThrow(
      'Still no browser'
    )
  })
})
