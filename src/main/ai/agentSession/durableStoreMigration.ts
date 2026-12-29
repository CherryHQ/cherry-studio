import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import type { Context } from '@earendil-works/chord/context'
import type { Op } from '@earendil-works/chord/delta'
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import type { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'

import { loggerService } from '@logger'

/**
 * Schema version contract for Pi Durable native SQLite stores managed by Cherry Studio.
 *
 * When upgrading `@earendil-works/pi-durable`, if upstream bumps `CURRENT_SQLITE_SCHEMA_VERSION`:
 * 1. Update `EXPECTED_DURABLE_SQLITE_SCHEMA_VERSION` here.
 * 2. Audit `patches/@earendil-works__pi-durable@*.patch` (`compact.js` version gate + `EXPECTED_COLUMNS`).
 * 3. Audit `verifyLegacyBackendOwnership` if legacy `documents` / `document_revisions` columns or encodings change.
 * 4. Extend `durableStoreMigration.test.ts` with a frozen fixture for the retired schema version.
 */
export const MIN_MIGRATABLE_DURABLE_SCHEMA_VERSION = 1
export const EXPECTED_DURABLE_SQLITE_SCHEMA_VERSION = 3

export const REQUIRED_DURABLE_TABLES = [
  'durable_schema',
  'durable_metadata',
  'record_ids',
  'conversations',
  'entries',
  'tasks',
  'submissions',
  'documents',
  'document_revisions'
] as const

export type DurableStoreMigrationPolicy = 'allow' | 'forbid'

export type DurableStoreSchemaInspection =
  | { readonly status: 'current'; readonly version: number }
  | { readonly status: 'migratable'; readonly version: number }
  | { readonly status: 'unsupported-future'; readonly version: number }
  | { readonly status: 'invalid'; readonly version: unknown }

export class DurableStoreMigrationRequiredError extends Error {
  readonly code = 'durable-store-migration-required'

  constructor(
    readonly fromVersion: number,
    readonly targetVersion: number
  ) {
    super(
      `Durable SQLite schema v${fromVersion} requires explicit migration to v${targetVersion} (blocked by migration policy)`
    )
    this.name = 'DurableStoreMigrationRequiredError'
  }
}

export class DurableStoreIdentityMismatchError extends Error {
  constructor() {
    super('Native backend identity does not match')
    this.name = 'DurableStoreIdentityMismatchError'
  }
}

export interface DurableStoreMigrationDeps {
  readonly SqliteStorage: typeof SqliteStorage
  readonly currentSchemaVersion: number
  readonly NodeSqliteDatabase: new (db: DatabaseSync) => SqliteDatabase
  readonly openNodeSqliteDatabase: (path: string, options: { mode: 'read-only' }) => Promise<SqliteDatabase>
  readonly applyDelta: <T>(value: T | undefined, ops: readonly Op[]) => T
  readonly backendKind: string
  readonly nativeContext: Context
  readonly busyTimeoutMs: number
}

const logger = loggerService.withContext('durableStoreMigration')
const inFlightMigrations = new Map<string, Promise<void>>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Validates required SQLite tables and classifies `durable_schema.version` against `currentSchemaVersion`.
 * Throws if any required table is missing so callers surface the same defect signal as strict open.
 */
export async function inspectDurableStoreSchema(
  db: SqliteDatabase,
  currentSchemaVersion: number
): Promise<DurableStoreSchemaInspection> {
  const tables = new Set(
    (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => row.name)
  )
  for (const table of REQUIRED_DURABLE_TABLES) {
    if (!tables.has(table)) throw new Error(`no such table: ${table}`)
  }
  const version = (await db.get<{ version: unknown }>('SELECT version FROM durable_schema WHERE singleton = 1'))
    ?.version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < MIN_MIGRATABLE_DURABLE_SCHEMA_VERSION) {
    return { status: 'invalid', version }
  }
  if (version === currentSchemaVersion) return { status: 'current', version }
  if (version > currentSchemaVersion) return { status: 'unsupported-future', version }
  return { status: 'migratable', version }
}

/**
 * Pure read-only verification of the `cherry.runtime-backend` v1 session document before any schema migration writes.
 * Handles both v1/v2 JSON-quoted indexed strings (`"cherry.runtime-backend"` / `""`) and v3 plain strings.
 */
