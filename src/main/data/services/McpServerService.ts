/**
 * MCP Server Service - handles MCP server CRUD operations
 *
 * Provides business logic for:
 * - MCP server CRUD operations
 * - Listing with optional filters (isActive, type)
 */

import { createHash, randomUUID } from 'node:crypto'

import { and, asc, eq, getTableColumns, inArray, isNotNull, or, type SQL, sql } from 'drizzle-orm'
import { isEqual, omit } from 'es-toolkit/compat'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { pluginTable } from '@data/db/schemas/plugin'
import { type PluginComponentRow, pluginComponentTable } from '@data/db/schemas/pluginComponent'
import type { DbOrTx, DbType } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { maskSecret } from '@data/vault/vaultMask'
import { type TransformVaultCredentials, mapMcpCredentials } from '@data/vault/vaultMigration'
import { loggerService } from '@logger'
import { Emitter } from '@main/core/lifecycle'
import { defaultAppHeaders, mergeHeaders } from '@main/utils/http'
import { oauthStorageKey } from '@main/utils/mcpOAuthStorageKey'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import type {
  ComponentChange,
  CreateMcpServerDto,
  InstallMcpServerPresetDto,
  ListMcpServersQuery,
  UpdateMcpServerDto
} from '@shared/data/api/schemas/mcpServers'
import { FEATURED_MCP_PRESETS, PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import { isPluginMarketplaceServer } from '@shared/data/presets/pluginMarketplace'
import type { McpOAuthConfig, McpServer } from '@shared/data/types/mcpServer'
import type { PluginMarketplaceItem } from '@shared/types/pluginMarketplace'
import { isHostedMcpServer } from '@shared/utils/mcp'
import { maskMcpUrl, mcpField } from '@shared/utils/vault'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'
import { encodeVaultSecretKey, isVaultRef } from '@shared/utils/vault'

import { mcpToolService } from './McpToolService'
import { nullsToUndefined, timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:McpServerService')

// Fail closed when any execution or policy JSON column holds unparseable text (including
// values with embedded NUL bytes that SQLite json_valid() truncates at the C-string terminator
// while JS JSON.parse() rejects) so a row cannot activate with silently dropped config.
const hasValidJsonConfig = sql`(
  (${mcpServerTable.args} is null or (typeof(${mcpServerTable.args}) = 'text' and instr(cast(${mcpServerTable.args} as blob), x'00') = 0 and json_valid(${mcpServerTable.args})))
  and (${mcpServerTable.env} is null or (typeof(${mcpServerTable.env}) = 'text' and instr(cast(${mcpServerTable.env} as blob), x'00') = 0 and json_valid(${mcpServerTable.env})))
  and (${mcpServerTable.headers} is null or (typeof(${mcpServerTable.headers}) = 'text' and instr(cast(${mcpServerTable.headers} as blob), x'00') = 0 and json_valid(${mcpServerTable.headers})))
  and (${mcpServerTable.oauth} is null or (typeof(${mcpServerTable.oauth}) = 'text' and instr(cast(${mcpServerTable.oauth} as blob), x'00') = 0 and json_valid(${mcpServerTable.oauth})))
  and (${mcpServerTable.skillPermissions} is null or (typeof(${mcpServerTable.skillPermissions}) = 'text' and instr(cast(${mcpServerTable.skillPermissions} as blob), x'00') = 0 and json_valid(${mcpServerTable.skillPermissions})))
  and (${mcpServerTable.confirmTools} is null or (typeof(${mcpServerTable.confirmTools}) = 'text' and instr(cast(${mcpServerTable.confirmTools} as blob), x'00') = 0 and json_valid(${mcpServerTable.confirmTools})))
)`

// Project the user's choice through the package gate. Orphaned managed rows must stay inactive.
const ownerId = pluginComponentTable.pluginId
const effectiveActive = sql`(coalesce(${pluginComponentTable.enabled},${mcpServerTable.isActive}) and (
  (${ownerId} is null and ${mcpServerTable.installSource} is not 'plugin')
  or ${pluginTable.enabled} is 1
) and ${hasValidJsonConfig})`.mapWith(mcpServerTable.isActive)

function normalizeOAuthConfig(oauth: McpOAuthConfig | null | undefined): McpOAuthConfig | null {
  if (!oauth) return null
  const normalized = Object.fromEntries(
    Object.entries(oauth).filter(([, value]) => value !== undefined)
  ) as McpOAuthConfig
  return Object.keys(normalized).length > 0 ? normalized : null
}

/**
 * Convert database row to McpServer entity
 */
function rowToMcpServer(
  row: typeof mcpServerTable.$inferSelect,
  component: PluginComponentRow | null = null,
  sourcePluginEnabled: boolean | null = null
): McpServer {
  const clean = nullsToUndefined(omit(row, ['isSession']))
  return {
    ...clean,
    sourcePluginId: component?.pluginId,
    sourcePluginEnabled: component || clean.installSource === 'plugin' ? sourcePluginEnabled === true : undefined,
    type: clean.type as McpServer['type'],
    installSource: clean.installSource as McpServer['installSource'],
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

function serversFromRowsTx(
  tx: DbOrTx,
  rows: {
    server: typeof mcpServerTable.$inferSelect
    component: PluginComponentRow | null
    sourcePluginEnabled: boolean | null
  }[],
  runtime = false
) {
  return mcpToolService.hydrateTx(
    tx,
    rows.map(({ server, component, sourcePluginEnabled }) =>
      rowToMcpServer(
        {
          ...server,
          ...mapMcpCredentials(server, (path, schema, value) =>
            runtime
              ? application.get('VaultService').getSecretTx(tx, mcpField(server.id, path, schema), value)
              : schema === 'mcp.oauth-client-secret'
                ? MASKED_VAULT_SECRET
                : value && schema === 'mcp.arg'
                  ? MASKED_VAULT_SECRET + '[' + path[1] + ']'
                  : schema === 'mcp.url' && !isVaultRef(value)
                    ? maskMcpUrl(value)
                    : maskSecret(
                        value,
                        application.get('VaultService').getMaskedHintTx(tx, mcpField(server.id, path, schema))
                      )
          )
        },
        component,
        sourcePluginEnabled
      )
    )
  )
}

function resolveBaseUrl(tx: DbOrTx, row: typeof mcpServerTable.$inferSelect) {
  return row.baseUrl && isVaultRef(row.baseUrl)
    ? application.get('VaultService').getSecretTx(tx, mcpField(row.id, ['base-url'], 'mcp.url'), row.baseUrl)
    : row.baseUrl
}

function storeMcpFields<T extends Parameters<typeof mapMcpCredentials>[0]>(
  tx: DbOrTx,
  id: string,
  fields: T,
  previous?: typeof mcpServerTable.$inferSelect
): T {
  if (fields.oauth !== undefined) fields = { ...fields, oauth: normalizeOAuthConfig(fields.oauth) }
  const secret = fields.oauth?.clientSecret
  if (fields.oauth !== undefined && previous?.oauth?.clientSecret && !secret) {
    application.get('VaultService').assertWritable()
  }
  if (
    secret === '' ||
    (secret && (isVaultRef(secret) || (secret.includes(MASKED_VAULT_SECRET) && secret !== MASKED_VAULT_SECRET)))
  ) {
    throw DataApiErrorFactory.validation({ oauth: ['Invalid OAuth client secret'] })
  }
  if (previous?.oauth?.clientSecret && (fields.oauth === undefined || secret === MASKED_VAULT_SECRET)) {
    // A masked URL must also pass the exact stored hint check in setSecretTx.
    const urlChanged =
      fields.baseUrl !== undefined &&
      !fields.baseUrl?.includes(MASKED_VAULT_SECRET) &&
      fields.baseUrl !== resolveBaseUrl(tx, previous)
    const oauth = fields.oauth ?? previous.oauth
    if (
      urlChanged ||
      oauth.clientId !== previous.oauth.clientId ||
      oauth.authServerMetadataUrl !== previous.oauth.authServerMetadataUrl
    ) {
      throw DataApiErrorFactory.validation({ oauth: ['Clear or re-enter the OAuth client secret for the new target'] })
    }
  }
  const stored = new Map<string, string>()
  if (previous) {
    // Limit removal to fields supplied by this patch.
    const affected = Object.fromEntries(
      Object.entries(previous).filter(([name]) => Object.hasOwn(fields, name) && fields[name as keyof T] !== undefined)
    )
    mapMcpCredentials(affected, (path, _schema, value) => {
      stored.set(encodeVaultSecretKey(path), value)
      return value
    })
  }
  function validateArgs(
    args: string[] | null | undefined,
    previousArgs: string[] | null | undefined,
    namespace: string
  ) {
    args?.forEach((arg, index) => {
      const hasPrior = stored.has(encodeVaultSecretKey([namespace, String(index)]))
      if (!arg.includes(MASKED_VAULT_SECRET) && !(arg === '' && hasPrior)) return
      const preceding = stored.has(encodeVaultSecretKey([namespace, String(index - 1)]))
        ? MASKED_VAULT_SECRET + '[' + (index - 1) + ']'
        : previousArgs?.[index - 1]
      if (
        (arg !== '' && arg !== MASKED_VAULT_SECRET + '[' + index + ']') ||
        !hasPrior ||
        args?.[index - 1] !== preceding
      )
        throw DataApiErrorFactory.validation(
          { args: ['Re-enter the moved MCP credential'] },
          'Re-enter the moved MCP credential'
        )
    })
  }
  validateArgs(fields.args, previous?.args, 'args')
  validateArgs(fields.configSample?.args, previous?.configSample?.args, 'sample-args')
  const encrypted = mapMcpCredentials(
    fields,
    (path, schema, value) => {
      const key = encodeVaultSecretKey(path)
      const old = stored.get(key)
      stored.delete(key)
      if (schema === 'mcp.arg' && value.startsWith(MASKED_VAULT_SECRET)) return old
      return application.get('VaultService').setSecretTx(tx, mcpField(id, path, schema), value, old)
    },
    (path) => stored.has(encodeVaultSecretKey(path))
  )
  for (const [key, value] of stored) {
    if (isVaultRef(value))
      application
        .get('VaultService')
        .deleteSecretTx(tx, { partition: 'mcp', secretKey: encodeVaultSecretKey([id]) + '/' + key })
  }
  return { ...fields, ...encrypted }
}

export interface PluginProjectedMcpServerInput {
  readonly name: string
  readonly type: 'stdio' | 'sse' | 'streamableHttp' | 'inMemory'
  readonly isActive: boolean
  readonly description?: string
  readonly logoUrl?: string
  readonly provider?: string
  readonly providerUrl?: string
  readonly tags?: readonly string[]
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly baseUrl?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly reference?: string | null
}

function sanitizeClientServerDto<T extends Record<string, unknown>>(
  dto: T
): Omit<T, 'sourcePluginId' | 'sourcePluginEnabled' | 'marketplaceId' | 'confirmTools'> {
  const copy = { ...dto }
  delete copy.sourcePluginEnabled
  delete copy.sourcePluginId
  delete copy.marketplaceId
  delete copy.confirmTools
  return copy
}

/** Null when the plugin market requires nothing, so servers it never touched look the same. */
const storedConfirmTools = (tools: readonly string[]) => (tools.length ? [...tools] : null)

const pathValue = (env: Record<string, string> | undefined) =>
  Object.entries(env ?? {})
    .filter(([key]) => key.toLowerCase() === 'path')
    .at(-1)?.[1]

function isSameConnectionConfig(server: CreateMcpServerDto, config: CreateMcpServerDto): boolean {
  const type = config.type ?? (config.baseUrl ? 'sse' : 'stdio')
  if (server.name !== config.name || server.installSource === 'builtin' || server.type === 'inMemory') return false
  if ((server.type ?? (server.baseUrl ? 'sse' : 'stdio')) !== type || (server.baseUrl ?? '') !== (config.baseUrl ?? ''))
    return false
  if (type !== 'stdio') {
    return (
      isEqual(mergeHeaders(defaultAppHeaders(), server.headers), mergeHeaders(defaultAppHeaders(), config.headers)) &&
      isEqual(normalizeOAuthConfig(server.oauth) ?? {}, normalizeOAuthConfig(config.oauth) ?? {})
    )
  }
  return (
    (server.command ?? '').trim() === (config.command ?? '').trim() &&
    isEqual(server.args ?? [], config.args ?? []) &&
    isEqual(server.env ?? {}, config.env ?? {}) &&
    (process.platform !== 'win32' || pathValue(server.env) === pathValue(config.env)) &&
    (server.registryUrl ?? '') === (config.registryUrl ?? '') &&
    (server.dxtPath ?? '') === (config.dxtPath ?? '')
  )
}

function canonicalEntries(record: Record<string, string>) {
  return Object.keys(record)
    .sort()
    .map((key) => [key, record[key]])
}

function importedConfigKey(server: CreateMcpServerDto) {
  const type = server.type ?? (server.baseUrl ? 'sse' : 'stdio')
  const sample = server.configSample
  const settings = server.toolSettings ?? {}
  return JSON.stringify({
    name: server.name,
    type,
    baseUrl: server.baseUrl ?? '',
    headers: canonicalEntries(
      type === 'stdio' ? (server.headers ?? {}) : mergeHeaders(defaultAppHeaders(), server.headers)
    ),
    oauth: normalizeOAuthConfig(server.oauth) ?? null,
    command: (server.command ?? '').trim(),
    args: server.args ?? [],
    env: canonicalEntries(server.env ?? {}),
    path: process.platform === 'win32' && type === 'stdio' ? pathValue(server.env) : undefined,
    cwd: server.cwd ?? '',
    registryUrl: server.registryUrl ?? '',
    dxtPath: server.dxtPath ?? '',
    timeout: server.timeout,
    longRunning: Boolean(server.longRunning),
    toolSettings: Object.keys(settings)
      .sort()
      .flatMap((name) => {
        const { enabled, autoApprove } = settings[name]
        return enabled === undefined && autoApprove === undefined ? [] : [[name, enabled, autoApprove]]
      }),
    description: server.description ?? '',
    provider: server.provider ?? '',
    providerUrl: server.providerUrl ?? '',
    logoUrl: server.logoUrl ?? '',
    tags: server.tags ?? [],
    dxtVersion: server.dxtVersion ?? '',
    reference: server.reference ?? '',
    searchKey: server.searchKey ?? '',
    configSample: sample && {
      command: sample.command,
      args: sample.args,
      env: sample.env && canonicalEntries(sample.env)
    },
    shouldConfig: Boolean(server.shouldConfig)
  })
}

function isComparableImportedServer(server: CreateMcpServerDto) {
  return server.installSource !== 'builtin' && server.type !== 'inMemory'
}

type ImportReplay = {
  payloadHash: string
  servers: McpServer[]
  expiresAt: number
  timer: NodeJS.Timeout
}
const MAX_IMPORT_REPLAYS = 64
const IMPORT_REPLAY_TTL_MS = 60_000

function removeImportReplay(entries: Map<string, ImportReplay>, key: string) {
  const replay = entries.get(key)
  if (!replay) return
  clearTimeout(replay.timer)
  entries.delete(key)
}

export interface PluginMcpChanges {
  readonly createdIds: readonly string[]
  readonly updatedIds: readonly string[]
  readonly removed: readonly { server: McpServer; affectedAgentIds: readonly string[] }[]
}

export interface McpServerChange {
  readonly serverId: string
  readonly kind: 'updated' | 'projected' | 'deleted'
  readonly reconnect?: boolean
  readonly previousOAuthStorageKey?: string
}

export class McpServerService {
  transformVaultCredentialsTx(tx: DbOrTx, transform: TransformVaultCredentials) {
    for (const row of tx.select().from(mcpServerTable).all()) {
      const previous = {
        env: row.env,
        headers: row.headers,
        configSample: row.configSample,
        baseUrl: row.baseUrl,
        oauth: row.oauth,
        args: row.args
      }
      const updated = mapMcpCredentials(previous, transform('mcp', [row.id]))
      if (JSON.stringify(updated) !== JSON.stringify(previous)) {
        tx.update(mcpServerTable).set(updated).where(eq(mcpServerTable.id, row.id)).run()
      }
    }
  }

  private readonly importReplayByDb = new WeakMap<DbType, Map<string, ImportReplay>>()
  private readonly _onChanged = new Emitter<McpServerChange>()
  readonly onChanged = this._onChanged.event

  private get db() {
    return application.get('DbService').getDb()
  }

  private selectWithComponent(dbOrTx: DbOrTx, condition?: SQL) {
    return dbOrTx
      .select({
        server: {
          ...getTableColumns(mcpServerTable),
          isActive: effectiveActive
        },
        component: pluginComponentTable,
        sourcePluginEnabled: pluginTable.enabled
      })
      .from(mcpServerTable)
      .leftJoin(
        pluginComponentTable,
        and(eq(pluginComponentTable.kind, 'mcp'), eq(pluginComponentTable.targetId, mcpServerTable.id))
      )
      .leftJoin(pluginTable, eq(pluginTable.id, ownerId))
      .where(and(eq(mcpServerTable.isSession, false), condition))
  }

  /**
   * Get an MCP server by ID
   */
  getById(id: string): McpServer {
    return this.readById(this.db, id)
  }

  getByIdWithSecrets(id: string): McpServer {
    return this.getByIdWithSecretsTx(this.db, id)
  }

  getByIdWithSecretsTx(tx: DbOrTx, id: string): McpServer {
    const vault = application.getExisting('VaultService')
    if (vault && !vault.canAccessSecrets) vault.assertWritable()
    return this.readById(tx, id, true)
  }

  private readById(db: DbOrTx, id: string, runtime = false): McpServer {
    const [row] = this.selectWithComponent(db, eq(mcpServerTable.id, id)).limit(1).all()

    if (!row) {
      throw DataApiErrorFactory.notFound('McpServer', id)
    }

    return serversFromRowsTx(db, [row], runtime)[0]
  }

  /**
   * List MCP servers with optional filters
   */
  list(query: ListMcpServersQuery): { items: McpServer[]; total: number; page: number } {
    const conditions: SQL[] = []
    if (query.id !== undefined) {
      conditions.push(eq(mcpServerTable.id, query.id))
    }
    if (query.isActive !== undefined) {
      conditions.push(eq(effectiveActive, Number(query.isActive)))
    }
    if (query.type !== undefined) {
      conditions.push(eq(mcpServerTable.type, query.type))
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined

    const rows = this.selectWithComponent(this.db, whereClause).orderBy(asc(mcpServerTable.sortOrder)).all()
    return {
      items: serversFromRowsTx(this.db, rows),
      total: rows.length,
      page: 1
    }
  }

  listBySourcePluginId(sourcePluginId: string): McpServer[] {
    return this.listBySourcePluginIdTx(this.db, sourcePluginId)
  }

  listBySourcePluginIdTx(tx: DbOrTx, sourcePluginId: string): McpServer[] {
    const targetIds = pluginComponentService
      .listByPluginAndKindTx(tx, sourcePluginId, 'mcp')
      .map((c) => c.targetId)
      .filter((id): id is string => id !== null)
    if (targetIds.length === 0) return []
    const rows = this.selectWithComponent(tx, inArray(mcpServerTable.id, targetIds))
      .orderBy(asc(mcpServerTable.sortOrder), asc(mcpServerTable.createdAt))
      .all()
    return serversFromRowsTx(tx, rows)
  }

  listPluginServerRefs(): Array<{ id: string; reference: string | null; sourcePluginId: string }> {
    return this.db
      .select({
        id: mcpServerTable.id,
        reference: mcpServerTable.reference,
        sourcePluginId: pluginComponentTable.pluginId
      })
      .from(mcpServerTable)
      .innerJoin(
        pluginComponentTable,
        and(eq(pluginComponentTable.kind, 'mcp'), eq(pluginComponentTable.targetId, mcpServerTable.id))
      )
      .where(eq(mcpServerTable.isSession, false))
      .orderBy(asc(mcpServerTable.sortOrder), asc(mcpServerTable.createdAt))
      .all()
  }

  findByConfig(config: CreateMcpServerDto): McpServer | undefined {
    const match = this.findByNameTx(this.db, config.name).find((server) => isSameConnectionConfig(server, config))
    return match ? this.readById(this.db, match.id) : undefined
  }

  private findByNameTx(tx: DbOrTx, name: string): McpServer[] {
    return serversFromRowsTx(
      tx,
      this.selectWithComponent(tx, eq(mcpServerTable.name, name))
        .orderBy(asc(mcpServerTable.createdAt), asc(mcpServerTable.id))
        .all(),
      true
    )
  }

  importMany(dtos: CreateMcpServerDto[], { idempotencyKey }: { idempotencyKey?: string } = {}): McpServer[] {
    const db = this.db
    const payloadHash = idempotencyKey && createHash('sha256').update(JSON.stringify(dtos)).digest('hex')
    const replays = this.importReplayByDb.get(db)
    if (idempotencyKey && replays) {
      const replay = replays.get(idempotencyKey)
      if (replay) {
        if (replay.expiresAt <= Date.now()) removeImportReplay(replays, idempotencyKey)
        else if (replay.payloadHash === payloadHash) return replay.servers
      }
    }

    const servers = application.get('DbService').withWriteTx((tx) => {
      for (const dto of dtos) this.validateName(dto.name)

      const existingByName = new Map<string, Set<string>>()
      const existingConflicts = new Set<string>()
      const seenInBatch = new Set<string>()
      const uniqueDtos: CreateMcpServerDto[] = []
      for (const dto of dtos) {
        if (!isComparableImportedServer(dto)) {
          uniqueDtos.push(dto)
          continue
        }

        const key = importedConfigKey(dto)
        if (seenInBatch.has(key)) continue
        seenInBatch.add(key)

        let existing = existingByName.get(dto.name)
        if (!existing) {
          existing = new Set(this.findByNameTx(tx, dto.name).filter(isComparableImportedServer).map(importedConfigKey))
          existingByName.set(dto.name, existing)
        }
        if (existing.has(key)) existingConflicts.add(dto.name)
        else uniqueDtos.push(dto)
      }

      if (existingConflicts.size) {
        const identifiers = [...existingConflicts]
        throw DataApiErrorFactory.create(ErrorCode.CONFLICT, `MCP server already exists: ${identifiers.join(', ')}`, {
          resource: 'McpServer',
          description: 'Duplicate MCP server configuration',
          identifiers
        })
      }

      return uniqueDtos.map((dto) => {
        return this.insertTx(tx, dto)
      })
    })

    // A timed-out IPC may still commit. Publish the result only after the transaction succeeds.
    if (idempotencyKey && payloadHash) {
      const entries = replays ?? new Map<string, ImportReplay>()
      removeImportReplay(entries, idempotencyKey)
      const timer = setTimeout(() => {
        if (entries.get(idempotencyKey)?.timer === timer) entries.delete(idempotencyKey)
      }, IMPORT_REPLAY_TTL_MS)
      timer.unref?.()
      entries.set(idempotencyKey, { payloadHash, servers, expiresAt: Date.now() + IMPORT_REPLAY_TTL_MS, timer })
      if (entries.size > MAX_IMPORT_REPLAYS) removeImportReplay(entries, entries.keys().next().value!)
      this.importReplayByDb.set(db, entries)
    }
    return servers
  }

  /**
   * Create a new MCP server
   */
  create(dto: CreateMcpServerDto): McpServer {
    this.validateName(dto.name)

    return application.get('DbService').withWriteTx((tx) => this.insertTx(tx, dto))
  }

  private insertTx(
    tx: DbOrTx,
    dto: CreateMcpServerDto,
    market: Pick<typeof mcpServerTable.$inferInsert, 'marketplaceId' | 'confirmTools'> = {}
  ) {
    const { toolSettings, ...values } = sanitizeClientServerDto(dto)
    const id = randomUUID()
    const row = tx
      .insert(mcpServerTable)
      .values({
        ...storeMcpFields(tx, id, values),
        ...market,
        id,
        isSession: false,
        sortOrder: values.sortOrder ?? 0,
        isActive: values.isActive ?? false
      })
      .returning({ id: mcpServerTable.id })
      .get()
    if (toolSettings) mcpToolService.replaceTx(tx, row.id, toolSettings)
    return this.readById(tx, row.id)
  }

  installPreset({ name, activate }: InstallMcpServerPresetDto): McpServer {
    const preset = PRESET_MCP_SERVERS.find((item) => item.name === name)
    if (!preset) throw DataApiErrorFactory.notFound('McpServerPreset', name)
    if (activate && !FEATURED_MCP_PRESETS.includes(preset)) {
      throw DataApiErrorFactory.invalidOperation('Install MCP server preset', 'The preset requires manual setup')
    }

    return application.get('DbService').withWriteTx((tx) => {
      const existing = tx
        .select()
        .from(mcpServerTable)
        .where(and(eq(mcpServerTable.name, preset.name), eq(mcpServerTable.installSource, 'builtin')))
        .orderBy(asc(mcpServerTable.createdAt), asc(mcpServerTable.id))
        .get()
      if (existing) {
        if (activate && !existing.isActive)
          tx.update(mcpServerTable).set({ isActive: true }).where(eq(mcpServerTable.id, existing.id)).run()
        return this.readById(tx, existing.id)
      }

      return this.insertTx(tx, { ...preset, toolSettings: undefined, isActive: activate || preset.isActive })
    })
  }

  /** Adds a remote plugin market entry. An entry that is already installed keeps its server and settings. */
  installMarketplaceServer(item: PluginMarketplaceItem, dto: CreateMcpServerDto): McpServer {
    this.validateName(dto.name)
    return application.get('DbService').withWriteTx((tx) => {
      const existing = tx
        .select({ id: mcpServerTable.id })
        .from(mcpServerTable)
        .where(and(eq(mcpServerTable.marketplaceId, item.id), eq(mcpServerTable.isSession, false)))
        .orderBy(asc(mcpServerTable.createdAt), asc(mcpServerTable.id))
        .get()
      if (existing) return this.readById(tx, existing.id)
      return this.insertTx(tx, dto, {
        marketplaceId: item.id,
        confirmTools: storedConfirmTools(item.confirmTools)
      })
    })
  }

  /**
   * Turns on the preset behind a plugin market entry and turns off its other editions.
   * Returns the edition now in use and the servers that were turned off.
   */
  installMarketplacePreset(
    item: PluginMarketplaceItem,
    name: string,
    { env, args }: Pick<CreateMcpServerDto, 'env' | 'args'>
  ): { server: McpServer; stoppedIds: string[] } {
    const preset = PRESET_MCP_SERVERS.find((candidate) => candidate.name === name)
    if (!preset) throw DataApiErrorFactory.notFound('McpServerPreset', name)
    const result = application.get('DbService').withWriteTx((tx) => {
      const rows = tx
        .select()
        .from(mcpServerTable)
        .where(and(eq(mcpServerTable.installSource, 'builtin'), eq(mcpServerTable.isSession, false)))
        .orderBy(asc(mcpServerTable.createdAt), asc(mcpServerTable.id))
        .all()
        .filter((row) => isPluginMarketplaceServer(item, row))
      const existing = rows.find((row) => row.name === name)
      const market = { confirmTools: storedConfirmTools(item.confirmTools) }
      let id = existing?.id
      if (existing) {
        // Settings left blank keep what the installed server already uses.
        const fields = { ...(env && Object.keys(env).length > 0 && { env }), ...(args && { args }) }
        tx.update(mcpServerTable)
          .set({ ...storeMcpFields(tx, existing.id, fields, existing), ...market, isActive: true })
          .where(eq(mcpServerTable.id, existing.id))
          .run()
      } else {
        id = this.insertTx(
          tx,
          { ...preset, env: env ?? preset.env, args: args ?? preset.args, toolSettings: undefined, isActive: true },
          market
        ).id
      }
      const stoppedIds = rows.filter((row) => row.id !== id && row.isActive).map((row) => row.id)
      if (stoppedIds.length)
        tx.update(mcpServerTable).set({ isActive: false }).where(inArray(mcpServerTable.id, stoppedIds)).run()
      return { server: this.readById(tx, id!), stoppedIds, updatedIds: existing ? [existing.id] : [] }
    })
    this.notifyAvailabilityChanged([...result.updatedIds, ...result.stoppedIds], 'updated', undefined, true)
    return { server: result.server, stoppedIds: result.stoppedIds }
  }

  /**
   * Applies the confirmation lists of a fresh catalog to the servers installed from it. A server
   * whose entry is gone keeps its list, and choices the user made per tool are never touched.
   */
  syncMarketplaceConfirmTools(items: readonly PluginMarketplaceItem[]): void {
    const changedIds = application.get('DbService').withWriteTx((tx) =>
      this.listMarketplaceRowsTx(tx).flatMap((row) => {
        const item = items.find((candidate) => isPluginMarketplaceServer(candidate, row))
        if (!item || isEqual(row.confirmTools ?? [], item.confirmTools)) return []
        tx.update(mcpServerTable)
          // Like the user's own tool choices, a new list does not count as an edit of the server.
          .set({ confirmTools: storedConfirmTools(item.confirmTools), updatedAt: row.updatedAt })
          .where(eq(mcpServerTable.id, row.id))
          .run()
        return [row.id]
      })
    )
    this.notifyAvailabilityChanged(changedIds, 'updated')
  }

  hasMarketplaceServers(): boolean {
    return this.listMarketplaceRowsTx(this.db).length > 0
  }

  private listMarketplaceRowsTx(tx: DbOrTx) {
    return tx
      .select({
        id: mcpServerTable.id,
        name: mcpServerTable.name,
        installSource: mcpServerTable.installSource,
        marketplaceId: mcpServerTable.marketplaceId,
        confirmTools: mcpServerTable.confirmTools,
        updatedAt: mcpServerTable.updatedAt
      })
      .from(mcpServerTable)
      .where(
        and(
          eq(mcpServerTable.isSession, false),
          or(isNotNull(mcpServerTable.marketplaceId), eq(mcpServerTable.installSource, 'builtin'))
        )
      )
      .all()
  }

  createMany(dtos: CreateMcpServerDto[]): McpServer[] {
    return application.get('DbService').withWriteTx((tx) => {
      // Names are display labels, as in create() and update(): duplicates are accepted.
      for (const dto of dtos) this.validateName(dto.name)

      return dtos.map((dto) => this.insertTx(tx, dto))
    })
  }

  updateToolAccess(id: string, change: Extract<ComponentChange, { kind: 'tool' }>) {
    const result = application.get('DbService').withWriteTx((tx) => {
      const server = this.readById(tx, id)
      if (server.name !== change.server) throw DataApiErrorFactory.invalidOperation('MCP access', 'Server name changed')
      mcpToolService.patchExternalTx(tx, server, change)
      return this.readById(tx, id)
    })
    this.notifyAvailabilityChanged([id], 'updated')
    return result
  }

  /**
   * Update an existing MCP server
   */
  update(id: string, dto: UpdateMcpServerDto): McpServer {
    const { previousOAuthStorageKey, result } = application.get('DbService').withWriteTx((tx) => {
      const existing = this.readById(tx, id)
      this.validateName(dto.name ?? existing.name)
      const { toolSettings, isActive, ...fields } = sanitizeClientServerDto(dto)
      if (
        existing.type === 'inMemory' &&
        existing.sourcePluginId &&
        ((fields.type && fields.type !== 'inMemory') ||
          (fields.installSource && fields.installSource !== 'plugin') ||
          fields.baseUrl ||
          fields.command)
      )
        throw DataApiErrorFactory.validation({ type: ['Hosted MCP transport belongs to the plugin'] })
      const previous = tx.select().from(mcpServerTable).where(eq(mcpServerTable.id, id)).get()
      const oldUrl =
        previous && (fields.baseUrl !== undefined || fields.oauth !== undefined)
          ? resolveBaseUrl(tx, previous)
          : undefined
      const previousOAuthStorageKey = oldUrl ? oauthStorageKey(oldUrl, previous?.oauth ?? undefined) : undefined
      const managed = isActive !== undefined && pluginComponentService.setEnabledByTargetTx(tx, 'mcp', id, isActive)
      tx.update(mcpServerTable)
        .set({
          ...storeMcpFields(tx, id, fields, previous),
          isActive: managed ? undefined : isActive,
          updatedAt: Date.now()
        })
        .where(eq(mcpServerTable.id, id))
        .run()
      if (toolSettings) mcpToolService.replaceTx(tx, id, toolSettings)
      return { previousOAuthStorageKey, result: this.readById(tx, id) }
    })

    const reconnect = ['env', 'headers', 'baseUrl', 'args', 'oauth'].some((key) => Object.hasOwn(dto, key))
    this.notifyAvailabilityChanged(
      [id],
      'updated',
      previousOAuthStorageKey ? new Map([[id, previousOAuthStorageKey]]) : undefined,
      reconnect
    )
    logger.info('Updated MCP server', { id, changes: Object.keys(dto) })

    return result
  }

  /** Internal-only transaction helpers for plugin-projected MCP rows (`sourcePluginId` stays off client DTOs). */
  createPluginProjectedTx(tx: DbOrTx, input: PluginProjectedMcpServerInput): McpServer {
    this.validateName(input.name)
    const id = randomUUID()
    const [row] = tx
      .insert(mcpServerTable)
      .values({
        id,
        ...storeMcpFields(tx, id, {
          args: input.args ? [...input.args] : null,
          env: input.env ? { ...input.env } : null,
          baseUrl: input.baseUrl ?? null,
          headers: input.headers ? { ...input.headers } : null
        }),
        name: input.name,
        type: input.type,
        isActive: input.isActive,
        description: input.description ?? null,
        logoUrl: input.logoUrl ?? null,
        provider: input.provider ?? null,
        providerUrl: input.providerUrl ?? null,
        tags: input.tags ? [...input.tags] : null,
        command: input.command ?? null,
        cwd: input.cwd ?? null,
        reference: input.reference ?? null,
        installSource: 'plugin',
        sortOrder: 0
      })
      .returning()
      .all()
    return this.readById(tx, row.id)
  }

  /** Replace all package-managed fields explicitly (setting omitted ones to NULL) while keeping user settings. */
  updatePluginProjectedTx(tx: DbOrTx, id: string, input: PluginProjectedMcpServerInput): McpServer {
    this.validateName(input.name)
    const previous = tx.select().from(mcpServerTable).where(eq(mcpServerTable.id, id)).get()
    const [row] = tx
      .update(mcpServerTable)
      .set({
        ...storeMcpFields(
          tx,
          id,
          {
            args: input.args ? [...input.args] : null,
            env: input.env ? { ...input.env } : null,
            baseUrl: input.baseUrl ?? null,
            headers: input.headers ? { ...input.headers } : null
          },
          previous
        ),
        name: input.name,
        type: input.type,
        description: input.description ?? null,
        logoUrl: input.logoUrl ?? null,
        provider: input.provider ?? null,
        providerUrl: input.providerUrl ?? null,
        tags: input.tags ? [...input.tags] : null,
        command: input.command ?? null,
        cwd: input.cwd ?? null,
        reference: input.reference ?? null,
        installSource: 'plugin',
        updatedAt: Date.now()
      })
      .where(eq(mcpServerTable.id, id))
      .returning()
      .all()
    if (!row) {
      throw DataApiErrorFactory.notFound('McpServer', id)
    }
    return this.readById(tx, id)
  }

  deleteTx(tx: DbOrTx, id: string): string[] {
    const affectedAgentIds = agentService.removeMcpFromAllAgentsTx(tx, id)
    pluginComponentService.deleteByTargetTx(tx, 'mcp', id)
    tx.delete(mcpServerTable).where(eq(mcpServerTable.id, id)).run()
    application.get('VaultService').deleteSecretScopeTx(tx, 'mcp', [id])
    return affectedAgentIds
  }

  notifyAvailabilityChanged(
    ids: readonly string[],
    kind: 'updated' | 'projected',
    previousOAuthStorageKeys?: ReadonlyMap<string, string>,
    reconnect = false
  ): void {
    if (!ids.length) return
    notifyDataApiDataChange([
      { endpoint: '/mcp-servers', kind: 'membership', entityIds: ids },
      { endpoint: '/mcp-servers', kind: 'projection', entityIds: ids },
      { endpoint: '/mcp-servers/:id', entityIds: ids }
    ])
    for (const serverId of ids) {
      this._onChanged.fire({
        serverId,
        kind,
        ...(reconnect ? { reconnect } : {}),
        previousOAuthStorageKey: previousOAuthStorageKeys?.get(serverId)
      })
    }
  }

  notifyDeleted(id: string, affectedAgentIds: readonly string[]): void {
    const entries = this.importReplayByDb.get(this.db)
    if (entries) {
      for (const [key, replay] of entries) {
        if (replay.servers.some((server) => server.id === id)) removeImportReplay(entries, key)
      }
    }

    // Delete already committed; agent refresh is best-effort and must not reject after row removal.
    try {
      agentService.emitAgentUpdatedForIds([...affectedAgentIds], 'mcps')
    } catch (error) {
      logger.error('MCP server deleted but agent refresh failed; affected agents may retain stale tool policy', {
        mcpServerId: id,
        affectedAgentIds: [...affectedAgentIds],
        error
      })
    }

    this._onChanged.fire({ serverId: id, kind: 'deleted' })
    logger.info('Deleted MCP server', { id })
  }

  /**
   * Find an MCP server by ID or name. Returns undefined if not found, or if the
   * name is shared by several servers (names are display labels, not unique).
   */
  findByIdOrName(idOrName: string): McpServer | undefined {
    const [row] = this.selectWithComponent(this.db, eq(mcpServerTable.id, idOrName)).limit(1).all()

    if (row) return serversFromRowsTx(this.db, [row])[0]

    const byName = this.selectWithComponent(this.db, eq(mcpServerTable.name, idOrName)).limit(2).all()

    const match = byName.length === 1 ? serversFromRowsTx(this.db, byName)[0] : undefined
    return match && !isHostedMcpServer(match) ? match : undefined
  }

  /**
   * Delete an MCP server and cascade-remove its associations from all agents.
   * Junction table rows are explicitly removed first so we can identify affected
   * agents for event emission; FK ON DELETE CASCADE is a safety net.
   */
  delete(id: string): void {
    this.getById(id)

    let affectedAgentIds: string[] = []
    application.get('DbService').withWriteTx((tx) => {
      affectedAgentIds = this.deleteTx(tx, id)
    })

    this.notifyDeleted(id, affectedAgentIds)
  }

  /**
   * Reorder MCP servers by updating sortOrder based on ordered IDs
   */
  reorder(orderedIds: string[]): void {
    this.db.transaction((tx) => {
      for (let i = 0; i < orderedIds.length; i++) {
        tx.update(mcpServerTable).set({ sortOrder: i }).where(eq(mcpServerTable.id, orderedIds[i])).run()
      }
    })

    logger.info('Reordered MCP servers', { count: orderedIds.length })
  }

  private validateName(name: string): void {
    if (!name?.trim()) {
      throw DataApiErrorFactory.validation({ name: ['Name is required'] })
    }
  }
}

export const mcpServerService = new McpServerService()
