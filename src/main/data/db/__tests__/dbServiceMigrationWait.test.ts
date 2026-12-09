import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as DbServiceModule from '@data/db/DbService'

// tests/main.setup.ts globally mocks the DbService module; importActual returns the real class.
// The wait itself is covered in databaseUpgrade.test.ts — this pins that migrateDb() goes through it.
const { DbService } = await vi.importActual<typeof DbServiceModule>('@data/db/DbService')
type DbServiceInstance = InstanceType<typeof DbService>

describe('DbService.migrateDb', () => {
  const dbh = setupTestDatabase({ wal: true })
  let folder: string | undefined

  afterEach(() => {
    vi.restoreAllMocks()
    if (folder) rmSync(folder, { recursive: true, force: true })
    folder = undefined
  })

  it('waits for late-arriving migration resources before the first journal read', async () => {
    const service = Object.create(DbService.prototype) as DbServiceInstance
    Object.defineProperty(service, 'sqlite', { value: dbh.sqlite })
    Object.defineProperty(service, 'db', { value: dbh.db })

    folder = mkdtempSync(join(tmpdir(), 'late-migrations-'))
    const lateFolder = join(folder, 'sqlite-drizzle')
    const originalGetPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
      key === 'app.database.migrations' ? lateFolder : originalGetPath(key, filename)
    )

    const start = performance.now()
    const copy = setTimeout(() => cpSync(resolveMigrationsPath(), lateFolder, { recursive: true }), 80)
    try {
      await service['migrateDb']()
      expect(performance.now() - start).toBeGreaterThanOrEqual(80)
    } finally {
      clearTimeout(copy)
    }
  })
})
