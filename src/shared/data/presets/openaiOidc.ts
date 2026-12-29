/**
 * The "OpenAI (OIDC)" provider reaches any OpenAI-compatible endpoint that
 * validates OIDC access tokens (e.g. a LiteLLM gateway behind Keycloak or
 * Entra ID) instead of static API keys. The user supplies the endpoint, issuer
 * and public client id; `OAuthRuntimeService` runs discovery + PKCE sign-in and
 * the runtime config builder injects the bearer token, refreshing on expiry.
 */
export const OPENAI_OIDC_PROVIDER_ID = 'openai-oidc' as const

/** Requested when the user leaves the scope field empty. `offline_access` yields a refresh token. */
export const OPENAI_OIDC_DEFAULT_SCOPE = 'openid profile email offline_access'

/**
 * Loopback callback the user registers with their identity provider. The host is
 * `localhost` because Entra ID's portal rejects `http://127.0.0.1` redirect URIs.
 */
export const OPENAI_OIDC_CALLBACK = {
  port: 29874,
  path: '/oauth/callback',
  redirectUri: 'http://localhost:29874/oauth/callback'
} as const

/** True for the canonical, login-based OpenAI (OIDC) provider. */
export function isOpenAiOidcProviderId(providerId: string): boolean {
  return providerId === OPENAI_OIDC_PROVIDER_ID
}
