import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { MigrationChainMismatchError } from '@data/db/migrationChain'
import { readAppliedChain } from '@data/db/restore/appliedChain'
import type { DbType } from '@data/db/types'

// Synthetic chains have none of the production tables the custom SQL touches.
vi.mock('@data/db/customSqls', () => ({ CUSTOM_SQL_STATEMENTS: [] }))

interface MigrationFixture {
  tag: string
  when: number
  statements: string[]
}

const PROBE_TABLE = 'CREATE TABLE `probe` (`id` INTEGER PRIMARY KEY, `keep` TEXT);'

function writeMigrations(directory: string, migrations: MigrationFixture[]): string {
  mkdirSync(join(directory, 'meta'), { recursive: true })
  const entries = migrations.map((migration, index) => ({
    idx: index,
    version: '6',
    when: migration.when,
    tag: migration.tag,
    breakpoints: true
  }))
  writeFileSync(join(directory, 'meta', '_journal.json'), JSON.stringify({ dialect: 'sqlite', entries }))
  for (const migration of migrations) {
    writeFileSync(join(directory, `${migration.tag}.sql`), migration.statements.join('\n--> statement-breakpoint\n'))
  }
  return directory
}

function bundledChain(folder: string) {
  return readMigrationFiles({ migrationsFolder: folder }).map(({ folderMillis, hash }) => ({ folderMillis, hash }))
}

function columnNames(sqlite: Database.Database, table: string): string[] {
  return (sqlite.pragma(`table_info(\`${table}\`)`) as Array<{ name: string }>).map((column) => column.name)
}

