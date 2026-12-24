import { eq, sql } from 'drizzle-orm'

import { appStateTable } from '@data/db/schemas/appState'
import type { mcpServerTable } from '@data/db/schemas/mcpServer'
import type { DbOrTx } from '@data/db/types'
import type { AuthConfig } from '@shared/data/types/provider'
import type { VaultPartition } from '@shared/ipc/schemas/vault'
import { encodeVaultSecretKey, isVaultRef, VAULT_REF_PREFIX } from '@shared/utils/vault'

import { assertExpectedVaultRef } from './vaultRefs'

export const vaultMetaKey = 'vault:meta'
export interface VaultMeta {
  version: 1
  vmkFingerprint: string
  migrationV1CompletedAt: number | null
}

type WriteCredential = (partition: VaultPartition, secretKey: string, schemaType: string, value: string) => string
type TransformCredential = (path: string[], schema: string, value: string) => string | undefined
export const channelSecrets = new Set([
  'bot_token',
  'app_secret',
  'encrypt_key',
  'verification_token',
  'client_secret',
  'secret',
  'app_token'
])
const sensitiveUrlQuery = new Set(['api_key', 'apikey', 'token', 'access_token', 'key', 'secret', 'auth', 'password'])
const sensitiveArg = /^--(?:api[-_]key|access[-_]token|token|secret|password)(=|$)/i

export function readVaultMeta(tx: DbOrTx): VaultMeta | undefined {
  const row = tx
    .select({ value: appStateTable.value })
    .from(appStateTable)
    .where(eq(appStateTable.key, vaultMetaKey))
    .get()
  if (!row) return undefined
  const meta = row.value as VaultMeta | null
  if (
    meta?.version !== 1 ||
    typeof meta.vmkFingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(meta.vmkFingerprint) ||
    (meta.migrationV1CompletedAt !== null && !Number.isSafeInteger(meta.migrationV1CompletedAt))
  ) {
    throw new Error('Invalid vault metadata')
  }
  return meta
}

export function hasBusinessVaultRefs(tx: DbOrTx): boolean {
  return (
    tx.all(sql`
    SELECT 1 WHERE
      EXISTS (SELECT 1 FROM user_provider WHERE instr(api_keys, ${VAULT_REF_PREFIX}) OR instr(auth_config, ${VAULT_REF_PREFIX}) OR instr(provider_settings, ${VAULT_REF_PREFIX}))
      OR EXISTS (SELECT 1 FROM mcp_server WHERE instr(env, ${VAULT_REF_PREFIX}) OR instr(headers, ${VAULT_REF_PREFIX}) OR instr(config_sample, ${VAULT_REF_PREFIX}) OR instr(base_url, ${VAULT_REF_PREFIX}) OR instr(args, ${VAULT_REF_PREFIX}))
      OR EXISTS (SELECT 1 FROM preference WHERE instr(value, ${VAULT_REF_PREFIX}))
      OR EXISTS (SELECT 1 FROM agent_channel WHERE instr(config, ${VAULT_REF_PREFIX}))
      OR EXISTS (SELECT 1 FROM plugin_secret WHERE instr(secret_value, ${VAULT_REF_PREFIX}))
  `).length > 0
  )
}

export function authReference(auth: AuthConfig | null): string | undefined {
  const ref =
    auth?.type === 'iam-gcp'
      ? auth.credentials?.__cherryVaultRef
      : auth && '__cherryVaultRef' in auth && auth.__cherryVaultRef
  return isVaultRef(ref) ? ref : undefined
}

export function authSchema(auth: AuthConfig): string | undefined {
  if (auth.type === 'oauth' && (auth.accessToken || auth.refreshToken)) return 'provider.oauth'
  if (auth.type === 'iam-aws' && (auth.accessKeyId || auth.secretAccessKey)) return 'provider.aws'
  if (auth.type === 'iam-gcp' && auth.credentials) return 'provider.gcp'
  return undefined
}

