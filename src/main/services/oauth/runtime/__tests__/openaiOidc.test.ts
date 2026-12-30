import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { oidcSettings } = vi.hoisted(() => ({
  oidcSettings: { current: undefined as undefined | { issuer?: string; clientId?: string; scope?: string } }
}))

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }))
vi.mock('@data/services/ProviderService', () => ({
  providerService: { getByProviderId: () => ({ settings: { oidc: oidcSettings.current } }) }
}))

import { oauthErrorCodes } from '@shared/ipc/errors/oauth'

import { openAiOidcOAuthProvider } from '../providers/openaiOidc'

const ISSUER = 'https://auth.example.com/realms/homelab'

function mockDiscovery(overrides: Record<string, string> = {}) {
  vi.mocked(net.fetch).mockResolvedValueOnce(
    Response.json({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
      token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
      ...overrides
    })
  )
}

function jwt(payload: object): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`
}

describe('OpenAI (OIDC) OAuth provider', () => {
  beforeEach(() => {
    vi.mocked(net.fetch).mockReset()
    oidcSettings.current = { issuer: `${ISSUER}/`, clientId: ' cherry-studio ' }
  })

  it('runs PKCE against the endpoints the configured issuer advertises', async () => {
    mockDiscovery()
    const client = await openAiOidcOAuthProvider.createClient()
    const [discoveryUrl, discoveryInit] = vi.mocked(net.fetch).mock.calls[0]
    expect(discoveryUrl).toBe(`${ISSUER}/.well-known/openid-configuration`)
    // A followed redirect could swap in another server's endpoints over plain HTTP.
    expect(discoveryInit?.redirect).toBe('error')

    const { authUrl, codeVerifier } = client.createAuthorizationRequest()
    const url = new URL(authUrl)
    expect(url.origin + url.pathname).toBe(`${ISSUER}/protocol/openid-connect/auth`)
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'cherry-studio',
      redirect_uri: 'http://localhost:29874/oauth/callback',
      scope: 'openid profile email offline_access',
      code_challenge_method: 'S256'
    })

    vi.mocked(net.fetch).mockResolvedValueOnce(Response.json({ access_token: 'token' }))
    await client.exchangeCode('code', codeVerifier)
    const [tokenUrl, init] = vi.mocked(net.fetch).mock.calls[1]
    expect(tokenUrl).toBe(`${ISSUER}/protocol/openid-connect/token`)
    expect(new URLSearchParams(String(init?.body)).get('client_id')).toBe('cherry-studio')
    // A followed 307/308 would resend the code and verifier to an address nobody checked.
    expect(init?.redirect).toBe('error')
  })

  it('requests the configured scope instead of the default', async () => {
    oidcSettings.current = { issuer: ISSUER, clientId: 'app', scope: 'openid offline_access api://gateway/access' }
    mockDiscovery()
    const client = await openAiOidcOAuthProvider.createClient()
    expect(new URL(client.createAuthorizationRequest().authUrl).searchParams.get('scope')).toBe(
      'openid offline_access api://gateway/access'
    )
  })

  it.each([
    ['settings', undefined],
    ['issuer', { clientId: 'app' }],
    ['client id', { issuer: ISSUER }]
  ])('refuses to start without %s', async (_name, settings) => {
    oidcSettings.current = settings
    await expect(openAiOidcOAuthProvider.createClient()).rejects.toThrow(/required/)
    expect(net.fetch).not.toHaveBeenCalled()
  })

  it('refuses a plain-HTTP issuer off this machine but allows a local identity provider', async () => {
    oidcSettings.current = { issuer: 'http://auth.example.com', clientId: 'app' }
    await expect(openAiOidcOAuthProvider.createClient()).rejects.toThrow(/https/)
    expect(net.fetch).not.toHaveBeenCalled()

    const local = 'http://localhost:8080/realms/dev'
    oidcSettings.current = { issuer: local, clientId: 'app' }
    mockDiscovery({ issuer: local, authorization_endpoint: `${local}/auth`, token_endpoint: `${local}/token` })
    await expect(openAiOidcOAuthProvider.createClient()).resolves.toBeDefined()
  })

  it('rejects a document from another issuer or with an insecure token endpoint', async () => {
    mockDiscovery({ issuer: 'https://evil.example' })
    await expect(openAiOidcOAuthProvider.createClient()).rejects.toThrow(/different issuer/)

    mockDiscovery({ token_endpoint: 'http://auth.example.com/token' })
    await expect(openAiOidcOAuthProvider.createClient()).rejects.toThrow(/https/)
  })

  it.each(['http://auth.example.com', 'not a url'])('reports %s as an insecure issuer', async (issuer) => {
    oidcSettings.current = { issuer, clientId: 'app' }
    await expect(openAiOidcOAuthProvider.createClient()).rejects.toMatchObject({
      code: oauthErrorCodes.OIDC_ISSUER_INSECURE
    })
  })

  it.each([
    ['the server is unreachable', () => Promise.reject(new TypeError('net::ERR_CONNECTION_REFUSED'))],
    ['the realm does not exist', () => Promise.resolve(new Response('', { status: 404 }))],
    ['the page is not JSON', () => Promise.resolve(new Response('<html>'))],
    ['the document has no endpoints', () => Promise.resolve(Response.json({ issuer: ISSUER }))],
    ['the document names another issuer', () => Promise.resolve(Response.json({ issuer: 'https://evil.example' }))]
  ])('reports a discovery failure when %s', async (_name, respond) => {
    vi.mocked(net.fetch).mockImplementationOnce(respond)
    await expect(openAiOidcOAuthProvider.createClient()).rejects.toMatchObject({
      code: oauthErrorCodes.OIDC_DISCOVERY_FAILED
    })
  })

  it('names the account from the access token and tolerates opaque tokens', () => {
    expect(openAiOidcOAuthProvider.extractAccountId(jwt({ sub: '1', preferred_username: 'sam' }))).toBe('sam')
    expect(openAiOidcOAuthProvider.extractAccountId(jwt({ sub: '1' }))).toBe('1')
    expect(openAiOidcOAuthProvider.extractAccountId('opaque')).toBeNull()
  })
})
