import type EventEmitter from 'events'

import type {
  OAuthClientInformationContext,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens
} from '@modelcontextprotocol/client'
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
  OAuthTokensSchema,
  OpenIdProviderDiscoveryMetadataSchema
} from '@modelcontextprotocol/core'
import * as z from 'zod'

const issuerStamp = { issuer: z.string().optional() }
const StoredOAuthClientInformationSchema: z.ZodType<StoredOAuthClientInformation> = z.union([
  OAuthClientInformationFullSchema.extend(issuerStamp),
  OAuthClientInformationSchema.extend(issuerStamp)
])
const StoredOAuthTokensSchema: z.ZodType<StoredOAuthTokens> = OAuthTokensSchema.extend(issuerStamp)
export const AuthorizationServerMetadataSchema = z.union([OAuthMetadataSchema, OpenIdProviderDiscoveryMetadataSchema])
const OAuthDiscoveryStateSchema: z.ZodType<OAuthDiscoveryState> = z.object({
  authorizationServerUrl: z.string(),
  authorizationServerMetadata: AuthorizationServerMetadataSchema.optional(),
  resourceMetadata: OAuthProtectedResourceMetadataSchema.optional(),
  resourceMetadataUrl: z.string().optional()
})

export const OAuthSecretDataSchema = z.object({
  clientInfoByIssuer: z.record(z.string(), StoredOAuthClientInformationSchema),
  tokensByIssuer: z.record(z.string(), StoredOAuthTokensSchema),
  lastIssuer: z.string().optional(),
  codeVerifier: z.string().optional(),
  state: z.string().optional()
})
export type OAuthSecretData = z.infer<typeof OAuthSecretDataSchema>

export const OAuthStorageSchema = z.object({
  encryptedCredentials: z.string().optional(),
  discoveryState: OAuthDiscoveryStateSchema.optional(),
  lastUpdated: z.number()
})
export type OAuthStorageData = z.infer<typeof OAuthStorageSchema>

export const LegacyOAuthStorageSchema = z.object({
  clientInfo: StoredOAuthClientInformationSchema.optional(),
  tokens: StoredOAuthTokensSchema.optional(),
  codeVerifier: z.string().optional()
})

export { DEFAULT_MCP_OAUTH_CALLBACK_PORT } from '@main/utils/mcpOAuthStorageKey'

export interface IOAuthStorage {
  getClientInformation(ctx?: OAuthClientInformationContext): Promise<StoredOAuthClientInformation | undefined>
  getBoundClientIssuer(clientId: string): Promise<string | undefined>
  saveClientInformation(
    info: StoredOAuthClientInformation | undefined,
    ctx?: OAuthClientInformationContext
  ): Promise<void>
  getTokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined>
  saveTokens(tokens: StoredOAuthTokens | undefined, ctx?: OAuthClientInformationContext): Promise<void>
  getCodeVerifier(): Promise<string>
  saveCodeVerifier(codeVerifier: string): Promise<void>
  getState(): Promise<string | undefined>
  saveState(state: string | undefined): Promise<void>
  getDiscoveryState(): Promise<OAuthDiscoveryState | undefined>
  saveDiscoveryState(state: OAuthDiscoveryState | undefined): Promise<void>
  clear(
    scope?: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
    ctx?: OAuthClientInformationContext
  ): Promise<void>
}

export interface OAuthCallbackServerOptions {
  port: number
  path: string
  events: EventEmitter
}

export interface OAuthProviderOptions {
  serverUrlHash: string
  callbackPort?: number
  callbackPath?: string
  configDir?: string
  clientName?: string
  clientUri?: string
  /** Override CIMD HTTPS URL; pass `null` to disable CIMD. */
  clientMetadataUrl?: string | null
  clientId?: string
  clientSecret?: string
  scopes?: string
  authServerMetadataUrl?: string
  fetchFn?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export interface OAuthProviderConfig {
  serverUrlHash: string
  callbackPort: number
  callbackPath: string
  configDir: string
  clientName: string
  clientUri: string
  clientMetadataUrl?: string
  clientId?: string
  clientSecret?: string
  scopes?: string
  authServerMetadataUrl?: string
}
