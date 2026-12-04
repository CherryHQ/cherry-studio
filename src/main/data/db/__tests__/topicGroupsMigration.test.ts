import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { readAppliedChain } from '@data/db/restore/appliedChain'

const migrationsFolder = resolve('migrations/sqlite-drizzle')

describe('topic groups migration from populated provider storage', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0050_topic_groups' })

  it('adds grouping, preserves topics and messages, and retains a restorable chain', () => {
    dbh.sqlite.exec(`
      INSERT INTO topic (id,name,order_key,last_activity_at,created_at,updated_at)
      VALUES ('topic','Existing topic','a0',1,1,2);
      INSERT INTO message (id,topic_id,role,data,status,created_at,updated_at)
      VALUES ('root','topic','root','{}','success',1,2);
      INSERT INTO message (id,parent_id,topic_id,role,data,status,created_at,updated_at)
      VALUES ('message','root','topic','assistant','{"text":"keep"}','success',1,2);
    `)
    const messages = dbh.sqlite.prepare('SELECT * FROM message ORDER BY id').all()
    const previousChain = readAppliedChain(dbh.sqlite)
    applyMigrations(dbh.db, migrationsFolder)
    expect(dbh.sqlite.prepare('SELECT id,name,group_id FROM topic').all()).toEqual([
      { id: 'topic', name: 'Existing topic', group_id: null }
    ])
    expect(dbh.sqlite.prepare('SELECT * FROM message ORDER BY id').all()).toEqual(messages)
    const bundled = readMigrationFiles({ migrationsFolder }).map(({ folderMillis, hash }) => ({ folderMillis, hash }))
    expect(readAppliedChain(dbh.sqlite)).toEqual(bundled)
    expect(readAppliedChain(dbh.sqlite)).toHaveLength(previousChain.length + 1)
    expect(
      dbh.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='topic_group_id_idx'").get()
    ).toEqual({ name: 'topic_group_id_idx' })
    applyMigrations(dbh.db, migrationsFolder)
    expect(readAppliedChain(dbh.sqlite)).toEqual(bundled)
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
