import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { isMigrationChainPrefix, readAppliedChain } from '@data/db/restore/appliedChain'

describe('readAppliedChain', () => {
  let tempDir: string
  let sqlite: Database.Database

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cs-applied-chain-'))
    sqlite = new Database(join(tempDir, 'test.db'))
  })

  afterEach(() => {
    sqlite.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('returns exactly the bundled (folderMillis, hash) sequence after a full migrate', () => {
    const db = drizzle({ client: sqlite, casing: 'snake_case' })
    applyMigrations(db, resolveMigrationsPath())

    const applied = readAppliedChain(sqlite)
    const bundled = readMigrationFiles({ migrationsFolder: resolveMigrationsPath() }).map((m) => ({
      folderMillis: m.folderMillis,
      hash: m.hash
    }))

    expect(applied.length).toBeGreaterThan(0)
    expect(applied).toEqual(bundled)
  })

  it('throws on a database without __drizzle_migrations (never journal an unmigrated db)', () => {
    expect(() => readAppliedChain(sqlite)).toThrow(/__drizzle_migrations/)
  })
})

describe('isMigrationChainPrefix', () => {
  it('accepts both earlier 0042 hashes in the upgrade direction at the original timestamp', () => {
    const original = {
      folderMillis: 1795662594367,
      hash: '9d6f8519588650f63310279138a9733d2ad03c4361c323fc50168f6d199bc9c6'
    }
    const archiveInsertOptimized = {
      folderMillis: original.folderMillis,
      hash: 'e08d0b24a0baed5af792929261ba48a96c356b444da5f6c794e69ec2434bb905'
    }
    const optimized = readMigrationFiles({ migrationsFolder: resolveMigrationsPath() }).find(
      (entry) => entry.folderMillis === original.folderMillis
    )!
    const unknown = { ...optimized, hash: 'f'.repeat(64) }

    expect(isMigrationChainPrefix([original], [optimized])).toBe(true)
    expect(isMigrationChainPrefix([archiveInsertOptimized], [optimized])).toBe(true)
    expect(isMigrationChainPrefix([optimized], [archiveInsertOptimized])).toBe(false)
    expect(isMigrationChainPrefix([optimized], [original])).toBe(false)
    expect(isMigrationChainPrefix([original], [unknown])).toBe(false)
    expect(isMigrationChainPrefix([unknown], [optimized])).toBe(false)
    expect(isMigrationChainPrefix([{ ...original, folderMillis: 1 }], [{ ...optimized, folderMillis: 1 }])).toBe(false)
    expect(isMigrationChainPrefix([original, unknown], [optimized])).toBe(false)
  })
})
