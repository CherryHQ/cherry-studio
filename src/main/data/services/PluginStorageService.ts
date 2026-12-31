import { and, asc, count, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { chunk } from 'es-toolkit'

import { application } from '@application'
import { MAX_PLUGIN_STORAGE_KEY_LENGTH, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { PluginEntityWriteIntent, PluginStorageBatchOp, PluginStoredRecord } from '@cherrystudio/plugin-sdk/server'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { pluginEntityStateTable, pluginKvTable, pluginSecretTable } from '@data/db/schemas/pluginStorage'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import type { DbOrTx } from '@data/db/types'
import { type TransformVaultCredentials } from '@data/vault/vaultMigration'
import { loggerService } from '@logger'
import { type EntityType, EntityTypeSchema } from '@shared/data/types/entityType'
import { encodeVaultSecretKey } from '@shared/utils/vault'

const logger = loggerService.withContext('DataApi:PluginStorageService')

export { MAX_PLUGIN_STORAGE_KEY_LENGTH }
export const MAX_PLUGIN_STORAGE_VALUE_BYTES = 256 * 1024
export const MAX_PLUGIN_STORAGE_BATCH_OPS = 100
const MAX_PLUGIN_STORAGE_JSON_DEPTH = 64
const SQLITE_INARRAY_CHUNK = 500
const KV_REVISION_SEQ_KEY = 'plugin-storage:kv-revision-seq'
const ENTITY_REVISION_SEQ_KEY = 'plugin-storage:entity-revision-seq'

const WRITE_INTENT_ENTITY_TYPE: Record<PluginEntityWriteIntent['target'], EntityType> = {
  'created-session': 'session',
  'created-workspace': 'workspace',
  'created-environment': 'workspace_environment'
}

const ENTITY_EXISTENCE_TABLES = {
  assistant: assistantTable,
  topic: topicTable,
  model: userModelTable,
  agent: agentTable,
  knowledge: knowledgeBaseTable,
  session: agentSessionTable,
  workspace: agentWorkspaceTable,
  workspace_environment: agentWorkspaceEnvironmentTable
} as const satisfies Record<EntityType, { readonly id: AnySQLiteColumn }>

export interface VerifiedPluginEntityWriteIntent {
  readonly pluginId: string
  readonly intent: PluginEntityWriteIntent
}

export interface CreatedEntityTargets {
  readonly 'created-session'?: string
  readonly 'created-workspace'?: string
  readonly 'created-environment'?: string
}

function assertBoundedIdentifier(label: string, value: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Plugin storage ${label} must be a non-empty string`, {
      outcome: 'not-dispatched'
    })
  }
  if (value.length > MAX_PLUGIN_STORAGE_KEY_LENGTH) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Plugin storage ${label} exceeds max length of ${MAX_PLUGIN_STORAGE_KEY_LENGTH} characters`,
      { outcome: 'not-dispatched' }
    )
  }
}

function assertEntityId(entityId: string): void {
  if (typeof entityId !== 'string' || entityId.length === 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage entityId must be a non-empty string', {
      outcome: 'not-dispatched'
    })
  }
}

function assertValidEntityType(entityType: string): asserts entityType is EntityType {
  if (!EntityTypeSchema.safeParse(entityType).success) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid plugin storage entityType "${entityType}"`, {
      outcome: 'not-dispatched'
    })
  }
}

function cloneStrictJsonValue(value: unknown, seen = new Set<object>(), depth = 0): unknown {
  if (depth > MAX_PLUGIN_STORAGE_JSON_DEPTH) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Plugin storage value exceeds max nesting depth of ${MAX_PLUGIN_STORAGE_JSON_DEPTH}`,
      { outcome: 'not-dispatched' }
    )
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage numbers must be finite', {
        outcome: 'not-dispatched'
      })
    }
    return value
  }
  if (typeof value !== 'object') {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage value must be strict JSON', {
      outcome: 'not-dispatched'
    })
  }
  if (seen.has(value)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage value contains circular reference', {
      outcome: 'not-dispatched'
    })
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage value cannot define toJSON()', {
      outcome: 'not-dispatched'
    })
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const cloned: unknown[] = []
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.hasOwn(value, i)) {
          throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage array cannot contain sparse holes', {
            outcome: 'not-dispatched'
          })
        }
        const elem = value[i]
        cloned.push(cloneStrictJsonValue(elem, seen, depth + 1))
      }
      return cloned
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage object must be a plain JSON object', {
        outcome: 'not-dispatched'
      })
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        'Plugin storage object cannot contain symbol properties',
        { outcome: 'not-dispatched' }
      )
    }
    const record = value as Record<string, unknown>
    const cloned = Object.create(null) as Record<string, unknown>
    for (const key of Object.keys(record)) {
      const prop = record[key]
      cloned[key] = cloneStrictJsonValue(prop, seen, depth + 1)
    }
    return cloned
  } finally {
    seen.delete(value)
  }
}

