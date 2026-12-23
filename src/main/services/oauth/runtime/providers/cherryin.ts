import { randomUUID } from 'node:crypto'

import { net } from 'electron'

import { application } from '@application'
import { bindAccount } from '@main/services/analytics/attribution'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { ApiKeysResponseSchema, CHERRYIN_CONFIG, validateCherryInApiHost } from '../../CherryInOAuthConfig'
import { OAuthServiceError } from '../../errors'
import { PkceOAuthClient } from '../PkceOAuthClient'
import type { OAuthAccount, OAuthRuntimeProviderContext, OAuthRuntimeProviderDefinition } from '../types'

export interface CherryInOAuthContext extends OAuthRuntimeProviderContext {
  oauthServer?: string
  apiHost?: string
}

export interface CherryInSignInResult extends OAuthAccount {
  apiKeys: string
}

const API_KEYS_HTTP_TIMEOUT_MS = 30_000

function resolveCherryInContext(context?: CherryInOAuthContext): { oauthServer: string; apiHost: string } {
  const oauthServer = context?.oauthServer ?? CHERRYIN_CONFIG.ALLOWED_HOSTS[0]
  validateCherryInApiHost(oauthServer)

  const apiHost = context?.apiHost ?? oauthServer
  validateCherryInApiHost(apiHost)
  return { oauthServer, apiHost }
}

async function fetchCherryInApiKeys(accessToken: string, apiHost: string) {
  const response = await net.fetch(`${apiHost}/api/v1/oauth/tokens`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(API_KEYS_HTTP_TIMEOUT_MS)
  })

  if (!response.ok) {
    throw new OAuthServiceError(`Failed to fetch API keys: ${response.status}`)
  }

  const payload = await response.json()
  const keysArray = ApiKeysResponseSchema.parse(payload)
  // Token row IDs are local retry guards only. A rotated or missing ID disables cross-login retries.
  const rows: unknown[] = Array.isArray(payload) ? payload : payload.data
  const ids = rows.flatMap((row) =>
    row &&
    typeof row === 'object' &&
    'id' in row &&
    typeof row.id === 'number' &&
    Number.isSafeInteger(row.id) &&
    row.id > 0
      ? [row.id]
      : []
  )
  const identity = apiHost + '/' + (ids.length ? Math.min(...ids) : randomUUID())
  const apiKeys = keysArray
    .map((key) => key.trim())
    .filter(Boolean)
    .join(',')
  return { apiKeys, identity }
}

export const cherryInOAuthProvider = {
  providerId: SystemProviderIds.cherryin,
  clientId: CHERRYIN_CONFIG.CLIENT_ID,
  transport: {
    hosts: ['127.0.0.1'],
    port: CHERRYIN_CONFIG.CALLBACK_PORT,
    path: CHERRYIN_CONFIG.CALLBACK_PATH,
    redirectUri: CHERRYIN_CONFIG.REDIRECT_URI
  },
  matchesSignInContext: (current, requested) =>
    current.oauthServer === requested.oauthServer && current.apiHost === requested.apiHost,
  createClient: (context?: CherryInOAuthContext) => {
    const { oauthServer, apiHost } = resolveCherryInContext(context)
    const tokenHost = context?.oauthServer ?? apiHost
    return new PkceOAuthClient({
      clientId: CHERRYIN_CONFIG.CLIENT_ID,
      authorizeUrl: `${oauthServer}/oauth2/auth`,
      tokenUrl: `${tokenHost}/oauth2/token`,
      redirectUri: CHERRYIN_CONFIG.REDIRECT_URI,
      scope: CHERRYIN_CONFIG.SCOPES
    })
  },
  afterPersistTokens: async (tokenData, context) => {
    const { apiHost } = resolveCherryInContext(context)
    const accessToken = tokenData.access_token
    const { apiKeys, identity } = await fetchCherryInApiKeys(accessToken, apiHost)
    associate(apiHost, accessToken, identity, context)
    return { apiKeys }
  }
} satisfies OAuthRuntimeProviderDefinition<CherryInOAuthContext, Pick<CherryInSignInResult, 'apiKeys'>>

function associate(apiHost: string, accessToken: string, identity: string, context?: CherryInOAuthContext) {
  if (apiHost === CHERRYIN_CONFIG.ALLOWED_HOSTS[0]) {
    bindAccount('cherryin', identity, async (path, request) => {
      const current = await application
        .get('OAuthRuntimeService')
        .getValidAccessToken(SystemProviderIds.cherryin, context)
      if (current?.accessToken !== accessToken) throw new Error('CherryIN session changed')
      const headers = new Headers(request.headers)
      headers.set('Authorization', 'Bearer ' + accessToken)
      return net.fetch(apiHost + path, { ...request, headers })
    })
  }
}

export async function resumeCherryInBinding() {
  const apiHost = CHERRYIN_CONFIG.ALLOWED_HOSTS[0]
  const credentials = await application
    .get('OAuthRuntimeService')
    .getValidAccessToken(SystemProviderIds.cherryin, { apiHost })
  if (!credentials || !application.get('AnalyticsService').onboardingLogin.pendingBinding('cherryin')) return
  const { identity } = await fetchCherryInApiKeys(credentials.accessToken, apiHost)
  associate(apiHost, credentials.accessToken, identity, { apiHost })
}
