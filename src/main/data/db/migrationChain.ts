import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator'

import { loggerService } from '@logger'

import { readAppliedChain, type AppliedMigration } from './restore/appliedChain'
import type { DbType } from './types'

const logger = loggerService.withContext('MigrationChain')

export interface MigrationReconciliation {
  /** The forked ledger, kept so the caller can put it back if the migration run fails. */
  applied: AppliedMigration[]
  bundled: AppliedMigration[]
}

/**
 * The database's migration history cannot be reconciled with this build without
 * guessing. Thrown before anything is written, so the live database is untouched.
 */
export class MigrationChainMismatchError extends Error {
  constructor(
    readonly divergence: number,
    readonly incompatibility: string
  ) {
    super(
      `The database migration history does not match this build (${incompatibility}, first difference at migration ${divergence + 1}). ` +
        'The database was not modified. Install the build that created it to export your data, or restore a backup taken before the upgrade.'
    )
    this.name = 'MigrationChainMismatchError'
  }
}

/**
 * Pre-migrate ledger gate.
 *
 * drizzle's migrator compares only the timestamp of the last applied migration,
 * never the fork: a database written by a build that later squashed its
 * migrations (A B C → A M) makes the release try M again and fail on duplicate
 * DDL, or silently skip a changed migration whose timestamp is not newer.
 *
 * A normal prefix relation is left alone (drizzle migrates forward; an
 * ahead-of-code database is skipped by drizzle and already boots). Only a true
 * fork gets reconciled, and only after replaying the bundled chain into an
 * in-memory database proves every object this build expects already exists in
 * the live schema. The rewrite then happens in one transaction and touches only
 * `__drizzle_migrations`.
 */
export function reconcileMigrationChain(db: DbType, migrationsFolder: string): MigrationReconciliation | null {
  // The shared DbType alias drops the handle that drizzle() attaches at runtime.
  const sqlite = (db as DbType & { $client: Database.Database }).$client
  if (!hasMigrationLedger(sqlite)) return null

  const applied = readAppliedChain(sqlite)
  if (applied.length === 0) return null

  const migrations = readMigrationFiles({ migrationsFolder })
  const bundled = migrations.map(({ folderMillis, hash }) => ({ folderMillis, hash }))

  if (chainIsPrefix(applied, bundled) || chainIsPrefix(bundled, applied)) return null

  const divergence = firstDifference(applied, bundled)
  const incompatibility = findIncompatibility(expectedSchema(migrations), readSchema(sqlite))
  if (incompatibility) throw new MigrationChainMismatchError(divergence, incompatibility)

  writeLedger(db, bundled)
  logger.warn('Migration history forked from this build, but the schema already matches — ledger rewritten', {
    divergenceAt: divergence,
    appliedMigrations: applied.length,
    bundledMigrations: bundled.length,
    appliedTip: applied.at(-1)?.folderMillis,
    bundledTip: bundled.at(-1)?.folderMillis
  })
  return { applied, bundled }
}

/** Best-effort undo for a reconcile whose follow-up migrate failed. */
export function restoreMigrationLedger(db: DbType, chain: readonly AppliedMigration[]): void {
  writeLedger(db, chain)
}

function hasMigrationLedger(sqlite: Database.Database): boolean {
  const table = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get()
  return table !== undefined
}

function chainIsPrefix(chain: readonly AppliedMigration[], bundled: readonly AppliedMigration[]): boolean {
  if (chain.length > bundled.length) return false
  return chain.every(
    (item, index) => item.folderMillis === bundled[index].folderMillis && item.hash === bundled[index].hash
  )
}

function firstDifference(applied: readonly AppliedMigration[], bundled: readonly AppliedMigration[]): number {
  const shared = Math.min(applied.length, bundled.length)
  for (let index = 0; index < shared; index++) {
    if (applied[index].folderMillis !== bundled[index].folderMillis || applied[index].hash !== bundled[index].hash) {
      return index
    }
  }
  return shared
}

function writeLedger(db: DbType, chain: readonly AppliedMigration[]): void {
  db.transaction(
    (tx) => {
      tx.run(sql`DELETE FROM __drizzle_migrations`)
      for (const item of chain) {
        tx.run(sql`INSERT INTO __drizzle_migrations (hash, created_at) VALUES (${item.hash}, ${item.folderMillis})`)
      }
    },
    { behavior: 'immediate' }
  )
}

interface ColumnShape {
  type: string
  notNull: boolean
  defaultValue: string | null
  pk: number
  hidden: number
}

interface TableShape {
  columns: Map<string, ColumnShape>
  foreignKeys: string[]
  checks: string[]
  withoutRowid: boolean
  strict: boolean
  virtualDefinition: string | null
}

interface IndexShape {
  table: string
  unique: boolean
  partial: boolean
  keyColumns: string[]
  definition: string | null
}

interface SchemaSnapshot {
  tables: Map<string, TableShape>
  indexes: IndexShape[]
  views: Map<string, string>
  triggers: Map<string, string>
}

