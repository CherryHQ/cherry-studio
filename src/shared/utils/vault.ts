import type { VaultPartition } from '@shared/ipc/schemas/vault'

export const VAULT_REF_PREFIX = '__cherry_vault_v1__:'

export function encodeVaultSecretKey(segments: readonly string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join('/')
}

export function decodeVaultSecretKey(secretKey: string): string[] {
  return secretKey.split('/').map((segment) => decodeURIComponent(segment))
}

export function makeVaultRef(partition: VaultPartition, secretKey: string): string {
  return `${VAULT_REF_PREFIX}${partition}/${secretKey}`
}

export function isVaultRef(value: unknown): value is `${typeof VAULT_REF_PREFIX}${string}` {
  return typeof value === 'string' && value.startsWith(VAULT_REF_PREFIX)
}

export const MASKED_VAULT_SECRET = '••••••••'
export function isCredentialPlaceholder(value: string) {
  return value.startsWith(MASKED_VAULT_SECRET) || isVaultRef(value)
}
export interface VaultTarget {
  partition: VaultPartition
  secretKey: string
  schemaType: string
}
function target(partition: VaultPartition, path: string[], schemaType: string): VaultTarget {
  return { partition, secretKey: encodeVaultSecretKey(path), schemaType }
}
export const providerApiKey = (id: string, keyId: string) =>
  target('providers', [id, 'api-keys', keyId], 'provider.api-key')
export const providerHeader = (id: string, key: string) => target('providers', [id, 'headers', key], 'provider.header')
export const providerAuthConfig = (id: string, schema = 'provider.auth-config') =>
  target('providers', [id, 'auth-config'], schema)
export const preferenceSecret = (scope: string, key: string, ...path: string[]) =>
  target('preferences', [scope, key, ...path], 'preference.secret')
export const channelField = (id: string, key: string) => target('channels', [id, key], 'channel.config')
export const mcpField = (id: string, path: string[], schema: string) => target('mcp', [id, ...path], schema)

const sensitiveUrlQuery = new Set([
  'apikey',
  'token',
  'accesstoken',
  'key',
  'secret',
  'auth',
  'password',
  'sig',
  'signature',
  'xamzsignature'
])
const isSensitiveUrlQuery = (key: string) => sensitiveUrlQuery.has(key.toLowerCase().replace(/[-_]/g, ''))

export function maskMcpUrl(value: string) {
  if (!containsUrlCredential(value)) return value
  const url = new URL(value)
  if (url.username) url.username = MASKED_VAULT_SECRET
  if (url.password) url.password = MASKED_VAULT_SECRET
  for (const key of new Set(url.searchParams.keys())) {
    if (isSensitiveUrlQuery(key)) url.searchParams.set(key, MASKED_VAULT_SECRET)
  }
  return url.href.replaceAll(encodeURIComponent(MASKED_VAULT_SECRET), MASKED_VAULT_SECRET)
}

export function containsUrlCredential(value: string): boolean {
  try {
    const url = new URL(value)
    return Boolean(url.username || url.password || [...url.searchParams.keys()].some(isSensitiveUrlQuery))
  } catch {
    return false
  }
}
