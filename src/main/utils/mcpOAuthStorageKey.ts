import crypto from 'node:crypto'

import type { McpOAuthConfig } from '@shared/data/types/mcpServer'

export const DEFAULT_MCP_OAUTH_CALLBACK_PORT = 12346

/** Storage key for a server URL; servers sharing a URL share credentials. */
export function oauthServerUrlHash(serverUrl: string): string {
  return crypto.createHash('md5').update(serverUrl).digest('hex')
}

/** Storage key partitioned by URL and OAuth credential/port/scope/metadata overrides when set. */
export function oauthStorageKey(
  serverUrl: string,
  oauth?: Pick<McpOAuthConfig, 'clientId' | 'callbackPort' | 'scopes' | 'authServerMetadataUrl'>
): string {
  const customCallbackPort =
    oauth?.callbackPort !== undefined && oauth.callbackPort !== DEFAULT_MCP_OAUTH_CALLBACK_PORT
      ? oauth.callbackPort
      : undefined
  if (!oauth?.clientId && customCallbackPort === undefined && !oauth?.scopes && !oauth?.authServerMetadataUrl) {
    return oauthServerUrlHash(serverUrl)
  }
  return crypto
    .createHash('md5')
    .update(
      JSON.stringify([
        serverUrl,
        oauth?.clientId ?? null,
        customCallbackPort ?? null,
        oauth?.scopes ?? null,
        oauth?.authServerMetadataUrl ?? null
      ])
    )
    .digest('hex')
}
