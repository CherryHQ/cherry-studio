import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as DbServiceModule from '@data/db/DbService'
import { BaseService } from '@main/core/lifecycle'

const { DbService } = await vi.importActual<typeof DbServiceModule>('@data/db/DbService')

describe('DbService lifecycle teardown', () => {
  let tempDir: string

  beforeEach(() => {
    BaseService.resetInstances()
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-service-lifecycle-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('closes the SQLite connection and checkpoints WAL on destroy, and is idempotent on repeat calls', async () => {
    const dbPath = path.join(tempDir, 'test.sqlite')
    vi.spyOn(application, 'getPath').mockImplementation((key: string) => {
      if (key === 'app.database.file') return dbPath
      return path.join(tempDir, key)
    })

    const service = new DbService()
    const sqlite = (
      service as unknown as { sqlite: { open: boolean; pragma: (s: string) => unknown; exec: (s: string) => unknown } }
    ).sqlite

    sqlite.pragma('journal_mode = WAL')
    sqlite.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);')
    expect(sqlite.open).toBe(true)

    await service._doDestroy()

    expect(sqlite.open).toBe(false)
    // WAL exit checkpoint should have folded frames and removed auxiliary files.
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false)

    // Calling destroy again on an already-closed connection must remain a safe no-op.
    await expect(service._doDestroy()).resolves.toBeUndefined()
  })
})
