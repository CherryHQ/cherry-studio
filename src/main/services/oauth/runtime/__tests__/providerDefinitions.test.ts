import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  net: {
    fetch: vi.fn()
  }
}))

vi.mock('@main/services/analytics/attribution', () => ({
  bindAccount: vi.fn(),
  clearAccount: vi.fn()
}))

import { net } from 'electron'

import { bindAccount } from '@main/services/analytics/attribution'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import { GROK_CLI_PROVIDER_ID } from '@shared/data/presets/grokCli'

import { CHERRYIN_CONFIG } from '../../CherryInOAuthConfig'
import { oauthProviderDefinitions } from '../providerDefinitions'
import { cherryInOAuthProvider } from '../providers/cherryin'

function discoveryResponse(authorizationEndpoint: string, tokenEndpoint: string): Response {
  return {
    ok: true,
    json: async () => ({ authorization_endpoint: authorizationEndpoint, token_endpoint: tokenEndpoint })
  } as unknown as Response
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

describe('oauthProviderDefinitions', () => {
  it('extracts Codex account id from a base64url JWT payload', () => {
    const payload = base64UrlJson({
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'account-123'
      }
    })
    const token = `${base64UrlJson({ alg: 'none' })}.${payload}.signature`

    expect(oauthProviderDefinitions[OPENAI_CODEX_PROVIDER_ID].extractAccountId?.(token)).toBe('account-123')
  })

  it('returns null for malformed Codex access tokens', () => {
    expect(oauthProviderDefinitions[OPENAI_CODEX_PROVIDER_ID].extractAccountId?.('not-a-jwt')).toBeNull()
  })
})

// `grokDiscoveryCache` is module-global. The reject case throws before caching,
// so it leaves the cache empty for the caching case that follows — keep that
// order (reject before success) so neither test sees a polluted cache.
describe('Grok OIDC discovery host-pinning', () => {
  beforeEach(() => {
    vi.mocked(net.fetch).mockReset()
  })

  it('rejects a discovery document whose token endpoint points off x.ai', async () => {
    vi.mocked(net.fetch).mockResolvedValue(
      discoveryResponse('https://auth.x.ai/oauth2/auth', 'https://evil.example/token')
    )
    await expect(oauthProviderDefinitions[GROK_CLI_PROVIDER_ID].createClient()).rejects.toThrow(/unexpected endpoint/)
  })

  it('forwards the sign-in cancellation signal to the discovery request', async () => {
    const controller = new AbortController()
    vi.mocked(net.fetch).mockResolvedValue(
      discoveryResponse('https://auth.x.ai/oauth2/auth', 'https://evil.example/token')
    )

    await expect(
      oauthProviderDefinitions[GROK_CLI_PROVIDER_ID].createClient({ signal: controller.signal })
    ).rejects.toThrow(/unexpected endpoint/)
    expect(net.fetch).toHaveBeenCalledWith('https://auth.x.ai/.well-known/openid-configuration', {
      headers: { Accept: 'application/json' },
      signal: controller.signal
    })
  })
})

