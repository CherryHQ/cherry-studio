import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { registerSqliteFunctions } from '@data/db/sqliteFunctions'
import type { DbType, ISeeder } from '@data/db/types'
import { OsKeyStore } from '@data/vault/OsKeyStore'
import type { VaultService } from '@data/vault/VaultService'
import { BaseService } from '@main/core/lifecycle'

import { copyMigrationPrefix, resolveMigrationsPath } from './internal/migrationsPath'
import { truncateAll } from './internal/truncate'

export interface TestDatabaseOptions {
  /** Seeders to run after schema init. Default: none. */
  seeders?: ISeeder[]
  /** Initialize from the real migration prefix strictly before this tag. */
  beforeMigration?: string
  /** Use the same WAL journal mode as the production database. */
  wal?: boolean
  vault?: boolean
}

export interface TestDatabaseHandle {
  /** Drizzle DB instance — same type as production `DbService.getDb()`. */
  readonly db: DbType
  /**
   * Raw better-sqlite3 connection under the same DB — the native escape hatch
   * for SQL/PRAGMA a test needs to issue outside Drizzle (e.g. `sqlite.prepare(...).all()`,
   * `sqlite.pragma('foreign_key_check')`).
   */
  readonly sqlite: Database.Database
}

/**
 * Module-scoped guard to detect nested `setupTestDatabase()` calls inside
 * the same describe tree. Such nesting would have both invocations race
 * to overwrite `MockMainDbServiceUtils.setDb()`, leaving the outer scope
 * pointing at a stale DB after the inner `afterAll`.
 */
let activeHarnessCount = 0

/**
 * Register a per-file SQLite harness wrapped around Vitest lifecycle hooks.
 *
 * - `beforeAll` creates an isolated file-backed SQLite DB in `os.tmpdir()`,
 *   runs the production migrations + CUSTOM_SQL_STATEMENTS (+ optional
 *   seeders), then wires the resulting Drizzle instance into the global
 *   `MockMainDbServiceUtils` so that any production code calling
 *   `application.get('DbService').getDb()` transparently hits the test DB.
 * - `beforeEach` truncates user tables while keeping schema intact.
 * - `afterAll` closes the connection, removes the tmpdir, and resets mocks.
 *
 * Usage:
 *
 *   describe('MessageService', () => {
 *     const dbh = setupTestDatabase()
 *
 *     it('persists a message', async () => {
 *       await messageService.create({ ... })
 *       const rows = await dbh.db.select().from(messageTable)
 *       expect(rows).toHaveLength(1)
 *     })
 *   })
 *
 * Returns a lazy handle; `.db`/`.sqlite` throw if accessed before the
 * `beforeAll` hook has run.
 */
export function setupTestDatabase(options: TestDatabaseOptions = {}): TestDatabaseHandle {
  let sqlite: Database.Database | null = null
  let db: DbType | null = null
  let tempDir: string | null = null
  let vault: VaultService | undefined

  beforeAll(async () => {
    if (activeHarnessCount > 0) {
      throw new Error(
        'setupTestDatabase() cannot be nested. It is already active in an outer describe; ' +
          'remove the inner call or merge the describes.'
      )
    }
    activeHarnessCount += 1

    tempDir = mkdtempSync(join(tmpdir(), 'cs-test-db-'))
    const dbPath = join(tempDir, 'test.db')
    sqlite = new Database(dbPath)
    registerSqliteFunctions(sqlite)
    db = drizzle({ client: sqlite, casing: 'snake_case' })

    // Per-connection PRAGMAs — better-sqlite3 keeps one connection, so set once.
    if (options.wal && sqlite.pragma('journal_mode = WAL', { simple: true }) !== 'wal') {
      throw new Error('Harness init: could not enable WAL journal mode')
    }
    sqlite.pragma('foreign_keys = ON')
    sqlite.pragma('synchronous = NORMAL')

    // Same migration path as DbService.onInit(): migrations first, then custom SQL.
    const migrations = options.beforeMigration
      ? copyMigrationPrefix(join(tempDir, 'migrations'), options.beforeMigration)
      : resolveMigrationsPath()
    applyMigrations(db, migrations)

    if (options.seeders?.length) {
      new SeedRunner(db).runAll(options.seeders)
    }

    // Sanity: FK enforcement on, DB not corrupt. Fail loudly if not.
    const fkValue = Number(sqlite.pragma('foreign_keys', { simple: true }) ?? 0)
    if (fkValue !== 1) {
      throw new Error(`Harness init: PRAGMA foreign_keys expected 1, got ${fkValue}`)
    }
    const integrityValue = String(sqlite.pragma('integrity_check', { simple: true }))
    if (integrityValue !== 'ok') {
      throw new Error(`Harness init: PRAGMA integrity_check failed — ${integrityValue}`)
    }

    // Route production services to this real DB.
    MockMainDbServiceUtils.setDb(db)
    MockMainDbServiceUtils.setIsReady(true)
  })

  beforeEach(async () => {
    if (!db || !sqlite) {
      throw new Error('Test database not initialised — setupTestDatabase() beforeAll did not run')
    }
    truncateAll(db, sqlite)
    if (options.vault) {
      // Replace the OS boundary; all vault encryption and persistence use production code.
      const sealed = new Map<string, string>()
      const store = new OsKeyStore('darwin', {
        getSelectedStorageBackend: () => 'unknown',
        isEncryptionAvailable: () => true,
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (value) => {
          const key = randomBytes(32)
          sealed.set(key.toString('hex'), value)
          return key
        },
        decryptStringAsync: async (key) => {
          const result = sealed.get(key.toString('hex'))
          if (result === undefined) throw new Error('Vault key slot is not on this test machine')
          return { result, shouldReEncrypt: false }
        }
      })
      BaseService.resetInstances()
      const { VaultService } = await import('@data/vault/VaultService')
      vault = new VaultService(store)
      MockApplicationUtils.setService('VaultService', vault)
      await vault._doInit()
    }
  })

  afterEach(async () => {
    if (vault) {
      await vault._doStop()
      MockApplicationUtils.clearService('VaultService')
      vault = undefined
    }
  })

  afterAll(async () => {
    try {
      sqlite?.close()
    } catch {
      // best-effort close
    }
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // best-effort cleanup — tmpdir will be reaped by the OS
      }
    }
    sqlite = null
    MockMainDbServiceUtils.resetMocks()
    activeHarnessCount = Math.max(0, activeHarnessCount - 1)
  })

  return {
    get db(): DbType {
      if (!db) {
        throw new Error(
          'setupTestDatabase(): handle.db accessed before beforeAll ran. ' +
            'Call setupTestDatabase() inside a describe() and access .db from it()/beforeEach().'
        )
      }
      return db
    },
    get sqlite(): Database.Database {
      if (!sqlite) {
        throw new Error('setupTestDatabase(): handle.sqlite accessed before beforeAll ran.')
      }
      return sqlite
    }
  }
}
