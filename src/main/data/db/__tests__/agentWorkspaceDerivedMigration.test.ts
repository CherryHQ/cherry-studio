import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'

describe('agent workspace derived migration', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0047_agent_workspace_derived' })

  it('keeps existing workspaces and their sessions, and enforces derived origins', () => {
    dbh.sqlite.exec(`
      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
        VALUES ('ws-user', 'project', '/tmp/project', 'user', 'a0', 1, 2),
               ('ws-system', 'sys', '/tmp/sys', 'system', 'a1', 3, 4);
      INSERT INTO agent_session (id, workspace_id, name, order_key, last_activity_at, created_at, updated_at)
        VALUES ('session-1', 'ws-user', 'Session', 'a0', 5, 5, 5);
    `)

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    expect(
      dbh.sqlite
        .prepare('SELECT id, type, parent_id, origin, released_at, created_at FROM agent_workspace ORDER BY id')
        .all()
    ).toEqual([
      { id: 'ws-system', type: 'system', parent_id: null, origin: null, released_at: null, created_at: 3 },
      { id: 'ws-user', type: 'user', parent_id: null, origin: null, released_at: null, created_at: 1 }
    ])
    expect(dbh.sqlite.prepare('SELECT workspace_id FROM agent_session').all()).toEqual([{ workspace_id: 'ws-user' }])

    expect(() =>
      dbh.sqlite.exec(
        `INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
           VALUES ('ws-bad', 'bad', '/tmp/bad', 'derived', 'a2', 1, 1)`
      )
    ).toThrow(/CHECK constraint failed/)

    // Rebuilding agent_workspace must keep the session foreign key pointing at it.
    dbh.sqlite.exec(`DELETE FROM agent_workspace WHERE id = 'ws-user'`)
    expect(dbh.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_session').get()).toEqual({ n: 0 })
  })
})
