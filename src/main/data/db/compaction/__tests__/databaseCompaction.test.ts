import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readAppliedChain } from '../../restore/appliedChain'
import { checkpointTruncateAssert } from '../../restore/checkpoint'
import { isCompactionPending, reserveCompactionJob, settleCompactionJobs } from '../compactionJob'
import { prepareCompaction, shouldScheduleCompaction } from '../prepareCompaction'

describe('database compaction', () => {
  const fixture = setupTestDatabase({ wal: true })
  let workspace: string
  let live: string
  let root: string

  beforeEach(() => {
    workspace = fs.mkdtempSync(join(tmpdir(), 'cherry-db-compaction-'))
    live = join(workspace, 'cherrystudio.sqlite')
    root = join(workspace, 'compaction')
    const source = fixture.sqlite
    source.exec(`
      INSERT INTO app_state (key, value, created_at, updated_at) VALUES ('live', '"kept"', 1, 1);
      INSERT INTO app_state (key, value, created_at, updated_at) VALUES ('old', zeroblob(4 * 1024 * 1024), 1, 1);
      DELETE FROM app_state WHERE key = 'old';
    `)
    checkpointTruncateAssert(source)
    fs.copyFileSync(source.name, live)
  })

  afterEach(async () => {
    await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 })
  })

  function reopen<T>(inspect: (db: Database.Database) => T): T {
    const db = new Database(live, { fileMustExist: true })
    try {
      return inspect(db)
    } finally {
      db.close()
    }
  }

  function settle(promote = true): boolean {
    const errors: unknown[] = []
    const installed = settleCompactionJobs(root, live, promote, (error) => errors.push(error))
    expect(errors).toEqual([])
    return installed
  }

  it('reclaims space in an already-upgraded database and preserves its data and migration chain', () => {
    const size = fs.statSync(live).size
    const chain = reopen(readAppliedChain)
    const job = reserveCompactionJob(root)

    expect(prepareCompaction(live, job)).toBe(true)
    expect(fs.statSync(live).size).toBe(size)
    expect(settle()).toBe(true)
    expect(fs.statSync(live).size).toBeLessThan(size)
    reopen((db) => {
      expect(db.pragma('quick_check', { simple: true })).toBe('ok')
      expect(db.prepare('SELECT key, value FROM app_state').all()).toEqual([{ key: 'live', value: '"kept"' }])
      expect(readAppliedChain(db)).toEqual(chain)
      expect(shouldScheduleCompaction(db)).toBe(false)
    })
  })

  it('lets a launch take priority over an unfinished worker', () => {
    const job = reserveCompactionJob(root)

    expect(settle()).toBe(false)
    expect(isCompactionPending(job)).toBe(false)
    expect(prepareCompaction(live, job)).toBe(false)
    reopen((db) => {
      db.exec(`UPDATE app_state SET value = '"new write"' WHERE key = 'live'`)
      expect(db.prepare("SELECT value FROM app_state WHERE key = 'live'").pluck().get()).toBe('"new write"')
    })
  })

  it('discards a ready candidate when the live database changes', () => {
    const job = reserveCompactionJob(root)
    expect(prepareCompaction(live, job)).toBe(true)

    reopen((db) => {
      db.exec(`INSERT INTO app_state (key, value, created_at, updated_at) VALUES ('new', '"after staging"', 2, 2)`)
    })
    expect(settle()).toBe(false)
    expect(reopen((db) => db.prepare("SELECT value FROM app_state WHERE key = 'new'").pluck().get())).toBe(
      '"after staging"'
    )
  })

  it('leaves a ready candidate uninstalled when restore or reset takes precedence', () => {
    const size = fs.statSync(live).size
    const job = reserveCompactionJob(root)
    expect(prepareCompaction(live, job)).toBe(true)

    expect(settle(false)).toBe(false)
    expect(fs.statSync(live).size).toBe(size)
  })
})