describe('migration chain reconciliation', () => {
  let tempDir: string
  let sqlite: Database.Database
  let db: DbType

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cs-migration-chain-'))
    sqlite = new Database(join(tempDir, 'test.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })
  })

  afterEach(() => {
    sqlite.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('rewrites a squashed migration history when the schema already has its effects', () => {
    const buildChain = writeMigrations(join(tempDir, 'build'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] },
      { tag: '2000_add_b', when: 2000, statements: ['ALTER TABLE `probe` ADD COLUMN `b` TEXT;'] },
      { tag: '3000_add_c', when: 3000, statements: ['ALTER TABLE `probe` ADD COLUMN `c` TEXT;'] }
    ])
    applyMigrations(db, buildChain)
    sqlite.prepare("INSERT INTO `probe` (`id`, `keep`) VALUES (1, 'kept')").run()

    const releaseChain = writeMigrations(join(tempDir, 'release'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] },
      {
        tag: '4000_add_b_and_c',
        when: 4000,
        statements: ['ALTER TABLE `probe` ADD COLUMN `b` TEXT;', 'ALTER TABLE `probe` ADD COLUMN `c` TEXT;']
      }
    ])

    // Without the gate this re-applies the merged migration and fails on duplicate columns.
    expect(() => applyMigrations(db, releaseChain)).not.toThrow()

    expect(readAppliedChain(sqlite)).toEqual(bundledChain(releaseChain))
    expect(sqlite.prepare('SELECT `keep` FROM `probe`').get()).toEqual({ keep: 'kept' })
  })

  it('refuses a fork whose effects the database is missing, without touching the ledger', () => {
    const buildChain = writeMigrations(join(tempDir, 'build'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] },
      { tag: '2000_add_b', when: 2000, statements: ['ALTER TABLE `probe` ADD COLUMN `b` TEXT;'] }
    ])
    applyMigrations(db, buildChain)
    const before = readAppliedChain(sqlite)

    const releaseChain = writeMigrations(join(tempDir, 'release'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] },
      { tag: '2000_add_release', when: 2000, statements: ['ALTER TABLE `probe` ADD COLUMN `release_only` TEXT;'] }
    ])

    expect(() => applyMigrations(db, releaseChain)).toThrow(MigrationChainMismatchError)
    expect(readAppliedChain(sqlite)).toEqual(before)
    expect(columnNames(sqlite, 'probe')).not.toContain('release_only')
  })

  it('refuses a fork that leaves a required column this build never writes', () => {
    const buildChain = writeMigrations(join(tempDir, 'build'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] },
      {
        tag: '2000_test_columns',
        when: 2000,
        statements: [
          'ALTER TABLE `probe` ADD COLUMN `c` TEXT;',
          'ALTER TABLE `probe` ADD COLUMN `required` TEXT NOT NULL;'
        ]
      }
    ])
    applyMigrations(db, buildChain)

    const releaseChain = writeMigrations(join(tempDir, 'release'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] },
      { tag: '3000_add_c', when: 3000, statements: ['ALTER TABLE `probe` ADD COLUMN `c` TEXT;'] }
    ])

    expect(() => applyMigrations(db, releaseChain)).toThrow(/required/)
    expect(() => applyMigrations(db, releaseChain)).toThrow(MigrationChainMismatchError)
  })

  it('refuses split references that cannot enforce the bundled composite foreign key', () => {
    const parent = { tag: '0000_parent', when: 1000, statements: ['CREATE TABLE parent (a, b, PRIMARY KEY (a, b));'] }
    const fork = writeMigrations(join(tempDir, 'fork'), [
      parent,
      {
        tag: '0001_child',
        when: 2000,
        statements: ['CREATE TABLE child (a REFERENCES parent(a), b REFERENCES parent(b));']
      }
    ])
    sqlite.pragma('foreign_keys = OFF')
    applyMigrations(db, fork)
    sqlite.pragma('foreign_keys = ON')
    const before = readAppliedChain(sqlite)

    const release = writeMigrations(join(tempDir, 'release'), [
      parent,
      {
        tag: '0001_child',
        when: 2000,
        statements: ['CREATE TABLE child (a, b, FOREIGN KEY (a, b) REFERENCES parent(a, b));']
      }
    ])

    expect(() => applyMigrations(db, release)).toThrow(MigrationChainMismatchError)
    expect(readAppliedChain(sqlite)).toEqual(before)
  })

  it('refuses a fork whose unique index uses a different collation', () => {
    const table = { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] }
    const fork = writeMigrations(join(tempDir, 'fork'), [
      table,
      {
        tag: '0001_unique',
        when: 2000,
        statements: ['CREATE UNIQUE INDEX unique_keep ON probe(keep COLLATE NOCASE);']
      }
    ])
    applyMigrations(db, fork)
    const before = readAppliedChain(sqlite)
    const release = writeMigrations(join(tempDir, 'release'), [
      table,
      { tag: '0001_unique', when: 2000, statements: ['CREATE UNIQUE INDEX unique_keep ON probe(keep);'] }
    ])

    expect(() => applyMigrations(db, release)).toThrow(MigrationChainMismatchError)
    expect(readAppliedChain(sqlite)).toEqual(before)
  })

  it('keeps the forked ledger when the post-migration foreign key check fails', () => {
    const fork = writeMigrations(join(tempDir, 'fork'), [
      {
        tag: '0000_probe',
        when: 1000,
        statements: [PROBE_TABLE, 'CREATE TABLE internal_extension (ref TEXT REFERENCES probe(keep));']
      }
    ])
    sqlite.pragma('foreign_keys = OFF')
    applyMigrations(db, fork)
    sqlite.pragma('foreign_keys = ON')
    const before = readAppliedChain(sqlite)
    const release = writeMigrations(join(tempDir, 'release'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] }
    ])

    expect(() => applyMigrations(db, release)).toThrow(/foreign key mismatch/)
    expect(readAppliedChain(sqlite)).toEqual(before)
  })

  it('leaves a normal prefix upgrade to drizzle', () => {
    const first = writeMigrations(join(tempDir, 'first'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] }
    ])
    applyMigrations(db, first)

    const second = writeMigrations(join(tempDir, 'second'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] },
      { tag: '2000_add_b', when: 2000, statements: ['ALTER TABLE `probe` ADD COLUMN `b` TEXT;'] }
    ])
    applyMigrations(db, second)

    expect(readAppliedChain(sqlite)).toEqual(bundledChain(second))
    expect(columnNames(sqlite, 'probe')).toContain('b')
  })

  it('leaves a database ahead of the bundled chain alone', () => {
    const ahead = writeMigrations(join(tempDir, 'ahead'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] },
      { tag: '2000_add_b', when: 2000, statements: ['ALTER TABLE `probe` ADD COLUMN `b` TEXT;'] }
    ])
    applyMigrations(db, ahead)

    const behind = writeMigrations(join(tempDir, 'behind'), [
      { tag: '0000_probe', when: 1000, statements: [PROBE_TABLE] }
    ])
    applyMigrations(db, behind)

    expect(readAppliedChain(sqlite)).toEqual(bundledChain(ahead))
  })
})
