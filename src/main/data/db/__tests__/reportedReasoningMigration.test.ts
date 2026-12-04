import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { readAppliedChain } from '@data/db/restore/appliedChain'

const migrationsFolder = resolve('migrations/sqlite-drizzle')

describe('reported reasoning migration from populated provider storage', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0049_reported_reasoning' })

  it('preserves saved models, adds native reports, and keeps a restorable chain', () => {
    dbh.sqlite.exec(`
      INSERT INTO user_provider (provider_id,name,order_key,created_at,updated_at)
      VALUES ('ollama','Local Ollama','a0',1,2);
      INSERT INTO user_model (id,provider_id,model_id,name,capabilities,supports_streaming,reasoning,order_key,created_at,updated_at)
      VALUES ('model','ollama','alias','Saved alias','[]',1,'{"defaultEffort":"low"}','a0',1,2);
    `)
    const previous = dbh.sqlite.prepare('SELECT * FROM user_model').get() as Record<string, unknown>
    const previousChain = readAppliedChain(dbh.sqlite)
    applyMigrations(dbh.db, migrationsFolder)
    expect(dbh.sqlite.prepare('SELECT * FROM user_model').get()).toEqual({ ...previous, reported_reasoning: null })
    const report = JSON.stringify({ defaultEffort: 'medium', effortLevels: ['low', 'medium', 'high'] })
    dbh.sqlite.prepare('UPDATE user_model SET reported_reasoning=? WHERE id=?').run(report, 'model')
    expect(dbh.sqlite.prepare('SELECT reasoning,reported_reasoning FROM user_model').get()).toEqual({
      reasoning: previous.reasoning,
      reported_reasoning: report
    })
    const bundled = readMigrationFiles({ migrationsFolder }).map(({ folderMillis, hash }) => ({ folderMillis, hash }))
    expect(readAppliedChain(dbh.sqlite)).toEqual(bundled)
    expect(readAppliedChain(dbh.sqlite)).toHaveLength(previousChain.length + 1)
    applyMigrations(dbh.db, migrationsFolder)
    expect(dbh.sqlite.prepare('SELECT reported_reasoning FROM user_model').get()).toEqual({
      reported_reasoning: report
    })
    expect(readAppliedChain(dbh.sqlite)).toEqual(bundled)
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
