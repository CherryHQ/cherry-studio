import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'

describe('retiring Personal Assistant session links', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0074_pa_retire_session_links' })

  it('keeps the ordinary session, accepted revisions and outstanding project assignment', () => {
    const { sqlite } = dbh
    sqlite.exec(`
      INSERT INTO agent_workspace (id, name, type, path, order_key, created_at, updated_at)
      VALUES ('workspace', 'Project', 'user', '/project', 'a0', 1, 1);
      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
      VALUES ('pa', 'pi-durable', 'Coordinator', '', 'a0', 1, 1),
             ('worker', 'pi-durable', 'Worker', '', 'a1', 1, 1);
      INSERT INTO agent_session (id, agent_id, workspace_id, purpose, name, order_key, last_activity_at, created_at, updated_at)
      VALUES ('owner', 'pa', 'workspace', 'coordinator', 'Main', 'a0', 1, 1, 1),
             ('existing', 'worker', 'workspace', 'ordinary', 'Notes', 'a1', 1, 1, 1);
      INSERT INTO personal_assistant (scope, agent_id, main_session_id) VALUES ('global', 'pa', 'owner');
      INSERT INTO assistant_link (session_id, grant_id, coordinator_id, agent_id, workspace_id, anchor_id)
      VALUES ('existing', 'obsolete', 'owner', 'worker', 'workspace', 'root');
      INSERT INTO assistant_work (delivery_id, work_ref, revision, owner_session_id, source_id, item,
                                  fingerprint, title, session_id, agent_id, workspace_id, grant_id, created_at)
      VALUES ('d1', 'report', 1, 'owner', 'first', 1, 'f1', 'Report', 'existing', 'worker', 'workspace', 'obsolete', 1),
             ('d2', 'report', 2, 'owner', 'second', 1, 'f2', 'Report', 'existing', 'worker', 'workspace', 'obsolete', 2),
             ('d3', 'review', 1, 'owner', 'second', 2, 'f3', 'Review', 'project', 'reviewer', 'workspace', NULL, 2);
      INSERT INTO assistant_assignment (delivery_id, acceptance, reply_anchor, project_revision, deadline_at)
      VALUES ('d3', 'Check the report', 'anchor', 1, 99);
    `)
    const work = () =>
      sqlite
        .prepare(
          'SELECT delivery_id, work_ref, revision, session_id, fingerprint FROM assistant_work ORDER BY delivery_id'
        )
        .all()
    const before = work()
    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    expect(work()).toEqual(before)
    expect(sqlite.prepare('SELECT delivery_id, acceptance FROM assistant_assignment').get()).toEqual({
      delivery_id: 'd3',
      acceptance: 'Check the report'
    })
    expect(sqlite.prepare("SELECT purpose, name FROM agent_session WHERE id = 'existing'").get()).toEqual({
      purpose: 'ordinary',
      name: 'Notes'
    })
    expect(sqlite.prepare('SELECT main_session_id FROM personal_assistant').get()).toEqual({ main_session_id: 'owner' })
    expect(sqlite.prepare("SELECT name FROM sqlite_schema WHERE name = 'assistant_link'").get()).toBeUndefined()
    expect(sqlite.pragma('table_info(assistant_work)')).not.toContainEqual(
      expect.objectContaining({ name: 'grant_id' })
    )
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
