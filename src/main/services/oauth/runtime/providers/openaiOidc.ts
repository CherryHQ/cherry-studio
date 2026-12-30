import { net } from 'electron'
import * as z from 'zod'

import { providerService } from '@data/services/ProviderService'
import {
  OPENAI_OIDC_CALLBACK,
  OPENAI_OIDC_DEFAULT_SCOPE,
  OPENAI_OIDC_PROVIDER_ID,
  openAiOidcConnectionKey
} from '@shared/data/presets/openaiOidc'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'

import { OAuthServiceError, OAuthSignInError } from '../../errors'
import { PkceOAuthClient } from '../PkceOAuthClient'
import type { OAuthRuntimeProviderContext, OAuthRuntimeProviderDefinition } from '../types'

const DISCOVERY_HTTP_TIMEOUT_MS = 30_000
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const DiscoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string()
})

const ProfileClaimsSchema = z.object({
  preferred_username: z.string().min(1).optional(),
  email: z.string().min(1).optional(),
  sub: z.string().min(1).optional()
})

function readSettings() {
  const oidc = providerService.getByProviderId(OPENAI_OIDC_PROVIDER_ID).settings.oidc
  return {
    issuer: oidc?.issuer?.trim().replace(/\/+$/, '') ?? '',
    clientId: oidc?.clientId?.trim() ?? '',
    scope: oidc?.scope?.trim() || OPENAI_OIDC_DEFAULT_SCOPE
  }
}

/** Codes and refresh tokens travel to these URLs, so plain HTTP is allowed only for an IdP on this machine. */
function isSecureUrl(url: string): boolean {
  const parsed = URL.parse(url)
  return parsed?.protocol === 'https:' || (parsed?.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
}

function discoveryError(message: string, cause?: unknown) {
  return new OAuthSignInError(oauthErrorCodes.OIDC_DISCOVERY_FAILED, message, { cause })
}

async function fetchDiscoveryDocument(issuer: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(DISCOVERY_HTTP_TIMEOUT_MS)
  try {
    const response = await net.fetch(`${issuer}/.well-known/openid-configuration`, {
      headers: { Accept: 'application/json' },
      // A redirect could leave https and return another server's endpoints.
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    if (!response.ok) throw discoveryError(`OIDC discovery failed: ${response.status}`)
    return DiscoverySchema.parse(await response.json())
  } catch (error) {
    if (error instanceof OAuthSignInError) throw error
    throw discoveryError(`OIDC discovery failed: ${error instanceof Error ? error.message : String(error)}`, error)
  }
}

async function discover(issuer: string, signal?: AbortSignal) {
  if (!isSecureUrl(issuer)) {
    throw new OAuthSignInError(
      oauthErrorCodes.OIDC_ISSUER_INSECURE,
      `OIDC URL must use https (http is allowed for localhost only): ${issuer}`
    )
  }
  const document = await fetchDiscoveryDocument(issuer, signal)
  if (document.issuer.replace(/\/+$/, '') !== issuer) {
    throw discoveryError(`OIDC discovery returned a different issuer: ${document.issuer}`)
  }
  const insecure = [document.authorization_endpoint, document.token_endpoint].find((url) => !isSecureUrl(url))
  if (insecure !== undefined) throw discoveryError(`OIDC discovery returned an endpoint without https: ${insecure}`)
  return { authorizeUrl: document.authorization_endpoint, tokenUrl: document.token_endpoint }
}

/** Display name only; the gateway is what validates the token. Opaque tokens have none. */
function extractAccountId(accessToken: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf-8'))
    const claims = ProfileClaimsSchema.parse(payload)
    return claims.preferred_username ?? claims.email ?? claims.sub ?? null
  } catch {
    return null
  }
}

export const openAiOidcOAuthProvider = {
  providerId: OPENAI_OIDC_PROVIDER_ID,
  // User-configured, so it is read when tokens are persisted.
  get clientId() {
    return readSettings().clientId
  },
  // OAuth is the only credential; logout/token loss disables the provider.
  clearDisablesProvider: true,
  transport: {
    hosts: ['127.0.0.1', '::1'],
    port: OPENAI_OIDC_CALLBACK.port,
    path: OPENAI_OIDC_CALLBACK.path,
    redirectUri: OPENAI_OIDC_CALLBACK.redirectUri
  },
  createClient: async (context?: OAuthRuntimeProviderContext) => {
    const { issuer, clientId, scope } = readSettings()
    if (!issuer || !clientId) {
      throw new OAuthServiceError('OIDC issuer and client ID are required')
    }
    const endpoints = await discover(issuer, context?.signal)
    return new PkceOAuthClient({
      ...endpoints,
      clientId,
      redirectUri: OPENAI_OIDC_CALLBACK.redirectUri,
      scope,
      rejectTokenRedirects: true
    })
  },
  extractAccountId,
  connectionKey: () => {
    const { endpointConfigs, settings } = providerService.getByProviderId(OPENAI_OIDC_PROVIDER_ID)
    return openAiOidcConnectionKey({ endpointConfigs, oidc: settings.oidc })
  }
} satisfies OAuthRuntimeProviderDefinition
