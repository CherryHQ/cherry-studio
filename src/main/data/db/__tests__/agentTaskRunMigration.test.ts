import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'

describe('agent_task_run migration (0058)', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0058_agent_task_run' })

  // Catches migration loss on populated task tables and an upgrade that leaves surviving runs unaudited.
  it('keeps existing task and job rows and backfills their runs into the new audit table', () => {
    dbh.sqlite
      .prepare(
        `INSERT INTO job_schedule (id, type, name, trigger, job_input_template, catch_up_policy, created_at, updated_at)
         VALUES ('task-1', 'agent.task', 'daily', '{"kind":"interval","ms":60000}',
                 '{"agentId":"agent-1","prompt":"Do it","timeoutMinutes":2}', '{"kind":"skip-missed"}', 1, 1)`
      )
      .run()
    dbh.sqlite
      .prepare(
        `INSERT INTO job (id, type, status, queue, schedule_id, scheduled_at, started_at, finished_at, input, output, created_at, updated_at)
         VALUES ('job-1', 'agent.task', 'completed', 'agent:agent-1', 'task-1', 1000, 1100, 1200,
                 '{"agentId":"agent-1","prompt":"Do it","timeoutMinutes":2,"reuseRevision":0}',
                 '{"kind":"executed","result":"done"}', 1000, 1200)`
      )
      .run()

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    expect(dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, 'task-1')).get()).toMatchObject({
      name: 'daily'
    })
    expect(dbh.db.select().from(jobTable).where(eq(jobTable.id, 'job-1')).get()).toMatchObject({
      status: 'completed',
      finishedAt: 1200
    })
    expect(dbh.db.select().from(agentTaskRunTable).all()).toEqual([])

    expect(dbh.db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))).toBe(1)
    expect(dbh.db.select().from(agentTaskRunTable).all()).toMatchObject([
      {
        taskId: 'task-1',
        agentId: 'agent-1',
        jobId: 'job-1',
        trigger: 'schedule',
        status: 'completed',
        scheduledAt: 1000,
        startedAt: 1100,
        finishedAt: 1200,
        report: 'none',
        // A run from before result schemas keeps its reply as the summary.
        summary: 'done'
      }
    ])

    dbh.db.delete(jobTable).where(eq(jobTable.id, 'job-1')).run()
    expect(dbh.db.select().from(agentTaskRunTable).all()).toHaveLength(1)
  })
})
