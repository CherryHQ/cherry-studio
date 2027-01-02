import type { PkceOAuthClient } from './PkceOAuthClient'

export interface OAuthAccount {
  /** Provider account id associated with the OAuth session, when available. */
  accountId: string | null
}

export interface OAuthTokenCredentials {
  accessToken: string
  accountId?: string | null
}

export interface OAuthTokenStoreData {
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  accountId?: string
}

export interface OAuthTokenStore {
  get(providerId: string): Promise<OAuthTokenStoreData | null>
  /**
   * Persist the OAuth session. When `expectedRefreshToken` is given the write is
   * a no-op unless the stored session is still OAuth *and* still carries that
   * exact refresh token — the refresh path uses it so a network round-trip that
   * resolves after a logout (session → api-key) or a re-login (a different
   * session) cannot clobber the current credential with its now-stale token.
   */
  set(
    providerId: string,
    data: OAuthTokenStoreData,
    clientId: string,
    options?: { expectedRefreshToken?: string }
  ): Promise<void>
  /**
   * Return false if the session changed and no tokens were cleared.
   * Drop the stored OAuth tokens. `disableProvider` also flips the provider to
   * disabled — correct for providers whose only credential is the OAuth session
   * (Codex, Grok), but wrong for one that can also hold a manual API key
   * (CherryIN), where disabling would take the manual key down with it.
   */
  clear(
    providerId: string,
    options?: {
      disableProvider?: boolean
      /**
       * Conditional clear (a terminal refresh failure): only drop the session
       * when it still carries this refresh token, so a re-login that landed
       * during the failed refresh is not torn down with it. Omit for a
       * user-initiated logout, which clears unconditionally.
       */
      expectedRefreshToken?: string
    }
  ): Promise<boolean>
}

export interface LoopbackCallbackConfig {
  /** Loopback hosts to bind, in priority order (e.g. ['127.0.0.1', '::1']). */
  hosts: readonly string[]
  port: number
  /** Callback path the provider redirects to (e.g. '/auth/callback'). */
  path: string
  /** Full redirect URI registered with the provider's OAuth client. */
  redirectUri: string
}

export interface OAuthRuntimeProviderContext {
  forceRefresh?: boolean
  signal?: AbortSignal
}

export interface OAuthRuntimeProviderDefinition<
  TContext extends OAuthRuntimeProviderContext = OAuthRuntimeProviderContext,
  TSideEffect extends object = object
> {
  providerId: string
  clientId: string
  /**
   * Whether clearing the OAuth session (logout / unrecoverable token loss) also
   * disables the provider. `true` for OAuth-only providers (Codex, Grok) where
   * no credential remains; `false`/omitted for providers that can fall back to a
   * manual API key (CherryIN), so logout never strips that key's enablement.
   */
  clearDisablesProvider?: boolean
  /** Release resources tied to the previous login after sign-in, a committed clear, or runtime shutdown. */
  disposeSessionResources?(): void
  transport: LoopbackCallbackConfig
  createClient(context?: TContext): PkceOAuthClient | Promise<PkceOAuthClient>
  extractAccountId?(accessToken: string): string | null
  /**
   * Identifies the user-configured servers a session is for. A sign-in whose key changed
   * while the browser was open is discarded instead of being stored for the new servers.
   */
  connectionKey?(): string
  matchesSignInContext?(current: TContext, requested: TContext): boolean
  /**
   * Post-exchange side effect, run *after* the tokens are persisted so a failure
   * here never discards a valid token (CherryIN fetches the user's API keys).
   * Its result is returned only to the initiator window, after the HTTP callback.
   */
  afterPersistTokens?(
    tokenData: { access_token: string; refresh_token?: string; expires_in?: number },
    context: TContext
  ): Promise<TSideEffect | void>
}