interface SqliteObjectRow {
  name: string
  type: string
  sql: string | null
}

interface TableListRow {
  schema: string
  name: string
  wr: number
  strict: number
}

interface ColumnRow {
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
  hidden: number
}

interface ForeignKeyRow {
  table: string
  from: string
  to: string | null
  on_update: string
  on_delete: string
  match: string
}

interface IndexListRow {
  name: string
  unique: number
  partial: number
}

interface IndexInfoRow {
  seqno: number
  name: string | null
}

/** Replay the bundled chain into an in-memory database to learn this build's expected schema. */
function expectedSchema(migrations: readonly MigrationMeta[]): SchemaSnapshot {
  const memory = new Database(':memory:')
  try {
    for (const migration of migrations) {
      for (const statement of migration.sql) {
        if (statement.trim() !== '') memory.exec(statement)
      }
    }
    return readSchema(memory)
  } finally {
    memory.close()
  }
}

function readSchema(sqlite: Database.Database): SchemaSnapshot {
  const objects = sqlite
    .prepare(
      "SELECT name, type, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'"
    )
    .all() as SqliteObjectRow[]
  const objectSql = new Map(objects.map((object) => [object.name, object.sql]))
  const tableList = new Map(
    (sqlite.pragma('table_list') as TableListRow[]).filter((row) => row.schema === 'main').map((row) => [row.name, row])
  )

  const tables = new Map<string, TableShape>()
  const indexes: IndexShape[] = []
  const views = new Map<string, string>()
  const triggers = new Map<string, string>()

  for (const object of objects) {
    if (object.type === 'view') {
      views.set(object.name, normalizeSql(object.sql ?? ''))
      continue
    }
    if (object.type === 'trigger') {
      triggers.set(object.name, normalizeSql(object.sql ?? ''))
      continue
    }
    if (object.type !== 'table') continue

    const flags = tableList.get(object.name)
    tables.set(object.name, {
      columns: readColumns(sqlite, object.name),
      foreignKeys: readForeignKeys(sqlite, object.name),
      checks: readChecks(object.sql),
      withoutRowid: Boolean(flags?.wr),
      strict: Boolean(flags?.strict),
      virtualDefinition:
        object.sql && /^\s*create\s+virtual\s+table/i.test(object.sql) ? normalizeSql(object.sql) : null
    })
    indexes.push(...readIndexes(sqlite, object.name, objectSql))
  }

  return { tables, indexes, views, triggers }
}

function readColumns(sqlite: Database.Database, table: string): Map<string, ColumnShape> {
  const rows = sqlite.pragma(`table_xinfo(${quoteIdentifier(table)})`) as ColumnRow[]
  const columns = new Map<string, ColumnShape>()
  for (const row of rows) {
    columns.set(row.name, {
      type: normalizeSql(row.type),
      notNull: row.notnull === 1,
      defaultValue: row.dflt_value === null ? null : normalizeSql(String(row.dflt_value)),
      pk: row.pk,
      hidden: row.hidden
    })
  }
  return columns
}

function readForeignKeys(sqlite: Database.Database, table: string): string[] {
  const rows = sqlite.pragma(`foreign_key_list(${quoteIdentifier(table)})`) as ForeignKeyRow[]
  return rows
    .map((row) =>
      `${row.table}|${row.from}|${row.to ?? ''}|${row.on_update}|${row.on_delete}|${row.match}`.toLowerCase()
    )
    .sort()
}

function readIndexes(
  sqlite: Database.Database,
  table: string,
  objectSql: ReadonlyMap<string, string | null>
): IndexShape[] {
  const rows = sqlite.pragma(`index_list(${quoteIdentifier(table)})`) as IndexListRow[]
  return rows.map((row) => {
    const info = (sqlite.pragma(`index_info(${quoteIdentifier(row.name)})`) as IndexInfoRow[]).sort(
      (left, right) => left.seqno - right.seqno
    )
    const keyColumns = info.map((column) => column.name ?? '@expression')
    const definitionSql = objectSql.get(row.name) ?? null
    const needsDefinition = row.partial === 1 || keyColumns.includes('@expression')
    return {
      table,
      unique: row.unique === 1,
      partial: row.partial === 1,
      keyColumns,
      definition: needsDefinition && definitionSql ? normalizeSql(definitionSql) : null
    }
  })
}