function serializeJsonValue(value: unknown): string {
  const normalized = cloneStrictJsonValue(value)
  let json: string | undefined
  try {
    json = JSON.stringify(normalized)
  } catch (err) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage value is not JSON-serializable', {
      outcome: 'not-dispatched',
      cause: err
    })
  }
  if (json === undefined) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin storage value must be JSON-serializable', {
      outcome: 'not-dispatched'
    })
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_PLUGIN_STORAGE_VALUE_BYTES) {
    throw new PluginError(
      PluginErrorCode.QUOTA_EXCEEDED,
      `Plugin storage value exceeds max size of ${MAX_PLUGIN_STORAGE_VALUE_BYTES} bytes`,
      { outcome: 'not-dispatched' }
    )
  }
  return json
}

function assertSecretValue(value: string): void {
  if (typeof value !== 'string') {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin secret value must be a string', {
      outcome: 'not-dispatched'
    })
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_PLUGIN_STORAGE_VALUE_BYTES) {
    throw new PluginError(
      PluginErrorCode.QUOTA_EXCEEDED,
      `Plugin secret value exceeds max size of ${MAX_PLUGIN_STORAGE_VALUE_BYTES} bytes`,
      { outcome: 'not-dispatched' }
    )
  }
}

function parseStoredRecord<T>(
  row: { valueJson: string; revision: number; updatedAt: number },
  context: { pluginId: string; key: string; entityId?: string; namespace?: string }
): PluginStoredRecord<T> | undefined {
  try {
    return {
      value: JSON.parse(row.valueJson) as T,
      revision: row.revision,
      updatedAt: row.updatedAt
    }
  } catch (error) {
    logger.warn('Failed to parse stored plugin record JSON; skipping corrupted row', {
      ...context,
      error
    })
    return undefined
  }
}

/** Tight exclusive upper bound for UTF-8 BINARY prefix range scans; null when fallback is needed. */
function prefixUpperBound(prefix: string): string | null {
  const codePoints = Array.from(prefix, (ch) => ch.codePointAt(0)!)
  if (codePoints.some((cp) => cp >= 0xd800 && cp <= 0xdfff)) return null
  for (let i = codePoints.length - 1; i >= 0; i -= 1) {
    const cp = codePoints[i]
    if (cp >= 0x10ffff) continue
    const nextCp = cp === 0xd7ff ? 0xe000 : cp + 1
    return String.fromCodePoint(...codePoints.slice(0, i), nextCp)
  }
  return null
}

/**
 * Host-owned generic SQLite persistence for plugins (`plugin_kv`,
 * `plugin_entity_state`, `plugin_secret`).
 *
 * All operations are synchronous to match better-sqlite3 and `DbService.withWriteTx`.
 * Owning entity services must call `purgeForEntityTx` or `purgeForEntitiesTx` in
 * their permanent-delete transactions (mirroring `pinService` and `tagService`).
 */
function pluginSecret(id: string, key: string) {
  return { partition: 'plugins', secretKey: encodeVaultSecretKey([id, key]), schemaType: 'plugin.secret' } as const
}
export class PluginStorageService {
  transformVaultCredentialsTx(tx: DbOrTx, transform: TransformVaultCredentials) {
    for (const row of tx.select().from(pluginSecretTable).all()) {
      const secretValue = transform('plugins', [row.pluginId])([row.key], 'plugin.secret', row.secretValue)
      if (secretValue === row.secretValue) continue
      const match = and(eq(pluginSecretTable.pluginId, row.pluginId), eq(pluginSecretTable.key, row.key))
      tx.update(pluginSecretTable).set({ secretValue }).where(match).run()
    }
  }

  private get dbService() {
    return application.get('DbService')
  }

  private get db() {
    return this.dbService.getDb()
  }

  // -- KV storage --