export function projectAuthConfig(auth: AuthConfig | null): AuthConfig | null {
  if (!auth) return null
  switch (auth.type) {
    case 'oauth':
      return { type: auth.type, clientId: auth.clientId, expiresAt: auth.expiresAt, accountId: auth.accountId }
    case 'iam-aws':
      return { type: auth.type, region: auth.region }
    case 'iam-gcp':
      return { type: auth.type, project: auth.project, location: auth.location }
    default:
      return auth
  }
}

export function makeStoredAuthConfig(auth: AuthConfig, ref: string): AuthConfig {
  if (auth.type === 'iam-gcp') {
    return { type: auth.type, project: auth.project, location: auth.location, credentials: { __cherryVaultRef: ref } }
  }
  const marker = { ...projectAuthConfig(auth), __cherryVaultRef: ref }
  return marker as AuthConfig
}

function containsUrlCredential(value: string): boolean {
  try {
    const url = new URL(value)
    return Boolean(
      url.username ||
      url.password ||
      [...url.searchParams.keys()].some((key) => sensitiveUrlQuery.has(key.toLowerCase()))
    )
  } catch {
    return false
  }
}

export function mapRecord(
  fields: Record<string, string> | null | undefined,
  transform: (key: string, value: string) => string | undefined
) {
  if (!fields) return fields
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, value]) => {
      const updated = transform(key, value)
      return updated === undefined ? [] : [[key, updated]]
    })
  )
}

type McpCredentialFields = Partial<
  Pick<typeof mcpServerTable.$inferSelect, 'env' | 'headers' | 'configSample' | 'baseUrl' | 'args'>
>

export function mapMcpCredentials(
  fields: McpCredentialFields,
  transform: TransformCredential,
  isPreviousSecret: (path: string[]) => boolean = () => false
): McpCredentialFields {
  const { env, headers, configSample, baseUrl, args } = fields
  const result: McpCredentialFields = {}
  if (env !== undefined) result.env = mapRecord(env, (key, value) => transform(['env', key], 'mcp.env', value))
  if (headers !== undefined)
    result.headers = mapRecord(headers, (key, value) => transform(['headers', key], 'mcp.header', value))
  if (configSample !== undefined) {
    result.configSample = configSample?.env
      ? {
          ...configSample,
          env:
            mapRecord(configSample.env, (key, value) => transform(['sample-env', key], 'mcp.sample-env', value)) ??
            undefined
        }
      : configSample
  }
  if (baseUrl !== undefined) {
    const path = ['base-url']
    result.baseUrl =
      baseUrl !== null && (isVaultRef(baseUrl) || containsUrlCredential(baseUrl) || isPreviousSecret(path))
        ? (transform(path, 'mcp.url', baseUrl) ?? null)
        : baseUrl
  }
  if (args !== undefined) {
    result.args =
      args?.map((arg, index) => {
        const match = sensitiveArg.exec(arg)
        const previous = args[index - 1]
        const path = ['args', String(index)]
        const sensitive =
          match?.[1] === '=' ||
          (previous !== undefined && sensitiveArg.exec(previous)?.[1] === '' && !arg.startsWith('--'))
        return sensitive || isVaultRef(arg) || isPreviousSecret(path) ? (transform(path, 'mcp.arg', arg) ?? '') : arg
      }) ?? null
  }
  return result
}

export type TransformVaultCredentials = (partition: VaultPartition, id: string[]) => TransformCredential
export function migrateVaultCredentialsTx(
  tx: DbOrTx,
  write: WriteCredential,
  transformBusinessCredentials: (tx: DbOrTx, transform: TransformVaultCredentials) => void
): void {
  const meta = readVaultMeta(tx)
  if (!meta) throw new Error('Vault metadata is missing')
  if (meta.migrationV1CompletedAt !== null) return
  transformBusinessCredentials(tx, (partition, id) => (path, schema, value) => {
    const secretKey = encodeVaultSecretKey([...id, ...path])
    if (isVaultRef(value)) {
      assertExpectedVaultRef(value, partition, secretKey)
      return value
    }
    return value || partition === 'plugins' ? write(partition, secretKey, schema, value) : value
  })
  tx.update(appStateTable)
    .set({ value: { ...meta, migrationV1CompletedAt: Date.now() } })
    .where(eq(appStateTable.key, vaultMetaKey))
    .run()
}
