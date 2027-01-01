import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'

describe('official Git worktree ownership', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0068_official_git_worktrees' })

  function upgrade() {
    dbh.sqlite.exec(`
      INSERT INTO agent_workspace (id, name, type, path, order_key, created_at, updated_at)
        VALUES ('repo', 'Repo', 'user', '/tmp/repo', 'a0', 1, 1);
      INSERT INTO agent_workspace_environment
        (id, workspace_id, name, path, plugin_id, provisioner_id, provisioner_state_json, created_at, updated_at)
        VALUES ('tree', 'repo', 'Work', '/tmp/work', 'builtin.vcs', 'worktree', '{"branch":"feature"}', 1, 2),
               ('other', 'repo', 'Other', '/tmp/other', 'builtin.vcs', 'custom', NULL, 1, 1),
               ('third', 'repo', 'Third', '/tmp/third', 'third.party', 'worktree', NULL, 1, 1);
      INSERT INTO agent_session (id, workspace_id, environment_id, name, order_key, last_activity_at, created_at, updated_at)
        VALUES ('session', 'repo', 'tree', 'Work', 'a0', 1, 1, 1);
    `)
    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))
    return dbh.sqlite.prepare('SELECT * FROM agent_workspace_environment ORDER BY id').all()
  }

  it('keeps checkout and session identity without installing or enabling the new package', () => {
    dbh.sqlite.exec("INSERT INTO plugin VALUES ('builtin.vcs', 'builtin', 1, 1, 2)")
    expect(upgrade()).toMatchObject([
      { id: 'other', plugin_id: 'builtin.vcs' },
      { id: 'third', plugin_id: 'third.party' },
      {
        id: 'tree',
        workspace_id: 'repo',
        name: 'Work',
        path: '/tmp/work',
        plugin_id: 'cherry.git',
        provisioner_id: 'worktree',
        provisioner_state_json: '{"branch":"feature"}',
        created_at: 1,
        updated_at: 2
      }
    ])
    expect(dbh.sqlite.prepare("SELECT environment_id FROM agent_session WHERE id='session'").get()).toEqual({
      environment_id: 'tree'
    })
    expect(dbh.sqlite.prepare("SELECT id, enabled FROM plugin WHERE id IN ('builtin.vcs','cherry.git')").all()).toEqual(
      [{ id: 'builtin.vcs', enabled: 1 }]
    )
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it.each(['builtin.vcs', 'cherry.git'])('does not transfer checkouts across a conflicting owner at %s', (id) => {
    dbh.sqlite.prepare("INSERT INTO plugin VALUES (?, 'zip', 1, 1, 2)").run(id)
    expect(upgrade()).toContainEqual(expect.objectContaining({ id: 'tree', plugin_id: 'builtin.vcs' }))
  })
})