  getKv<T = unknown>(pluginId: string, key: string): PluginStoredRecord<T> | undefined {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    const row = this.db
      .select({
        valueJson: pluginKvTable.valueJson,
        revision: pluginKvTable.revision,
        updatedAt: pluginKvTable.updatedAt
      })
      .from(pluginKvTable)
      .where(and(eq(pluginKvTable.pluginId, pluginId), eq(pluginKvTable.key, key)))
      .get()
    return row ? parseStoredRecord<T>(row, { pluginId, key }) : undefined
  }

  setKv<T>(pluginId: string, key: string, value: T): { readonly revision: number } {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    const valueJson = serializeJsonValue(value)
    return this.dbService.withWriteTx((tx) => this.setKvSerializedTx(tx, pluginId, key, valueJson))
  }

  setKvTx<T>(tx: DbOrTx, pluginId: string, key: string, value: T): { readonly revision: number } {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    const valueJson = serializeJsonValue(value)
    return this.setKvSerializedTx(tx, pluginId, key, valueJson)
  }

  private allocateNextRevisionTx(tx: DbOrTx, seqKey: string): number {
    const now = Date.now()
    const row = tx
      .insert(appStateTable)
      .values({
        key: seqKey,
        value: 1,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: appStateTable.key,
        set: {
          value: sql`CAST(CAST(${appStateTable.value} AS INTEGER) + 1 AS TEXT)`,
          updatedAt: now
        }
      })
      .returning({ value: appStateTable.value })
      .get()
    return Number(row.value)
  }