describe('CherryIN HTTP callback contract', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each(['headers', 'body'])('times out a stalled API-key response at the %s stage', async (stage) => {
    const timeout = new AbortController()
    const timeoutError = new DOMException('API-key request timed out', 'TimeoutError')
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
    vi.mocked(net.fetch).mockImplementationOnce(async (_url, options) => {
      if (stage === 'headers') {
        return new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
        })
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            options?.signal?.addEventListener('abort', () => controller.error(options.signal?.reason), { once: true })
          }
        })
      )
    })
    let result: unknown = 'pending'
    void cherryInOAuthProvider.afterPersistTokens({ access_token: 'private-token' }, {}).catch((error) => {
      result = error
    })
    timeout.abort(timeoutError)

    await vi.waitFor(() => expect(result).toBe(timeoutError), { timeout: 200 })
    expect(timeoutSpy).toHaveBeenCalledWith(30_000)
  })

  it('uses the registered loopback URI for both authorization and token exchange', async () => {
    const client = cherryInOAuthProvider.createClient({ oauthServer: 'https://open.cherryin.net' })
    const request = client.createAuthorizationRequest()
    const url = new URL(request.authUrl)
    expect(url.origin).toBe('https://open.cherryin.net')
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:29873/oauth/callback')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(request.state).not.toBe('')
    expect(cherryInOAuthProvider.transport).toMatchObject({
      hosts: ['127.0.0.1'],
      port: 29873,
      path: '/oauth/callback'
    })
    vi.mocked(net.fetch).mockImplementationOnce(async (_url, options) => {
      const body = new URLSearchParams(String(options?.body))
      expect(body.get('redirect_uri')).toBe(url.searchParams.get('redirect_uri'))
      expect(body.get('code_verifier')).toBe(request.codeVerifier)
      expect(body.get('code')).toBe('test-code')
      return new Response(JSON.stringify({ access_token: 'test-token' }))
    })
    await expect(client.exchangeCode('test-code', request.codeVerifier)).resolves.toMatchObject({
      access_token: 'test-token'
    })
  })

  it('rejects an untrusted authorization host before opening a browser', () => {
    expect(() => cherryInOAuthProvider.createClient({ oauthServer: 'https://evil.example' })).toThrow(/Unauthorized/)
    // `.dev` was dropped from the allowlist in #26842: it is neither offered
    // in the UI nor an authorized host anymore.
    expect(() => cherryInOAuthProvider.createClient({ oauthServer: 'https://open.cherryin.dev' })).toThrow(
      /Unauthorized/
    )
  })

  it('sends token exchange/refresh to the non-default apiHost when only apiHost is given (#26842 host switch, #29888)', async () => {
    // .ai is deliberately NOT the default host, so an implementation that
    // ignores `apiHost` and always posts to the default would fail here;
    // refresh is exercised as well as exchange.
    const client = cherryInOAuthProvider.createClient({ apiHost: 'https://open.cherryin.ai' })
    const request = client.createAuthorizationRequest()
    // Only `apiHost` is given (no oauthServer): the token endpoint must
    // still follow it instead of falling back to the .net default.

    const tokenUrls: string[] = []
    vi.mocked(net.fetch).mockImplementation(async (url) => {
      tokenUrls.push(String(url))
      return new Response(JSON.stringify({ access_token: 'test-token' }))
    })
    await expect(client.exchangeCode('test-code', request.codeVerifier)).resolves.toMatchObject({
      access_token: 'test-token'
    })
    await expect(client.refresh('refresh-token')).resolves.toMatchObject({ access_token: 'test-token' })
    expect(tokenUrls).toEqual(['https://open.cherryin.ai/oauth2/token', 'https://open.cherryin.ai/oauth2/token'])
  })

  it('registers the experiment binding only for the pinned .ai host, independent of allowlist order (#29888)', async () => {
    // The binding gate used to be ALLOWED_HOSTS[0], which #26842 flipped to
    // .net; the established .ai binding must be preserved explicitly.
    expect(CHERRYIN_CONFIG.EXPERIMENT_BINDING_HOST).toBe('https://open.cherryin.ai')
    expect(CHERRYIN_CONFIG.EXPERIMENT_BINDING_HOST).not.toBe(CHERRYIN_CONFIG.ALLOWED_HOSTS[0])

    vi.mocked(net.fetch).mockImplementation(async () => new Response(JSON.stringify([])))
    vi.mocked(bindAccount).mockClear()
    await cherryInOAuthProvider.afterPersistTokens({ access_token: 'tok' }, { apiHost: 'https://open.cherryin.ai' })
    expect(bindAccount).toHaveBeenCalledWith('cherryin', expect.any(String), expect.any(Function))

    vi.mocked(bindAccount).mockClear()
    await cherryInOAuthProvider.afterPersistTokens({ access_token: 'tok' }, { apiHost: 'https://open.cherryin.net' })
    expect(bindAccount).not.toHaveBeenCalled()
  })
})
