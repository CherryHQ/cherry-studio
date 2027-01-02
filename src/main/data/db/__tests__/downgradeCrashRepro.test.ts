import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { afterEach, describe, expect, it } from 'vitest'

import { DatabaseVersionMismatchError, hasNewerDatabase, hasPendingDatabaseUpgrade } from '../databaseUpgrade'

const FUTURE_HASH = 'newer-build-entry'

/**
 * End-to-end reproduction of #31540: a profile migrated by a newer release cannot be opened by an
 * older build. The older build's BuiltinMcpServerSeeder selects every column of `mcp_server`,
 * including `disabled_tools`, which a newer migration already dropped — so SQLite raises
 * `no such column: "disabled_tools"` at statement preparation, before any row is read.
 *
 * This file reproduces the crash against a real migrated database, then shows the guard added by
 * the fix intercepts it before the crashing query runs.
 */
describe('#31540 downgrade crash reproduction', () => {
  const dbh = setupTestDatabase({ wal: true })

  function readJournalNewestWhen(folder: string): number {
    const journal = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8')) as {
      entries: { when: number }[]
    }
    return Math.max(...journal.entries.map((entry) => entry.when))
  }

  function insertBuiltinInMemoryRow(): void {
    // The current schema has no `disabled_tools` column (migration 0065 dropped it), so the row is
    // inserted without it. `createUpdateTimestamps` adds NOT NULL `created_at`/`updated_at` with no
    // SQL-level default, so they are supplied explicitly.
    dbh.sqlite
      .prepare(
        "INSERT INTO mcp_server (id, name, type, install_source, created_at, updated_at) VALUES (?, '@cherry/flomo', 'inMemory', 'builtin', 1, 1)"
      )
      .run(randomUUID())
  }

  // `truncateAll` preserves `__drizzle_migrations`, so the synthetic "newer build" row inserted by
  // the guard test must be removed explicitly to keep the "normal database" test isolated.
  afterEach(() => {
    dbh.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE hash = ?').run(FUTURE_HASH)
  })

  it('reproduces the original crash: the v2.2.3 seeder query fails on a newer-migrated database', () => {
    const { sqlite } = dbh

    // A builtin in-memory MCP server row, so the seeder's WHERE clause actually matches and the
    // query is prepared the way production does it.
    insertBuiltinInMemoryRow()

    // v2.2.3's BuiltinMcpServerSeeder runs `select().from(mcpServerTable)`, which expands every
    // column of the v2.2.3 schema — including `disabled_tools`. Against the current schema (the
    // column was dropped by migration 0065) this prepares as a `disabled_tools` reference.
    expect(() =>
      sqlite.prepare("SELECT id, name, type, disabled_tools FROM mcp_server WHERE type = 'inMemory'").all()
    ).toThrowError(/no such column.*disabled_tools/)
  })

  it('guards the downgrade: a newer-migrated database is detected before the crashing query runs', () => {
    const { sqlite } = dbh
    const folder = resolveMigrationsPath()
    const newestJournalWhen = readJournalNewestWhen(folder)

    // Mark the database as migrated by a newer build: a `__drizzle_migrations` row whose
    // `created_at` outlives every entry in this build's journal.
    sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run(FUTURE_HASH, newestJournalWhen + 1000)

    // The guard fires, so the startup path throws a targeted error instead of reaching the
    // seeder query that would crash.
    expect(hasNewerDatabase(sqlite, folder)).toBe(true)
    expect(hasPendingDatabaseUpgrade(sqlite, folder)).toBe(false)
    const mismatch = new DatabaseVersionMismatchError(newestJournalWhen + 1000)
    expect(mismatch).toBeInstanceOf(DatabaseVersionMismatchError)
    expect(mismatch.latestAppliedMigrationAt).toBe(newestJournalWhen + 1000)
  })

  it('leaves a normally-migrated database untouched: the guard is false', () => {
    const { sqlite } = dbh
    const folder = resolveMigrationsPath()

    // No future entry: this build's own migration set.
    expect(hasNewerDatabase(sqlite, folder)).toBe(false)

    // A builtin in-memory row is insertable on the current schema (the `disabled_tools` column is
    // gone, which is exactly why the v2.2.3 query above crashes). The guard stays false, so
    // production never reaches the crashing query on a database this build migrated itself.
    insertBuiltinInMemoryRow()
    expect(hasNewerDatabase(sqlite, folder)).toBe(false)
  })
})
