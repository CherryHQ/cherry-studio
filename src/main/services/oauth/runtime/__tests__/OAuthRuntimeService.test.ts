import { shell } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const providerStore = new Map<string, { authConfig?: unknown; isEnabled?: boolean }>()
  const refreshMock = vi.fn()
  const afterPersistMock = vi.fn()
  const clientMock = {
    refresh: refreshMock,
    createAuthorizationRequest: vi.fn(() => ({ authUrl: 'https://auth/x', state: 'st', codeVerifier: 'cv' })),
    exchangeCode: vi.fn()
  }
  const createClientMock = vi.fn<
    (context?: { signal?: AbortSignal }) => typeof clientMock | Promise<typeof clientMock>
  >(() => clientMock)
  return {
    providerStore,
    // Token host each CherryIN refresh targeted, in call order. The CherryIN
    // `createClient` mock below resolves it from the context it was given —
    // mirroring production token-host resolution — so a queued refresh can be
    // asserted to have run against its own (post-switch) host.
    cherryInRefreshHosts: [] as string[],
    disposeSessionResources: vi.fn(),
    refreshMock,
    afterPersistMock,
    createClientMock,
    // One controllable fake OAuth client shared by every provider definition.
    clientMock,
    transportMock: {
      ready: Promise.resolve(),
      tryAcquire: vi.fn(() => true),
      waitForAuthorizationCode: vi
        .fn<(state: string, signal: AbortSignal) => Promise<string>>()
        .mockResolvedValue('auth-code'),
      close: vi.fn()
    },
    providerServiceMock: {
      getAuthConfigForRuntime: vi.fn((id: string) => providerStore.get(id)?.authConfig ?? null),
      update: vi.fn((id: string, patch: Record<string, unknown>) => {
        providerStore.set(id, { ...providerStore.get(id), ...patch })
      })
    }
  }
})

vi.mock('@data/services/ProviderService', () => ({ providerService: h.providerServiceMock }))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }
}))
vi.mock('@main/core/lifecycle', () => ({
  BaseService: class {
    protected onInit(): void {}
  },
  Injectable: () => (target: unknown) => target,
  ServicePhase: () => (target: unknown) => target,
  Phase: { WhenReady: 'whenReady' }
}))
vi.mock('electron', () => ({ shell: { openExternal: vi.fn() }, net: { fetch: vi.fn() } }))
vi.mock('../LoopbackCallbackTransport', () => ({
  LoopbackCallbackTransport: vi.fn(function LoopbackCallbackTransportMock() {
    return h.transportMock
  })
}))
vi.mock('../providerDefinitions', () => ({
  oauthProviderDefinitions: {
    codex: {
      providerId: 'codex',
      clientId: 'codex-client',
      clearDisablesProvider: true,
      disposeSessionResources: h.disposeSessionResources,
      transport: { hosts: ['127.0.0.1'], port: 0, path: '/cb', redirectUri: 'http://127.0.0.1/cb' },
      createClient: (context?: { signal?: AbortSignal }) => h.createClientMock(context),
      extractAccountId: () => null
    },
    cherryin: {
      providerId: 'cherryin',
      clientId: 'cherryin-client',
      transport: { hosts: ['127.0.0.1'], port: 0, path: '/cb', redirectUri: 'http://127.0.0.1/cb' },
      createClient: (context?: { apiHost?: string; oauthServer?: string }) => {
        // Mirror providers/cherryin.ts token-host resolution so the refresh
        // destination is observable instead of discarding the context.
        const tokenHost = context?.oauthServer ?? context?.apiHost ?? 'https://open.cherryin.net'
        return {
          ...h.clientMock,
          refresh: (token: string) => {
            h.cherryInRefreshHosts.push(tokenHost)
            return h.refreshMock(token)
          }
        }
      },
      afterPersistTokens: (tokenData: unknown, context: unknown) => h.afterPersistMock(tokenData, context)
    }
  }
}))

import { OAuthServiceError, OAuthSignInCancelledError, OAuthTransientError } from '../../errors'
import { OAuthRuntimeService } from '../OAuthRuntimeService'
import { OAuthHttpError } from '../PkceOAuthClient'

class TestOAuthRuntimeService extends OAuthRuntimeService {
  initializeForTest(): void {
    this.onInit()
  }

  stopForTest(): Promise<void> | void {
    return this.onStop()
  }
}

