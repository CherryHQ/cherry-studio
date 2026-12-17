import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'

describe('agent_task_conversation migration (0061)', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0061_agent_task_conversation' })

  function seedSession(id: string, type: 'conversation' | 'background', taskId: string | null, reuseTarget = 0) {
    dbh.sqlite
      .prepare(
        `INSERT INTO agent_session
           (id, type, agent_id, name, workspace_id, task_id, is_task_reuse_target, order_key, last_activity_at, created_at, updated_at)
         VALUES (?, ?, 'agent', ?, 'workspace', ?, ?, ?, 1, 1, 1)`
      )
      .run(id, type, id, taskId, reuseTarget, id)
  }

  function seedReport(id: string, taskId: string, sessionId: string, at: number) {
    dbh.sqlite
      .prepare(
        `INSERT INTO agent_task_run
           (id, task_id, agent_id, trigger, status, scheduled_at, report, report_session_id, created_at, updated_at)
         VALUES (?, ?, 'agent', 'schedule', 'completed', ?, 'relayed', ?, ?, ?)`
      )
      .run(id, taskId, at, sessionId, at, at + 5)
  }

  // Catches a bound, per-run or reported conversation losing its task, or a run session losing its own.
  it('turns every conversation a task bound, ran in or reported into into a link and keeps run sessions as they are', () => {
    dbh.sqlite.exec(`
      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
      VALUES ('agent', 'claude-code', 'Agent', '', 'a0', 1, 1);
      INSERT INTO agent_workspace (id, name, path, order_key, created_at, updated_at)
      VALUES ('workspace', 'Workspace', '/task-conversation-migration', 'a0', 1, 1);
      INSERT INTO job_schedule (id, type, name, trigger, job_input_template, catch_up_policy, created_at, updated_at)
      VALUES ('task', 'agent.task', 'Task', '{}', '{}', '{}', 1, 1),
             ('other', 'agent.task', 'Other', '{}', '{}', '{}', 1, 1);
    `)
    seedSession('bound', 'conversation', 'task', 1)
    seedSession('bound-unused', 'conversation', 'other', 1)
    seedSession('per-run', 'conversation', 'task')
    seedSession('run', 'background', 'task')
    seedSession('report', 'conversation', null)
    seedSession('ordinary', 'conversation', null)
    seedReport('first', 'task', 'report', 10)
    seedReport('second', 'task', 'report', 20)
    seedReport('into-bound', 'task', 'bound', 30)
    seedReport('other-into-bound', 'other', 'bound', 40)
    seedReport('into-run', 'task', 'run', 50)

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    expect(
      dbh.sqlite
        .prepare(
          'SELECT task_id, session_id, is_bound, has_delivered, created_at, updated_at FROM agent_task_conversation ORDER BY session_id, task_id'
        )
        .all()
    ).toEqual([
      { task_id: 'other', session_id: 'bound', is_bound: 0, has_delivered: 1, created_at: 40, updated_at: 45 },
      { task_id: 'task', session_id: 'bound', is_bound: 1, has_delivered: 1, created_at: 1, updated_at: 35 },
      { task_id: 'other', session_id: 'bound-unused', is_bound: 1, has_delivered: 0, created_at: 1, updated_at: 1 },
      { task_id: 'task', session_id: 'per-run', is_bound: 0, has_delivered: 1, created_at: 1, updated_at: 1 },
      { task_id: 'task', session_id: 'report', is_bound: 0, has_delivered: 1, created_at: 10, updated_at: 25 }
    ])
    expect(dbh.sqlite.prepare('SELECT id, task_id FROM agent_session ORDER BY id').all()).toEqual([
      { id: 'bound', task_id: null },
      { id: 'bound-unused', task_id: null },
      { id: 'ordinary', task_id: null },
      { id: 'per-run', task_id: null },
      { id: 'report', task_id: null },
      { id: 'run', task_id: 'task' }
    ])
    expect(() =>
      dbh.sqlite
        .prepare(
          `INSERT INTO agent_task_conversation (task_id, session_id, is_bound, has_delivered, created_at, updated_at)
           VALUES ('other', 'ordinary', 0, 0, 1, 1)`
        )
        .run()
    ).toThrow(/CHECK/i)
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