function readChecks(tableSql: string | null): string[] {
  if (!tableSql) return []
  const checks: string[] = []
  const pattern = /\bcheck\s*\(/gi
  let match = pattern.exec(tableSql)
  while (match) {
    const open = match.index + match[0].length - 1
    const close = matchingParen(tableSql, open)
    if (close < 0) {
      checks.push(normalizeSql(tableSql.slice(match.index)))
      break
    }
    checks.push(normalizeSql(tableSql.slice(open, close + 1)))
    pattern.lastIndex = close + 1
    match = pattern.exec(tableSql)
  }
  return checks.sort()
}

function matchingParen(text: string, open: number): number {
  let depth = 0
  let quote: "'" | '"' | '`' | null = null
  for (let index = open; index < text.length; index++) {
    const char = text[index]
    if (quote) {
      if (char === quote) {
        if (text[index + 1] === quote) index++
        else quote = null
      }
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      continue
    }
    if (char === '(') depth++
    else if (char === ')') {
      depth--
      if (depth === 0) return index
    }
  }
  return -1
}

/**
 * Case/quote/whitespace-insensitive SQL text. Single-quoted literals are data
 * and keep their case; identifiers, keywords, and punctuation are normalized.
 */
function normalizeSql(input: string): string {
  const text = input.trim().replace(/;\s*$/, '')
  let normalized = ''
  let quote: "'" | '"' | '`' | null = null
  let pendingSpace = false

  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote === "'") {
      normalized += char
      if (char === "'") {
        if (text[index + 1] === "'") normalized += text[++index]
        else quote = null
      }
      continue
    }
    if (quote) {
      if (char === quote) {
        if (text[index + 1] === quote) {
          normalized += char.toLowerCase()
          index++
        } else {
          quote = null
        }
      } else {
        normalized += char.toLowerCase()
      }
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      pendingSpace = true
      continue
    }
    if (pendingSpace && normalized !== '' && !'(),'.includes(char) && !'(),'.includes(normalized.at(-1) ?? '')) {
      normalized += ' '
    }
    pendingSpace = false
    normalized += char.toLowerCase()
  }
  return normalized
}

function findIncompatibility(expected: SchemaSnapshot, actual: SchemaSnapshot): string | null {
  for (const [name, expectedTable] of expected.tables) {
    const actualTable = actual.tables.get(name)
    if (!actualTable) return `table "${name}" is missing`
    const mismatch = compareTable(name, expectedTable, actualTable)
    if (mismatch) return mismatch
  }

  const actualIndexes = new Map<string, number>()
  for (const index of actual.indexes) {
    const key = indexKey(index)
    actualIndexes.set(key, (actualIndexes.get(key) ?? 0) + 1)
  }
  for (const index of expected.indexes) {
    const key = indexKey(index)
    const remaining = actualIndexes.get(key) ?? 0
    if (remaining === 0) {
      return `index on "${index.table}" (${index.keyColumns.join(', ')}) is missing`
    }
    actualIndexes.set(key, remaining - 1)
  }

  for (const [name, expectedSql] of expected.views) {
    const actualSql = actual.views.get(name)
    if (actualSql === undefined) return `view "${name}" is missing`
    if (actualSql !== expectedSql) return `view "${name}" is defined differently`
  }
  for (const [name, expectedSql] of expected.triggers) {
    const actualSql = actual.triggers.get(name)
    if (actualSql === undefined) return `trigger "${name}" is missing`
    if (actualSql !== expectedSql) return `trigger "${name}" is defined differently`
  }
  return null
}

function compareTable(name: string, expected: TableShape, actual: TableShape): string | null {
  if (expected.withoutRowid !== actual.withoutRowid) return `table "${name}" uses a different rowid layout`
  if (expected.strict !== actual.strict) return `table "${name}" uses a different strict mode`
  if (expected.virtualDefinition !== null && expected.virtualDefinition !== actual.virtualDefinition) {
    return `virtual table "${name}" is defined differently`
  }
  for (const [columnName, expectedColumn] of expected.columns) {
    const actualColumn = actual.columns.get(columnName)
    if (!actualColumn) return `column "${name}"."${columnName}" is missing`
    if (!sameColumn(expectedColumn, actualColumn)) {
      return `column "${name}"."${columnName}" differs from this build's definition`
    }
  }
  for (const [columnName, actualColumn] of actual.columns) {
    if (expected.columns.has(columnName) || actualColumn.hidden !== 0) continue
    if (actualColumn.notNull && actualColumn.defaultValue === null) {
      return `column "${name}"."${columnName}" is required but this build never writes it`
    }
  }
  if (!sameMultiset(expected.foreignKeys, actual.foreignKeys)) return `table "${name}" has different foreign keys`
  if (!sameMultiset(expected.checks, actual.checks)) return `table "${name}" has different CHECK constraints`
  return null
}

function sameColumn(expected: ColumnShape, actual: ColumnShape): boolean {
  return (
    expected.type === actual.type &&
    expected.notNull === actual.notNull &&
    expected.defaultValue === actual.defaultValue &&
    expected.pk === actual.pk &&
    expected.hidden === actual.hidden
  )
}

function indexKey(index: IndexShape): string {
  return JSON.stringify([index.table, index.unique, index.partial, index.keyColumns, index.definition])
}

function sameMultiset(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort()
  const sortedRight = [...right].sort()
  return sortedLeft.every((value, index) => value === sortedRight[index])
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}