function seedOAuth(id: string, authConfig: Record<string, unknown>): void {
  h.providerStore.set(id, { authConfig: { type: 'oauth', clientId: 'x', ...authConfig } })
}

const FUTURE = () => Date.now() + 1_000_000
const PAST = () => Date.now() - 1_000

describe('OAuthRuntimeService', () => {
  let service: TestOAuthRuntimeService

  beforeEach(() => {
    h.providerStore.clear()
    h.cherryInRefreshHosts.length = 0
    vi.clearAllMocks()
    h.disposeSessionResources.mockReset()
    h.refreshMock.mockReset()
    h.afterPersistMock.mockReset()
    h.createClientMock.mockReset().mockReturnValue(h.clientMock)
    h.transportMock.tryAcquire.mockReset().mockReturnValue(true)
    h.transportMock.waitForAuthorizationCode.mockReset().mockResolvedValue('auth-code')
    h.transportMock.close.mockReset()
    h.transportMock.ready = Promise.resolve()
    vi.mocked(shell.openExternal).mockReset().mockResolvedValue()
    service = new TestOAuthRuntimeService()
    service.initializeForTest()
  })

  it('releases provider resources after a successful login, logout and a single shutdown', async () => {
    h.clientMock.exchangeCode.mockResolvedValue({ access_token: 'new', refresh_token: 'r' })
    const stored: unknown[] = []
    h.disposeSessionResources.mockImplementation(() => stored.push(h.providerStore.get('codex')?.authConfig))
    await service.signIn('win-1', 'codex', 'login')
    await service.logout('codex')
    await service.stopForTest()
    await service.stopForTest()
    expect(stored).toEqual([
      expect.objectContaining({ type: 'oauth', accessToken: 'new' }),
      { type: 'api-key' },
      { type: 'api-key' }
    ])
  })

  it('does not open the browser until the callback port is listening', async () => {
    let listening!: () => void
    h.transportMock.ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    h.clientMock.exchangeCode.mockResolvedValue({ access_token: 'token' })
    const login = service.signIn('win-1', 'codex', 'ready-test')
    await vi.waitFor(() => expect(h.transportMock.waitForAuthorizationCode).toHaveBeenCalledOnce())
    expect(shell.openExternal).not.toHaveBeenCalled()
    listening()
    await expect(login).resolves.toEqual({ accountId: null })
    expect(shell.openExternal).toHaveBeenCalledWith('https://auth/x')
  })

  it('returns provisioned API keys after loopback login without exposing OAuth tokens', async () => {
    h.clientMock.exchangeCode.mockResolvedValue({ access_token: 'private-token', refresh_token: 'private-refresh' })
    h.afterPersistMock.mockImplementation(async (_tokens, context) => {
      expect(context.apiHost).toBe('https://open.cherryin.net')
      expect(h.providerStore.get('cherryin')?.authConfig).toMatchObject({ accessToken: 'private-token' })
      return { apiKeys: 'provisioned-key' }
    })
    await expect(
      service.signIn('win-1', 'cherryin', 'http-login', { apiHost: 'https://open.cherryin.net' })
    ).resolves.toEqual({
      accountId: null,
      apiKeys: 'provisioned-key'
    })
  })

  it('returns a still-valid token without refreshing', async () => {
    seedOAuth('codex', { accessToken: 'tok', expiresAt: FUTURE(), accountId: 'acc' })
    expect(await service.getValidAccessToken('codex')).toEqual({ accessToken: 'tok', accountId: 'acc' })
    expect(h.refreshMock).not.toHaveBeenCalled()
  })

  // W1 + item4: a transient refresh failure must NOT log the user out, and must
  // surface a retriable error rather than a null the caller reads as signed-out.
  it('throws a transient error and keeps the stored token when a refresh fails transiently (network/5xx)', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockRejectedValue(new Error('network down'))

    await expect(service.getValidAccessToken('codex')).rejects.toThrow(OAuthTransientError)
    const stored = h.providerStore.get('codex')
    expect(stored?.authConfig).toMatchObject({ type: 'oauth', refreshToken: 'r' })
    expect(stored?.isEnabled).toBeUndefined()
  })

  // A 408 from the token endpoint is transient too — must keep the session.
  it('throws a transient error and keeps the stored token when a refresh returns 408 (request timeout)', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockRejectedValue(new OAuthHttpError('timeout', 408, ''))

    await expect(service.getValidAccessToken('codex')).rejects.toThrow(OAuthTransientError)
    expect(h.providerStore.get('codex')?.authConfig).toMatchObject({ type: 'oauth' })
  })

  // W1 terminal + B1: a rejected refresh token clears the session, and codex
  // (OAuth-only) is also disabled.
  it('clears and disables an OAuth-only provider when the refresh token is rejected (4xx)', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockRejectedValue(new OAuthHttpError('bad', 400, '{"error":"invalid_grant"}'))

    expect(await service.getValidAccessToken('codex')).toBeNull()
    const stored = h.providerStore.get('codex')
    expect(stored?.authConfig).toEqual({ type: 'api-key' })
    expect(stored?.isEnabled).toBe(false)
  })

  // B1: the same terminal clear for a provider with a manual key must keep it enabled.
  it('clears but does NOT disable a provider that can hold a manual API key', async () => {
    seedOAuth('cherryin', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockRejectedValue(new OAuthHttpError('bad', 400, '{}'))

    expect(await service.getValidAccessToken('cherryin')).toBeNull()
    const stored = h.providerStore.get('cherryin')
    expect(stored?.authConfig).toEqual({ type: 'api-key' })
    expect(stored?.isEnabled).toBeUndefined()
  })

  // B1 race: a logout that lands while a refresh is in flight must win — the
  // late refresh must not resurrect the session, and no token is handed out.
  it('does not resurrect the session when a logout races an in-flight refresh', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockImplementation(async () => {
      // Simulate the user logging out during the token endpoint round-trip.
      await service.logout('codex')
      return { access_token: 'resurrected', refresh_token: 'r2', expires_in: 3600 }
    })

    expect(await service.getValidAccessToken('codex')).toBeNull()
    expect(h.providerStore.get('codex')?.authConfig).toEqual({ type: 'api-key' })
  })

  // B1 race, cross-session: logout → re-login installs a NEW oauth session while
  // the old refresh is in flight. The stale refresh must not clobber the new
  // login (same `type:'oauth'`, different refresh token).
  it('does not clobber a re-login that races an in-flight refresh, and fails the stale request closed', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockImplementation(async () => {
      // Simulate logout + a fresh sign-in during the token endpoint round-trip.
      seedOAuth('codex', { accessToken: 'new-login', refreshToken: 'r-new', expiresAt: FUTURE() })
      return { access_token: 'stale', refresh_token: 'r2', expires_in: 3600 }
    })

    // The stale refresh must neither persist nor hand its token (nor the new
    // session's) to this in-flight request — fail closed so it retries cleanly.
    expect(await service.getValidAccessToken('codex')).toBeNull()
    // The new login is left intact, never overwritten by the stale refresh.
    expect(h.providerStore.get('codex')?.authConfig).toMatchObject({ accessToken: 'new-login', refreshToken: 'r-new' })
  })

  // Dedup must be per-session: a re-login's own refresh must not reuse (and act
  // on the terminal result of) the superseded session's in-flight refresh, which
  // would clear the freshly-installed session.
  it('does not reuse a superseded session refresh for a re-logged-in session', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r-old', expiresAt: PAST() })
    let resolveOld: (v: unknown) => void = () => {}
    const oldRefresh = new Promise((res) => {
      resolveOld = res
    })
    h.refreshMock.mockImplementation(async (token: string) => {
      if (token === 'r-old') {
        await oldRefresh
        throw new OAuthHttpError('bad', 400, '{"error":"invalid_grant"}') // old session terminally fails
      }
      return { access_token: 'fresh-new', refresh_token: 'r-new2', expires_in: 3600 } // new session refreshes fine
    })

    // Kick off the old-session refresh (hangs on the network).
    const oldCall = service.getValidAccessToken('codex')
    // A re-login installs a new session, then its own request forces a refresh.
    seedOAuth('codex', { accessToken: 'new-login', refreshToken: 'r-new', expiresAt: PAST() })
    const newToken = await service.getValidAccessToken('codex', { forceRefresh: true })

    // The new session got its OWN refresh, not the old (terminal) one.
    expect(newToken).toEqual({ accessToken: 'fresh-new', accountId: null })
    expect(h.providerStore.get('codex')?.authConfig).toMatchObject({ type: 'oauth', accessToken: 'fresh-new' })

    // Now let the old refresh finish terminally — it must not clear the new session.
    resolveOld(undefined)
    await oldCall
    expect(h.providerStore.get('codex')?.authConfig).toMatchObject({ type: 'oauth', accessToken: 'fresh-new' })
  })

  // A terminal failure of the OLD refresh must not tear down a session a
  // re-login installed while that refresh was in flight.
  it('does not clear a re-login when the old refresh fails terminally', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockImplementation(async () => {
      seedOAuth('codex', { accessToken: 'new-login', refreshToken: 'r-new', expiresAt: FUTURE() })
      throw new OAuthHttpError('bad', 400, '{"error":"invalid_grant"}')
    })

    expect(await service.getValidAccessToken('codex')).toBeNull()
    const stored = h.providerStore.get('codex')
    expect(stored?.authConfig).toMatchObject({ type: 'oauth', accessToken: 'new-login', refreshToken: 'r-new' })
    expect(h.disposeSessionResources).not.toHaveBeenCalled()
    expect(stored?.isEnabled).not.toBe(false)
  })

  it('deduplicates concurrent refreshes', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockResolvedValue({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 })

    const [a, b] = await Promise.all([service.getValidAccessToken('codex'), service.getValidAccessToken('codex')])
    expect(h.refreshMock).toHaveBeenCalledTimes(1)
    expect(a?.accessToken).toBe('new')
    expect(b?.accessToken).toBe('new')
  })

  // F1 (#29888): refreshes from the same starting token are serialized
  // against the single persisted session. When host A's refresh fails
  // transiently, the queued host-B caller runs its OWN refresh afterwards
  // instead of inheriting A's failure — but never in parallel, so the
  // starting refresh token is never spent twice concurrently.
  it('runs a queued different-host refresh after the previous host fails transiently', async () => {
    seedOAuth('cherryin', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    let rejectFirst!: (error: unknown) => void
    let refreshCalls = 0
    h.refreshMock.mockImplementation(() => {
      refreshCalls += 1
      if (refreshCalls === 1) {
        // Host A's refresh hangs, then fails transiently.
        return new Promise((_resolve, reject) => {
          rejectFirst = reject
        })
      }
      // Host B's own refresh succeeds.
      return Promise.resolve({ access_token: 'b-token', refresh_token: 'r2', expires_in: 3600 })
    })

    const aOutcome = service
      .getValidAccessToken('cherryin', { apiHost: 'https://open.cherryin.ai' })
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(h.refreshMock).toHaveBeenCalledTimes(1))

    const bOutcome = service.getValidAccessToken('cherryin', { apiHost: 'https://open.cherryin.net' })
    // B is queued behind A: it has not spent the starting token yet.
    await vi.waitFor(() => expect(h.refreshMock).toHaveBeenCalledTimes(1))

    rejectFirst(new Error('host A unavailable'))
    expect(await aOutcome).toBeInstanceOf(OAuthTransientError)

    const bToken = await bOutcome
    expect(bToken?.accessToken).toBe('b-token')
    expect(h.refreshMock).toHaveBeenCalledTimes(2)
    // The queued refresh ran against B's own host, not A's: the first attempt
    // targeted .ai, the queued retry targeted .net.
    expect(h.cherryInRefreshHosts).toEqual(['https://open.cherryin.ai', 'https://open.cherryin.net'])
    // A's transient failure must not clear B's refreshed session.
    expect(h.providerStore.get('cherryin')?.authConfig).toMatchObject({ type: 'oauth', accessToken: 'b-token' })
  })

  // Blocking (#29888): when host A succeeds first and rotates r -> r2, the
  // queued host-B caller must reuse the single persisted session instead of
  // presenting the spent r again (its persist would be discarded and the
  // caller would incorrectly report "authentication required").
  it('reuses the rotated persisted session for a queued different-host refresh', async () => {
    seedOAuth('cherryin', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    let resolveFirst!: (value: unknown) => void
    h.refreshMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        })
    )

    const aOutcome = service.getValidAccessToken('cherryin', { apiHost: 'https://open.cherryin.ai' })
    await vi.waitFor(() => expect(h.refreshMock).toHaveBeenCalledTimes(1))

    const bOutcome = service.getValidAccessToken('cherryin', { apiHost: 'https://open.cherryin.net' })
    await vi.waitFor(() => expect(h.refreshMock).toHaveBeenCalledTimes(1))

    resolveFirst({ access_token: 'a-token', refresh_token: 'r2', expires_in: 3600 })

    await expect(aOutcome).resolves.toEqual({ accessToken: 'a-token', accountId: null })
    await expect(bOutcome).resolves.toEqual({ accessToken: 'a-token', accountId: null })
    // The starting token was spent exactly once; B reused A's persisted token.
    expect(h.refreshMock).toHaveBeenCalledTimes(1)
    expect(h.providerStore.get('cherryin')?.authConfig).toMatchObject({
      type: 'oauth',
      accessToken: 'a-token',
      refreshToken: 'r2'
    })
    expect(h.cherryInRefreshHosts).toEqual(['https://open.cherryin.ai'])
  })

  // Same-endpoint coalescing (#29888): concurrent callers aimed at the SAME
  // host share a single refresh attempt — including its transient failure —
  // instead of each queued caller falling through to its own token-endpoint
  // call once the predecessor fails.
  it('shares a transient refresh failure with concurrent same-host callers', async () => {
    seedOAuth('cherryin', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    let rejectFirst!: (error: unknown) => void
    let refreshCalls = 0
    h.refreshMock.mockImplementation(() => {
      refreshCalls += 1
      if (refreshCalls === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject
        })
      }
      return Promise.reject(new Error('host unavailable'))
    })

    const outcomes = [1, 2, 3].map(() =>
      service.getValidAccessToken('cherryin', { apiHost: 'https://open.cherryin.ai' }).catch((error: unknown) => error)
    )
    await vi.waitFor(() => expect(h.refreshMock).toHaveBeenCalledTimes(1))

    rejectFirst(new Error('host unavailable'))
    for (const outcome of outcomes) {
      expect(await outcome).toBeInstanceOf(OAuthTransientError)
    }
    // One shared attempt only, against the single shared host.
    expect(h.refreshMock).toHaveBeenCalledTimes(1)
    expect(h.cherryInRefreshHosts).toEqual(['https://open.cherryin.ai'])
  })

  // A refresh response may omit a replacement refresh token (the schema
  // permits it, and Codex uses that shape): the starting token is not spent,
  // so the completed refresh must not be cached for reuse. A later
  // force-refresh — e.g. the forced refresh after the just-minted token
  // 401s — has to present the credential again instead of being handed back
  // the same (possibly revoked/expired) access token without any call.
  it('refreshes again when a completed refresh did not rotate the refresh token', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock
      .mockResolvedValueOnce({ access_token: 'first', expires_in: 3600 })
      .mockResolvedValueOnce({ access_token: 'second', expires_in: 3600 })

    await expect(service.getValidAccessToken('codex')).resolves.toEqual({ accessToken: 'first', accountId: null })
    // No rotation was returned, so the stored refresh token is unchanged.
    expect(h.providerStore.get('codex')?.authConfig).toMatchObject({
      type: 'oauth',
      accessToken: 'first',
      refreshToken: 'r'
    })

    await expect(service.getValidAccessToken('codex', { forceRefresh: true })).resolves.toEqual({
      accessToken: 'second',
      accountId: null
    })
    expect(h.refreshMock).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('blocks dispatch after shutdown during refresh (after 401: %s)', async (retry) => {
    seedOAuth('codex', { accessToken: 'tok', refreshToken: 'r', expiresAt: retry ? FUTURE() : PAST(), accountId: null })
    const refresh = Promise.withResolvers<unknown>()
    h.refreshMock.mockReturnValue(refresh.promise)
    const cancel = vi.fn()
    const doFetch = vi.fn().mockResolvedValue({ status: 200 })
    if (retry) doFetch.mockResolvedValueOnce({ status: 401, body: { cancel } })
    const pending = service.authenticatedFetch('codex', () => ({ input: 'x', init: {} }), doFetch)
    await vi.waitFor(() => expect(h.refreshMock).toHaveBeenCalledOnce())
    await service.stopForTest()
    refresh.resolve({ access_token: 'tok2', refresh_token: 'r2', expires_in: 3600 })
    await expect(pending).rejects.toThrow('OAuth runtime is stopping')
    expect(doFetch).toHaveBeenCalledTimes(retry ? 1 : 0)
    if (retry) expect(cancel).toHaveBeenCalledOnce()
  })

  // W3: a server-revoked token 401s before local expiry; authenticatedFetch
  // force-refreshes and retries once with the fresh token.
  it('authenticatedFetch retries once on 401 with a refreshed token', async () => {
    seedOAuth('codex', { accessToken: 'tok', refreshToken: 'r', expiresAt: FUTURE(), accountId: null })
    h.refreshMock.mockResolvedValue({ access_token: 'tok2', refresh_token: 'r2', expires_in: 3600 })

    const doFetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 401, body: { cancel: vi.fn() } })
      .mockResolvedValueOnce({ status: 200 })
    const tokensSeen: string[] = []
    const buildRequest = (creds: { accessToken: string }) => {
      tokensSeen.push(creds.accessToken)
      return { input: 'http://example/api', init: {} }
    }

    const res = await service.authenticatedFetch('codex', buildRequest, doFetch)
    expect(res.status).toBe(200)
    expect(doFetch).toHaveBeenCalledTimes(2)
    expect(tokensSeen).toEqual(['tok', 'tok2'])
  })

  it('authenticatedFetch throws the supplied hint when not signed in', async () => {
    await expect(
      service.authenticatedFetch('codex', () => ({ input: 'x', init: {} }), vi.fn(), {
        notSignedInMessage: 'please sign in'
      })
    ).rejects.toMatchObject({
      statusCode: 401,
      providerId: 'codex',
      message: expect.stringContaining('please sign in')
    })
  })

  it('keeps terminal refresh failures actionable and releases the rejected response', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: FUTURE() })
    h.refreshMock.mockRejectedValue(new OAuthHttpError('Refresh rejected', 401, 'invalid_grant'))
    const cancel = vi.fn()
    const doFetch = vi.fn().mockResolvedValue({ status: 401, body: { cancel } })
    await expect(service.authenticatedFetch('codex', () => ({ input: 'x', init: {} }), doFetch)).rejects.toMatchObject({
      statusCode: 401,
      providerId: 'codex'
    })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(h.providerStore.get('codex')).toMatchObject({ authConfig: { type: 'api-key' }, isEnabled: false })
  })

  // item4: a transient refresh blip mid-chat must surface as a retriable error,
  // NOT the not-signed-in hint (which would push the user through a full OAuth
  // round). The request is never even attempted.
  it('authenticatedFetch surfaces a transient refresh failure instead of the not-signed-in hint', async () => {
    seedOAuth('codex', { accessToken: 'old', refreshToken: 'r', expiresAt: PAST() })
    h.refreshMock.mockRejectedValue(new Error('network down'))
    const doFetch = vi.fn()

    await expect(
      service.authenticatedFetch('codex', () => ({ input: 'x', init: {} }), doFetch, {
        notSignedInMessage: 'please sign in'
      })
    ).rejects.toThrow(OAuthTransientError)
    expect(doFetch).not.toHaveBeenCalled()
  })

  // item4 + resource safety: when the forced refresh after a 401 fails
  // transiently, the transient error propagates AND the discarded 401 body is
  // drained so the undici connection is not leaked.
  it('authenticatedFetch drains the 401 body when the forced refresh fails transiently', async () => {
    seedOAuth('codex', { accessToken: 'tok', refreshToken: 'r', expiresAt: FUTURE(), accountId: null })
    h.refreshMock.mockRejectedValue(new Error('network down'))
    const cancel = vi.fn()
    const doFetch = vi.fn().mockResolvedValue({ status: 401, body: { cancel } })

    await expect(service.authenticatedFetch('codex', () => ({ input: 'x', init: {} }), doFetch)).rejects.toThrow(
      OAuthTransientError
    )
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(doFetch).toHaveBeenCalledTimes(1)
  })

  // CherryIN path: still 401 after the forced-refresh retry → onUnauthorized fires
  // once with the final response, and the 401 is returned (not thrown) for the
  // caller to surface. `context` is accepted and threaded into token refresh.
  it('authenticatedFetch reports a persistent 401 to onUnauthorized and returns it', async () => {
    seedOAuth('cherryin', { accessToken: 'tok', refreshToken: 'r', expiresAt: FUTURE(), accountId: null })
    h.refreshMock.mockResolvedValue({ access_token: 'tok2', refresh_token: 'r2', expires_in: 3600 })

    const doFetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 401, body: { cancel: vi.fn() } })
      .mockResolvedValueOnce({ status: 401 })
    const onUnauthorized = vi.fn()

    const res = await service.authenticatedFetch(
      'cherryin',
      () => ({ input: 'http://example/api', init: {} }),
      doFetch,
      {
        context: { apiHost: 'https://open.cherryin.ai' },
        onUnauthorized
      }
    )

    expect(res.status).toBe(401)
    expect(doFetch).toHaveBeenCalledTimes(2)
    expect(h.refreshMock).toHaveBeenCalledTimes(1)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  // B1 via logout: codex disables, cherryin stays enabled.
  it('logout disables an OAuth-only provider but not one with a manual key', async () => {
    seedOAuth('codex', { accessToken: 'tok' })
    await service.logout('codex')
    expect(h.providerStore.get('codex')?.isEnabled).toBe(false)

    seedOAuth('cherryin', { accessToken: 'tok' })
    await service.logout('cherryin')
    expect(h.providerStore.get('cherryin')?.isEnabled).toBeUndefined()
  })

  // The loopback happy path: exchange the code, persist tokens, enable the
  // provider, and always release the transport.
  it('signIn persists tokens, enables the provider, and closes the transport', async () => {
    h.clientMock.exchangeCode.mockResolvedValue({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 })

    const account = await service.signIn('win-1', 'codex', 'sign-in-request')

    const stored = h.providerStore.get('codex')
    expect(stored?.authConfig).toMatchObject({ accessToken: 'at' })
    expect(stored?.isEnabled).toBe(true)
    expect(h.providerServiceMock.update).toHaveBeenCalledWith('codex', { isEnabled: true })
    expect(account).toEqual({ accountId: null })
    expect(h.transportMock.close).toHaveBeenCalled()
  })

  it('atomically attaches to an active sign-in without starting another flow', async () => {
    let resolveCode: (code: string) => void = () => {}
    h.transportMock.waitForAuthorizationCode.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveCode = resolve
        })
    )
    h.clientMock.exchangeCode.mockResolvedValue({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 })

    const first = service.signIn('win-1', 'codex', 'sign-in-request')
    const attached = service.joinActiveSignIn('win-1', 'codex', 'attach-request')
    expect(h.transportMock.tryAcquire).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(h.transportMock.waitForAuthorizationCode).toHaveBeenCalledTimes(1))

    resolveCode('auth-code')
    await expect(attached).resolves.toEqual({ status: 'completed', account: { accountId: null } })
    await expect(first).resolves.toEqual({ accountId: null })
  })

  it('returns not-found when attaching without an active sign-in', async () => {
    await expect(service.joinActiveSignIn('win-1', 'codex', 'attach-request')).resolves.toEqual({ status: 'not-found' })
    expect(h.transportMock.tryAcquire).not.toHaveBeenCalled()
    expect(h.transportMock.waitForAuthorizationCode).not.toHaveBeenCalled()
  })

  it('cancels an active sign-in and allows an immediate retry', async () => {
    let callbackSignal: AbortSignal | undefined
    h.transportMock.waitForAuthorizationCode.mockImplementation((_state: string, signal: AbortSignal) => {
      callbackSignal = signal
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })

    const first = service.signIn('win-1', 'codex', 'first-request')
    const second = service.signIn('win-1', 'codex', 'second-request')
    const attached = service.joinActiveSignIn('win-1', 'codex', 'attach-request')
    const firstOutcome = first.catch((error: unknown) => error)
    const secondOutcome = second.catch((error: unknown) => error)
    const attachedOutcome = attached.catch((error: unknown) => error)
    await vi.waitFor(() => expect(callbackSignal).toBeInstanceOf(AbortSignal))

    await service.cancelSignIn('win-1', 'codex', 'stale-request')
    expect(callbackSignal?.aborted).toBe(false)

    await service.cancelSignIn('win-1', 'codex', 'attach-request')
    expect(await firstOutcome).toBeInstanceOf(OAuthSignInCancelledError)
    expect(await secondOutcome).toBeInstanceOf(OAuthSignInCancelledError)
    expect(await attachedOutcome).toBeInstanceOf(OAuthSignInCancelledError)
    await expect(service.joinActiveSignIn('win-1', 'codex', 'later-attach')).resolves.toEqual({ status: 'not-found' })

    const retryOutcome = service.signIn('win-1', 'codex', 'retry-request').catch((error: unknown) => error)
    await vi.waitFor(() => expect(h.transportMock.waitForAuthorizationCode).toHaveBeenCalledTimes(2))

    await service.cancelSignIn('win-1', 'codex', 'first-request')
    expect(callbackSignal?.aborted).toBe(false)

    await service.cancelSignIn('win-1', 'codex', 'retry-request')
    expect(await retryOutcome).toBeInstanceOf(OAuthSignInCancelledError)
    expect(h.transportMock.tryAcquire).toHaveBeenCalledTimes(2)
    expect(h.transportMock.close).toHaveBeenCalledTimes(2)
  })

  it('cancels sign-in while the system browser launch is still pending', async () => {
    vi.mocked(shell.openExternal).mockReturnValueOnce(new Promise<void>(() => {}))
    h.transportMock.waitForAuthorizationCode.mockImplementation((_state: string, signal: AbortSignal) => {
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    const outcome = service.signIn('win-1', 'codex', 'pending-browser').catch((error: unknown) => error)
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledOnce())

    await service.cancelSignIn('win-1', 'codex', 'pending-browser')

    expect(await outcome).toBeInstanceOf(OAuthSignInCancelledError)
    expect(h.transportMock.close).toHaveBeenCalledOnce()
  })

  it('cancels while client discovery is pending and allows an immediate retry', async () => {
    let discoverySignal: AbortSignal | undefined
    let rejectDiscovery: (error: Error) => void = () => {}
    h.createClientMock.mockImplementationOnce((context) => {
      discoverySignal = context?.signal
      return new Promise((_resolve, reject) => {
        rejectDiscovery = reject
        context?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })

    const firstOutcome = service.signIn('win-1', 'codex', 'first-request').catch((error: unknown) => error)
    await vi.waitFor(() => expect(h.createClientMock).toHaveBeenCalledTimes(1))
    if (!discoverySignal) {
      rejectDiscovery(new Error('test cleanup'))
      await firstOutcome
    }
    expect(discoverySignal).toBeInstanceOf(AbortSignal)

    await service.cancelSignIn('win-1', 'codex', 'first-request')
    expect(discoverySignal?.aborted).toBe(true)
    expect(await firstOutcome).toBeInstanceOf(OAuthSignInCancelledError)

    h.clientMock.exchangeCode.mockResolvedValue({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 })
    await expect(service.signIn('win-1', 'codex', 'retry-request')).resolves.toEqual({ accountId: null })
    expect(h.createClientMock).toHaveBeenCalledTimes(2)
    expect(h.transportMock.close).toHaveBeenCalledTimes(2)
  })

  it('keeps an exchange failure distinct when cancellation arrives after the callback', async () => {
    let rejectExchange: (error: Error) => void = () => {}
    h.clientMock.exchangeCode.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectExchange = reject
        })
    )

    const outcome = service.signIn('win-1', 'codex', 'sign-in-request').catch((error: unknown) => error)
    await vi.waitFor(() => expect(h.clientMock.exchangeCode).toHaveBeenCalledTimes(1))

    const cancellation = service.cancelSignIn('win-1', 'codex', 'sign-in-request')
    rejectExchange(new Error('token exchange failed'))
    await cancellation

    const error = await outcome
    expect(error).toBeInstanceOf(OAuthServiceError)
    expect(error).not.toBeInstanceOf(OAuthSignInCancelledError)
    expect(error).toHaveProperty('cause', expect.objectContaining({ message: 'token exchange failed' }))
  })

  it('joins an in-flight exchange on stop and does not persist its late result', async () => {
    let resolveExchange: (tokens: { access_token: string; refresh_token: string }) => void = () => {}
    h.clientMock.exchangeCode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExchange = resolve
        })
    )

    const signInOutcome = service.signIn('win-1', 'codex', 'sign-in-request').catch((error: unknown) => error)
    await vi.waitFor(() => expect(h.clientMock.exchangeCode).toHaveBeenCalledTimes(1))

    let stopSettled = false
    const stop = Promise.resolve(service.stopForTest()).then(() => {
      stopSettled = true
    })
    await Promise.resolve()
    expect(stopSettled).toBe(false)

    resolveExchange({ access_token: 'late-token', refresh_token: 'late-refresh' })
    await stop
    await expect(signInOutcome).resolves.toBeInstanceOf(OAuthServiceError)
    expect(h.providerStore.get('codex')?.authConfig).toBeUndefined()
    expect(h.providerServiceMock.update).not.toHaveBeenCalledWith('codex', { isEnabled: true })

    await expect(service.signIn('win-1', 'codex', 'stopped-request')).rejects.toThrow(/stopping/)
    service.initializeForTest()
    h.clientMock.exchangeCode.mockResolvedValue({ access_token: 'at', refresh_token: 'rt' })
    await expect(service.signIn('win-1', 'codex', 'restart-request')).resolves.toEqual({ accountId: null })
  })
})