export async function verifyLegacyBackendOwnership(
  db: SqliteDatabase,
  backendKind: string,
  expectedBackendId: string,
  applyDelta: <T>(value: T | undefined, ops: readonly Op[]) => T
): Promise<boolean> {
  try {
    const markerRow = await db.get<{ id: number }>(
      `SELECT id FROM documents
       WHERE (kind = ? OR kind = ?) AND scope_kind = 'session' AND owner_id = 0
         AND family = 0 AND (key_value = '' OR key_value = '""') AND retired_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      backendKind,
      JSON.stringify(backendKind)
    )
    if (!markerRow) return false
    const base = await db.get<{ seq: number; version: number; content: string }>(
      `SELECT seq, version, content FROM document_revisions
       WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1`,
      markerRow.id
    )
    if (base?.version !== 1) return false
    let value: unknown = JSON.parse(base.content)
    const tail = await db.all<{ kind: string; version: number; content: string }>(
      `SELECT kind, version, content FROM document_revisions
       WHERE document_id = ? AND seq > ? ORDER BY seq`,
      markerRow.id,
      base.seq
    )
    for (const revision of tail) {
      if (revision.kind !== 'delta' || revision.version !== base.version) return false
      value = applyDelta(value, JSON.parse(revision.content) as readonly Op[])
    }
    return isRecord(value) && value.backendId === expectedBackendId
  } catch {
    return false
  }
}

async function runSerializedMigration(
  path: string,
  expectedBackendId: string,
  deps: DurableStoreMigrationDeps
): Promise<void> {
  const roDb = await deps.openNodeSqliteDatabase(path, { mode: 'read-only' })
  let inspection: DurableStoreSchemaInspection
  let owned = false
  try {
    inspection = await inspectDurableStoreSchema(roDb, deps.currentSchemaVersion)
    if (inspection.status === 'current') return
    if (inspection.status !== 'migratable') {
      throw new Error('Durable SQLite schema requires explicit migration')
    }
    owned = await verifyLegacyBackendOwnership(roDb, deps.backendKind, expectedBackendId, deps.applyDelta)
  } finally {
    await roDb.close().catch(() => undefined)
  }
  if (!owned) throw new DurableStoreIdentityMismatchError()

  const rwUri = pathToFileURL(path)
  rwUri.searchParams.set('mode', 'rw')
  const rwDb = new deps.NodeSqliteDatabase(new DatabaseSync(rwUri, { timeout: deps.busyTimeoutMs }))
  let migrated: SqliteStorage | undefined
  try {
    migrated = await deps.SqliteStorage.open(rwDb)
  } catch (error) {
    await rwDb.close().catch(() => undefined)
    throw error
  } finally {
    if (migrated) await migrated.close(deps.nativeContext)
  }
  logger.info('Migrated Pi Durable SQLite store schema', {
    storeId: expectedBackendId,
    fromVersion: inspection.version,
    toVersion: deps.currentSchemaVersion
  })
}

/**
 * Ensures an owned legacy Pi Durable SQLite store at `path` is migrated to `currentSchemaVersion`.
 *
 * Guarantees:
 * - Never writes when `policy === 'forbid'` (throws `DurableStoreMigrationRequiredError`).
 * - Never writes to swapped, unmarked, or foreign stores (throws `DurableStoreIdentityMismatchError`).
 * - Serializes concurrent migration requests for the same store path in-process.
 * - Fails closed on future schema versions (`version > currentSchemaVersion`).
 */
export async function migrateDurableStoreIfNeeded(args: {
  readonly path: string
  readonly expectedBackendId: string
  readonly inspection: DurableStoreSchemaInspection
  readonly policy: DurableStoreMigrationPolicy
  readonly deps: DurableStoreMigrationDeps
}): Promise<void> {
  const { path, expectedBackendId, inspection, policy, deps } = args
  if (inspection.status !== 'migratable') return
  if (policy === 'forbid') {
    throw new DurableStoreMigrationRequiredError(inspection.version, deps.currentSchemaVersion)
  }
  const previous = inFlightMigrations.get(path) ?? Promise.resolve()
  const next = previous.then(() => runSerializedMigration(path, expectedBackendId, deps))
  const settled = next
    .catch(() => undefined)
    .finally(() => {
      if (inFlightMigrations.get(path) === settled) inFlightMigrations.delete(path)
    })
  inFlightMigrations.set(path, settled)
  await next
}
