import { and, eq, sql } from 'drizzle-orm'

import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { appStateTable } from '@data/db/schemas/appState'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { pluginSecretTable } from '@data/db/schemas/pluginStorage'
import { preferenceTable } from '@data/db/schemas/preference'
import { userProviderTable } from '@data/db/schemas/userProvider'
import type { DbOrTx } from '@data/db/types'
import type { AuthConfig } from '@shared/data/types/provider'
import type { VaultPartition } from '@shared/ipc/schemas/vault'
import { isSensitiveKey } from '@shared/utils/redaction'

import { isSensitivePreference, mapPreferenceSecrets } from './sensitivePreferences'
import { assertExpectedVaultRef, encodeSecretKey, isVaultRef, vaultRefPrefix } from './vaultRefs'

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
      EXISTS (SELECT 1 FROM user_provider WHERE instr(api_keys, ${vaultRefPrefix}) OR instr(auth_config, ${vaultRefPrefix}) OR instr(provider_settings, ${vaultRefPrefix}))
      OR EXISTS (SELECT 1 FROM mcp_server WHERE instr(env, ${vaultRefPrefix}) OR instr(headers, ${vaultRefPrefix}) OR instr(config_sample, ${vaultRefPrefix}) OR instr(base_url, ${vaultRefPrefix}) OR instr(args, ${vaultRefPrefix}))
      OR EXISTS (SELECT 1 FROM preference WHERE instr(value, ${vaultRefPrefix}))
      OR EXISTS (SELECT 1 FROM agent_channel WHERE instr(config, ${vaultRefPrefix}))
      OR EXISTS (SELECT 1 FROM plugin_secret WHERE instr(secret_value, ${vaultRefPrefix}))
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

function mapRecord(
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

function transformBusinessCredentials(
  tx: DbOrTx,
  transform: (partition: VaultPartition, id: string[]) => TransformCredential,
  reset = false
) {
  for (const row of tx.select().from(userProviderTable).all()) {
    const field = transform('providers', [row.providerId])
    const apiKeys =
      row.apiKeys?.flatMap((entry) => {
        const key = field(['api-keys', entry.id], 'provider.api-key', entry.key)
        return key === undefined ? [] : [{ ...entry, key }]
      }) ?? row.apiKeys
    let authConfig = row.authConfig
    const savedRef = authReference(authConfig)
    const schema = authConfig && authSchema(authConfig)
    if (authConfig && (savedRef || schema)) {
      const value = savedRef ?? JSON.stringify(authConfig)
      const ref = field(['auth-config'], schema || 'provider.auth-config', value)
      // The persisted marker is resolved before business consumers deserialize AuthConfig.
      if (ref !== value) authConfig = ref ? makeStoredAuthConfig(authConfig, ref) : null
    }
    const providerSettings = row.providerSettings?.extraHeaders
      ? {
          ...row.providerSettings,
          extraHeaders:
            mapRecord(row.providerSettings.extraHeaders, (key, value) =>
              isSensitiveKey(key) ? field(['headers', key], 'provider.header', value) : value
            ) ?? undefined
        }
      : row.providerSettings
    if (
      JSON.stringify([apiKeys, authConfig, providerSettings]) !==
      JSON.stringify([row.apiKeys, row.authConfig, row.providerSettings])
    ) {
      tx.update(userProviderTable)
        .set({ apiKeys, authConfig, providerSettings })
        .where(eq(userProviderTable.providerId, row.providerId))
        .run()
    }
  }

  for (const row of tx.select().from(mcpServerTable).all()) {
    const previous = {
      env: row.env,
      headers: row.headers,
      configSample: row.configSample,
      baseUrl: row.baseUrl,
      args: row.args
    }
    const updated = mapMcpCredentials(previous, transform('mcp', [row.id]))
    if (JSON.stringify(updated) !== JSON.stringify(previous)) {
      tx.update(mcpServerTable).set(updated).where(eq(mcpServerTable.id, row.id)).run()
    }
  }

  for (const row of tx.select().from(preferenceTable).all()) {
    if (reset && isSensitivePreference(row.key)) {
      tx.delete(preferenceTable)
        .where(and(eq(preferenceTable.scope, row.scope), eq(preferenceTable.key, row.key)))
        .run()
      continue
    }
    const field = transform('preferences', [])
    const value = mapPreferenceSecrets(row.key, row.value, (secret, path) => {
      if (typeof secret !== 'string') return secret
      return field([row.scope, row.key, ...path], 'preference.secret', secret)
    })
    if (JSON.stringify(value) !== JSON.stringify(row.value)) {
      const match = and(eq(preferenceTable.scope, row.scope), eq(preferenceTable.key, row.key))
      if (value === undefined) tx.delete(preferenceTable).where(match).run()
      else tx.update(preferenceTable).set({ value }).where(match).run()
    }
  }

  for (const row of tx.select().from(agentChannelTable).all()) {
    const field = transform('channels', [row.id])
    let removed = false
    const config = Object.fromEntries(
      Object.entries(row.config).flatMap(([key, value]) => {
        if (!channelSecrets.has(key) || typeof value !== 'string') return [[key, value]]
        const updated = field([key], 'channel.config', value)
        if (updated !== undefined) return [[key, updated]]
        removed = true
        return [[key, '']]
      })
    )
    if (JSON.stringify(config) !== JSON.stringify(row.config)) {
      tx.update(agentChannelTable)
        .set({ config, isActive: row.isActive && !removed })
        .where(eq(agentChannelTable.id, row.id))
        .run()
    }
  }

  for (const row of tx.select().from(pluginSecretTable).all()) {
    const secretValue = transform('plugins', [row.pluginId])([row.key], 'plugin.secret', row.secretValue)
    if (secretValue === row.secretValue) continue
    const match = and(eq(pluginSecretTable.pluginId, row.pluginId), eq(pluginSecretTable.key, row.key))
    if (secretValue === undefined) tx.delete(pluginSecretTable).where(match).run()
    else tx.update(pluginSecretTable).set({ secretValue }).where(match).run()
  }
}

export function migrateVaultCredentialsTx(tx: DbOrTx, write: WriteCredential): void {
  const meta = readVaultMeta(tx)
  if (!meta) throw new Error('Vault metadata is missing')
  if (meta.migrationV1CompletedAt !== null) return
  transformBusinessCredentials(tx, (partition, id) => (path, schema, value) => {
    const secretKey = encodeSecretKey([...id, ...path])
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

export function clearVaultBusinessRefsTx(tx: DbOrTx): void {
  transformBusinessCredentials(tx, () => (_path, _schema, value) => (isVaultRef(value) ? undefined : value), true)
}