  private assertEntityExistsTx(tx: DbOrTx, entityType: EntityType, entityId: string): void {
    const table = ENTITY_EXISTENCE_TABLES[entityType]
    // Query without deletedAt filter so soft-deleted Trash entities stay writable until permanent purge.
    const existing = tx.select({ id: table.id }).from(table).where(eq(table.id, entityId)).get()
    if (!existing) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `Target entity "${entityType}:${entityId}" does not exist`, {
        outcome: 'not-dispatched'
      })
    }
  }

  private setKvSerializedTx(
    tx: DbOrTx,
    pluginId: string,
    key: string,
    valueJson: string
  ): { readonly revision: number } {
    const now = Date.now()
    const revision = this.allocateNextRevisionTx(tx, KV_REVISION_SEQ_KEY)
    const row = tx
      .insert(pluginKvTable)
      .values({
        pluginId,
        key,
        valueJson,
        revision,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: [pluginKvTable.pluginId, pluginKvTable.key],
        set: {
          valueJson,
          revision,
          updatedAt: now
        }
      })
      .returning({ revision: pluginKvTable.revision })
      .get()
    return { revision: row.revision }
  }

  deleteKv(pluginId: string, key: string): void {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    this.dbService.withWriteTx((tx) => this.deleteKvTx(tx, pluginId, key))
  }

  deleteKvTx(tx: Pick<DbOrTx, 'delete'>, pluginId: string, key: string): void {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    tx.delete(pluginKvTable)
      .where(and(eq(pluginKvTable.pluginId, pluginId), eq(pluginKvTable.key, key)))
      .run()
  }

  listKv(pluginId: string, prefix?: string): Array<{ readonly key: string; readonly record: PluginStoredRecord }> {
    assertBoundedIdentifier('pluginId', pluginId)
    if (prefix !== undefined && prefix.length > MAX_PLUGIN_STORAGE_KEY_LENGTH) {
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        `Plugin storage prefix exceeds max length of ${MAX_PLUGIN_STORAGE_KEY_LENGTH} characters`,
        { outcome: 'not-dispatched' }
      )
    }
    const upperBound = prefix !== undefined && prefix.length > 0 ? prefixUpperBound(prefix) : null
    const condition =
      prefix !== undefined && prefix.length > 0
        ? upperBound !== null
          ? and(eq(pluginKvTable.pluginId, pluginId), gte(pluginKvTable.key, prefix), lt(pluginKvTable.key, upperBound))
          : and(
              eq(pluginKvTable.pluginId, pluginId),
              gte(pluginKvTable.key, prefix),
              sql`substr(${pluginKvTable.key}, 1, length(${prefix})) = ${prefix}`
            )
        : eq(pluginKvTable.pluginId, pluginId)

    const rows = this.db
      .select({
        key: pluginKvTable.key,
        valueJson: pluginKvTable.valueJson,
        revision: pluginKvTable.revision,
        updatedAt: pluginKvTable.updatedAt
      })
      .from(pluginKvTable)
      .where(condition)
      .orderBy(asc(pluginKvTable.key))
      .all()

    const results: Array<{ readonly key: string; readonly record: PluginStoredRecord }> = []
    for (const row of rows) {
      const record = parseStoredRecord(row, { pluginId, key: row.key })
      if (record !== undefined) {
        results.push({ key: row.key, record })
      }
    }
    return results
  }

  // -- Entity-attached state --

  getEntity<T = unknown>(
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace: string,
    key: string
  ): PluginStoredRecord<T> | undefined {
    assertBoundedIdentifier('pluginId', pluginId)
    assertValidEntityType(entityType)
    assertEntityId(entityId)
    assertBoundedIdentifier('namespace', namespace)
    assertBoundedIdentifier('key', key)

    const row = this.db
      .select({
        valueJson: pluginEntityStateTable.valueJson,
        revision: pluginEntityStateTable.revision,
        updatedAt: pluginEntityStateTable.updatedAt
      })
      .from(pluginEntityStateTable)
      .where(
        and(
          eq(pluginEntityStateTable.pluginId, pluginId),
          eq(pluginEntityStateTable.entityType, entityType),
          eq(pluginEntityStateTable.entityId, entityId),
          eq(pluginEntityStateTable.namespace, namespace),
          eq(pluginEntityStateTable.key, key)
        )
      )
      .get()
    return row ? parseStoredRecord<T>(row, { pluginId, entityId, namespace, key }) : undefined
  }

  setEntity<T>(
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace: string,
    key: string,
    value: T
  ): { readonly revision: number } {
    assertBoundedIdentifier('pluginId', pluginId)
    assertValidEntityType(entityType)
    assertEntityId(entityId)
    assertBoundedIdentifier('namespace', namespace)
    assertBoundedIdentifier('key', key)
    const valueJson = serializeJsonValue(value)
    return this.dbService.withWriteTx((tx) =>
      this.setEntitySerializedTx(tx, pluginId, entityType, entityId, namespace, key, valueJson)
    )
  }

  setEntityTx<T>(
    tx: DbOrTx,
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace: string,
    key: string,
    value: T
  ): { readonly revision: number } {
    assertBoundedIdentifier('pluginId', pluginId)
    assertValidEntityType(entityType)
    assertEntityId(entityId)
    assertBoundedIdentifier('namespace', namespace)
    assertBoundedIdentifier('key', key)
    const valueJson = serializeJsonValue(value)
    return this.setEntitySerializedTx(tx, pluginId, entityType, entityId, namespace, key, valueJson)
  }

  private setEntitySerializedTx(
    tx: DbOrTx,
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace: string,
    key: string,
    valueJson: string
  ): { readonly revision: number } {
    this.assertEntityExistsTx(tx, entityType, entityId)
    const now = Date.now()
    const revision = this.allocateNextRevisionTx(tx, ENTITY_REVISION_SEQ_KEY)
    const row = tx
      .insert(pluginEntityStateTable)
      .values({
        pluginId,
        entityType,
        entityId,
        namespace,
        key,
        valueJson,
        revision,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: [
          pluginEntityStateTable.pluginId,
          pluginEntityStateTable.entityType,
          pluginEntityStateTable.entityId,
          pluginEntityStateTable.namespace,
          pluginEntityStateTable.key
        ],
        set: {
          valueJson,
          revision,
          updatedAt: now
        }
      })
      .returning({ revision: pluginEntityStateTable.revision })
      .get()
    return { revision: row.revision }
  }

  deleteEntity(pluginId: string, entityType: EntityType, entityId: string, namespace: string, key: string): void {
    assertBoundedIdentifier('pluginId', pluginId)
    assertValidEntityType(entityType)
    assertEntityId(entityId)
    assertBoundedIdentifier('namespace', namespace)
    assertBoundedIdentifier('key', key)
    this.dbService.withWriteTx((tx) => this.deleteEntityTx(tx, pluginId, entityType, entityId, namespace, key))
  }

  deleteEntityTx(
    tx: Pick<DbOrTx, 'delete'>,
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace: string,
    key: string
  ): void {
    assertBoundedIdentifier('pluginId', pluginId)
    assertValidEntityType(entityType)
    assertEntityId(entityId)
    assertBoundedIdentifier('namespace', namespace)
    assertBoundedIdentifier('key', key)
    tx.delete(pluginEntityStateTable)
      .where(
        and(
          eq(pluginEntityStateTable.pluginId, pluginId),
          eq(pluginEntityStateTable.entityType, entityType),
          eq(pluginEntityStateTable.entityId, entityId),
          eq(pluginEntityStateTable.namespace, namespace),
          eq(pluginEntityStateTable.key, key)
        )
      )
      .run()
  }

  listByEntity(
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace?: string
  ): Array<{ readonly namespace: string; readonly key: string; readonly record: PluginStoredRecord }> {
    assertBoundedIdentifier('pluginId', pluginId)
    assertValidEntityType(entityType)
    assertEntityId(entityId)
    if (namespace !== undefined) assertBoundedIdentifier('namespace', namespace)

    const conditions = [
      eq(pluginEntityStateTable.pluginId, pluginId),
      eq(pluginEntityStateTable.entityType, entityType),
      eq(pluginEntityStateTable.entityId, entityId)
    ]
    if (namespace !== undefined) {
      conditions.push(eq(pluginEntityStateTable.namespace, namespace))
    }

    const rows = this.db
      .select({
        namespace: pluginEntityStateTable.namespace,
        key: pluginEntityStateTable.key,
        valueJson: pluginEntityStateTable.valueJson,
        revision: pluginEntityStateTable.revision,
        updatedAt: pluginEntityStateTable.updatedAt
      })
      .from(pluginEntityStateTable)
      .where(and(...conditions))
      .orderBy(asc(pluginEntityStateTable.namespace), asc(pluginEntityStateTable.key))
      .all()

    const results: Array<{ readonly namespace: string; readonly key: string; readonly record: PluginStoredRecord }> = []
    for (const row of rows) {
      const record = parseStoredRecord(row, {
        pluginId,
        entityId,
        namespace: row.namespace,
        key: row.key
      })
      if (record !== undefined) {
        results.push({
          namespace: row.namespace,
          key: row.key,
          record
        })
      }
    }
    return results
  }

  /**
   * Batch-hydrate entity state for list UIs. Chunks `inArray` queries at 500 IDs
   * and returns a map containing entries for entity IDs with matching records.
   */
  listByEntities(
    pluginId: string,
    entityType: EntityType,
    entityIds: readonly string[],
    namespace: string,
    key?: string
  ): Record<string, Array<{ readonly key: string; readonly record: PluginStoredRecord }>> {
    assertBoundedIdentifier('pluginId', pluginId)
    assertValidEntityType(entityType)
    assertBoundedIdentifier('namespace', namespace)
    if (key !== undefined) assertBoundedIdentifier('key', key)

    const uniqueIds = [...new Set(entityIds)]
    if (uniqueIds.length === 0) return {}
    for (const id of uniqueIds) assertEntityId(id)

    const result: Record<string, Array<{ readonly key: string; readonly record: PluginStoredRecord }>> = {}

    for (const idChunk of chunk(uniqueIds, SQLITE_INARRAY_CHUNK)) {
      const conditions = [
        eq(pluginEntityStateTable.pluginId, pluginId),
        eq(pluginEntityStateTable.entityType, entityType),
        eq(pluginEntityStateTable.namespace, namespace),
        inArray(pluginEntityStateTable.entityId, idChunk)
      ]
      if (key !== undefined) {
        conditions.push(eq(pluginEntityStateTable.key, key))
      }

      const rows = this.db
        .select({
          entityId: pluginEntityStateTable.entityId,
          key: pluginEntityStateTable.key,
          valueJson: pluginEntityStateTable.valueJson,
          revision: pluginEntityStateTable.revision,
          updatedAt: pluginEntityStateTable.updatedAt
        })
        .from(pluginEntityStateTable)
        .where(and(...conditions))
        .orderBy(asc(pluginEntityStateTable.entityId), asc(pluginEntityStateTable.key))
        .all()

      for (const row of rows) {
        const record = parseStoredRecord(row, {
          pluginId,
          entityId: row.entityId,
          namespace,
          key: row.key
        })
        if (record === undefined) continue
        const list = result[row.entityId] ?? []
        list.push({ key: row.key, record })
        result[row.entityId] = list
      }
    }

    return result
  }

  // -- Atomic batch with optimistic CAS --

  executeBatch(pluginId: string, ops: readonly PluginStorageBatchOp[]): void {
    assertBoundedIdentifier('pluginId', pluginId)
    const prepared = this.prepareBatchOps(ops)
    if (prepared.length === 0) return
    this.dbService.withWriteTx((tx) => this.executePreparedBatchTx(tx, pluginId, prepared))
  }

  executeBatchTx(tx: DbOrTx, pluginId: string, ops: readonly PluginStorageBatchOp[]): void {
    assertBoundedIdentifier('pluginId', pluginId)
    const prepared = this.prepareBatchOps(ops)
    if (prepared.length === 0) return
    this.executePreparedBatchTx(tx, pluginId, prepared)
  }

  private prepareBatchOps(ops: readonly PluginStorageBatchOp[]): Array<
    | { readonly op: 'assertKvRevision'; readonly key: string; readonly expectedRevision: number | null }
    | { readonly op: 'setKv'; readonly key: string; readonly valueJson: string }
    | { readonly op: 'deleteKv'; readonly key: string }
    | {
        readonly op: 'assertEntityRevision'
        readonly entityType: EntityType
        readonly entityId: string
        readonly namespace: string
        readonly key: string
        readonly expectedRevision: number | null
      }
    | {
        readonly op: 'setEntity'
        readonly entityType: EntityType
        readonly entityId: string
        readonly namespace: string
        readonly key: string
        readonly valueJson: string
      }
    | {
        readonly op: 'deleteEntity'
        readonly entityType: EntityType
        readonly entityId: string
        readonly namespace: string
        readonly key: string
      }
  > {
    if (ops.length > MAX_PLUGIN_STORAGE_BATCH_OPS) {
      throw new PluginError(
        PluginErrorCode.QUOTA_EXCEEDED,
        `Plugin storage batch exceeds max of ${MAX_PLUGIN_STORAGE_BATCH_OPS} operations`,
        { outcome: 'not-dispatched' }
      )
    }

    return ops.map((item) => {
      switch (item.op) {
        case 'assertKvRevision':
          assertBoundedIdentifier('key', item.key)
          return item
        case 'setKv':
          assertBoundedIdentifier('key', item.key)
          return { op: 'setKv', key: item.key, valueJson: serializeJsonValue(item.value) }
        case 'deleteKv':
          assertBoundedIdentifier('key', item.key)
          return item
        case 'assertEntityRevision':
          assertValidEntityType(item.entityType)
          assertEntityId(item.entityId)
          assertBoundedIdentifier('namespace', item.namespace)
          assertBoundedIdentifier('key', item.key)
          return item
        case 'setEntity':
          assertValidEntityType(item.entityType)
          assertEntityId(item.entityId)
          assertBoundedIdentifier('namespace', item.namespace)
          assertBoundedIdentifier('key', item.key)
          return {
            op: 'setEntity',
            entityType: item.entityType,
            entityId: item.entityId,
            namespace: item.namespace,
            key: item.key,
            valueJson: serializeJsonValue(item.value)
          }
        case 'deleteEntity':
          assertValidEntityType(item.entityType)
          assertEntityId(item.entityId)
          assertBoundedIdentifier('namespace', item.namespace)
          assertBoundedIdentifier('key', item.key)
          return item
      }
    })
  }

  private executePreparedBatchTx(
    tx: DbOrTx,
    pluginId: string,
    ops: ReturnType<PluginStorageService['prepareBatchOps']>
  ): void {
    for (const item of ops) {
      switch (item.op) {
        case 'assertKvRevision': {
          const current = tx
            .select({ revision: pluginKvTable.revision })
            .from(pluginKvTable)
            .where(and(eq(pluginKvTable.pluginId, pluginId), eq(pluginKvTable.key, item.key)))
            .get()
          const actual = current?.revision ?? null
          if (actual !== item.expectedRevision) {
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `KV revision conflict for key "${item.key}": expected ${String(item.expectedRevision)}, actual ${String(actual)}`,
              { outcome: 'response-received' }
            )
          }
          break
        }
        case 'setKv':
          this.setKvSerializedTx(tx, pluginId, item.key, item.valueJson)
          break
        case 'deleteKv':
          this.deleteKvTx(tx, pluginId, item.key)
          break
        case 'assertEntityRevision': {
          const current = tx
            .select({ revision: pluginEntityStateTable.revision })
            .from(pluginEntityStateTable)
            .where(
              and(
                eq(pluginEntityStateTable.pluginId, pluginId),
                eq(pluginEntityStateTable.entityType, item.entityType),
                eq(pluginEntityStateTable.entityId, item.entityId),
                eq(pluginEntityStateTable.namespace, item.namespace),
                eq(pluginEntityStateTable.key, item.key)
              )
            )
            .get()
          const actual = current?.revision ?? null
          if (actual !== item.expectedRevision) {
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `Entity state revision conflict for "${item.entityType}:${item.entityId}:${item.namespace}:${item.key}": expected ${String(item.expectedRevision)}, actual ${String(actual)}`,
              { outcome: 'response-received' }
            )
          }
          break
        }
        case 'setEntity':
          this.setEntitySerializedTx(
            tx,
            pluginId,
            item.entityType,
            item.entityId,
            item.namespace,
            item.key,
            item.valueJson
          )
          break
        case 'deleteEntity':
          this.deleteEntityTx(tx, pluginId, item.entityType, item.entityId, item.namespace, item.key)
          break
      }
    }
  }

  // -- Same-transaction write intents, entity remap, and cascade purge --

  /**
   * Commit declarative write intents returned by async pre-create hooks inside
   * the host's synchronous entity-creation `withWriteTx`.
   */
  applyEntityWriteIntentsTx(
    tx: DbOrTx,
    targets: CreatedEntityTargets,
    intents: readonly VerifiedPluginEntityWriteIntent[]
  ): void {
    for (const { pluginId, intent } of intents) {
      const entityType = WRITE_INTENT_ENTITY_TYPE[intent.target]
      const entityId = targets[intent.target]
      if (!entityType || !entityId) {
        throw new PluginError(
          PluginErrorCode.INVALID_ARGUMENT,
          `Missing entity ID for write intent target "${intent.target}"`,
          { outcome: 'not-dispatched' }
        )
      }
      this.setEntityTx(tx, pluginId, entityType, entityId, intent.namespace, intent.key, intent.value)
    }
  }

  /**
   * Re-attach all plugin entity records from `fromEntityId` to `toEntityId`
   * within a host migration or entity-merge transaction. Existing records on
   * `toEntityId` win on primary-key collision.
   */
  remapEntityTx(tx: DbOrTx, entityType: EntityType, fromEntityId: string, toEntityId: string): void {
    assertValidEntityType(entityType)
    assertEntityId(fromEntityId)
    assertEntityId(toEntityId)
    if (fromEntityId === toEntityId) return

    const sourceCount =
      tx
        .select({ count: count() })
        .from(pluginEntityStateTable)
        .where(
          and(eq(pluginEntityStateTable.entityType, entityType), eq(pluginEntityStateTable.entityId, fromEntityId))
        )
        .get()?.count ?? 0

    if (sourceCount === 0) return

    this.assertEntityExistsTx(tx, entityType, toEntityId)

    const now = Date.now()
    // Existing records on toEntityId win on primary-key collision.
    tx.delete(pluginEntityStateTable)
      .where(
        and(
          eq(pluginEntityStateTable.entityType, entityType),
          eq(pluginEntityStateTable.entityId, fromEntityId),
          sql`EXISTS (
            SELECT 1 FROM ${pluginEntityStateTable} AS target
            WHERE target.plugin_id = ${pluginEntityStateTable.pluginId}
              AND target.entity_type = ${entityType}
              AND target.entity_id = ${toEntityId}
              AND target.namespace = ${pluginEntityStateTable.namespace}
              AND target.key = ${pluginEntityStateTable.key}
          )`
        )
      )
      .run()

    tx.update(pluginEntityStateTable)
      .set({ entityId: toEntityId, updatedAt: now })
      .where(and(eq(pluginEntityStateTable.entityType, entityType), eq(pluginEntityStateTable.entityId, fromEntityId)))
      .run()

    logger.info('Remapped plugin entity state', { entityType, fromEntityId, toEntityId, count: sourceCount })
  }

  /**
   * Remove all plugin entity state rows targeting a permanently deleted entity.
   * Must be called inside the owning service's permanent-delete transaction
   * (soft-delete/trash preserves plugin state so restore stays lossless).
   */
  purgeForEntityTx(tx: Pick<DbOrTx, 'delete'>, entityType: EntityType, entityId: string): void {
    tx.delete(pluginEntityStateTable)
      .where(and(eq(pluginEntityStateTable.entityType, entityType), eq(pluginEntityStateTable.entityId, entityId)))
      .run()

    logger.info('Purged plugin entity state for entity', { entityType, entityId })
  }

  /**
   * Bulk variant of `purgeForEntityTx` chunked at 500 IDs for cascading parent deletes.
   */
  purgeForEntitiesTx(tx: Pick<DbOrTx, 'delete'>, entityType: EntityType, entityIds: readonly string[]): void {
    if (entityIds.length === 0) return
    const uniqueIds = [...new Set(entityIds)]
    for (const idChunk of chunk(uniqueIds, SQLITE_INARRAY_CHUNK)) {
      tx.delete(pluginEntityStateTable)
        .where(
          and(eq(pluginEntityStateTable.entityType, entityType), inArray(pluginEntityStateTable.entityId, idChunk))
        )
        .run()
    }

    logger.info('Purged plugin entity state for entities', { entityType, count: uniqueIds.length })
  }

  /**
   * Remove all persistent SQLite records owned by a plugin.
   * Preserves `plugin_secret` by default unless `includeSecrets: true` is passed.
   */
  purgeForPluginTx(
    tx: Pick<DbOrTx, 'delete'>,
    pluginId: string,
    options?: { readonly includeSecrets?: boolean }
  ): void {
    assertBoundedIdentifier('pluginId', pluginId)
    tx.delete(pluginKvTable).where(eq(pluginKvTable.pluginId, pluginId)).run()
    tx.delete(pluginEntityStateTable).where(eq(pluginEntityStateTable.pluginId, pluginId)).run()
    if (options?.includeSecrets === true) {
      application.get('VaultService').deleteSecretScopeTx(tx, 'plugins', [pluginId])
      tx.delete(pluginSecretTable).where(eq(pluginSecretTable.pluginId, pluginId)).run()
    }
    logger.info('Purged plugin storage', { pluginId, includeSecrets: options?.includeSecrets === true })
  }

  purgeForPlugin(pluginId: string, options?: { readonly includeSecrets?: boolean }): void {
    assertBoundedIdentifier('pluginId', pluginId)
    this.dbService.withWriteTx((tx) => this.purgeForPluginTx(tx, pluginId, options))
  }

  // -- Main-only isolated secrets --

  getSecret(pluginId: string, key: string): string | undefined {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    const row = this.db
      .select({ secretValue: pluginSecretTable.secretValue })
      .from(pluginSecretTable)
      .where(and(eq(pluginSecretTable.pluginId, pluginId), eq(pluginSecretTable.key, key)))
      .get()
    const vault = application.get('VaultService')
    if (row) return vault.getSecretTx(this.db, pluginSecret(pluginId, key), row.secretValue)
    if (!vault.canAccessSecrets) vault.assertWritable()
    return undefined
  }

  setSecret(pluginId: string, key: string, value: string): void {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    assertSecretValue(value)
    const now = Date.now()
    this.dbService.withWriteTx((tx) => {
      const secretValue = application.get('VaultService').setSecretTx(tx, pluginSecret(pluginId, key), value)!
      tx.insert(pluginSecretTable)
        .values({
          pluginId,
          key,
          secretValue,
          createdAt: now,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: [pluginSecretTable.pluginId, pluginSecretTable.key],
          set: {
            secretValue,
            updatedAt: now
          }
        })
        .run()
    })
  }

  deleteSecret(pluginId: string, key: string): void {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    this.dbService.withWriteTx((tx) => {
      application.get('VaultService').deleteSecretTx(tx, pluginSecret(pluginId, key))
      tx.delete(pluginSecretTable)
        .where(and(eq(pluginSecretTable.pluginId, pluginId), eq(pluginSecretTable.key, key)))
        .run()
    })
  }

  hasSecret(pluginId: string, key: string): boolean {
    assertBoundedIdentifier('pluginId', pluginId)
    assertBoundedIdentifier('key', key)
    const row = this.db
      .select({ key: pluginSecretTable.key })
      .from(pluginSecretTable)
      .where(and(eq(pluginSecretTable.pluginId, pluginId), eq(pluginSecretTable.key, key)))
      .get()
    return row !== undefined
  }

  listSecretKeys(pluginId: string): string[] {
    assertBoundedIdentifier('pluginId', pluginId)
    const rows = this.db
      .select({ key: pluginSecretTable.key })
      .from(pluginSecretTable)
      .where(eq(pluginSecretTable.pluginId, pluginId))
      .orderBy(asc(pluginSecretTable.key))
      .all()
    return rows.map((row) => row.key)
  }
}

export const pluginStorageService = new PluginStorageService()
