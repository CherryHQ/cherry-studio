import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentHandlers } from '@data/api/handlers/agents'
import { agentTable } from '@data/db/schemas/agent'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { agentTaskService } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'

describe('AgentTaskService active-Agent read contract', () => {
  const dbh = setupTestDatabase()

  function seedAgent(id: string, deletedAt: number | null = null): void {
    dbh.db
      .insert(agentTable)
      .values({ id, type: 'claude-code', name: id, instructions: '', orderKey: id, deletedAt })
      .run()
  }

  function seedTask(name: string, agentId: string): string {
    return jobScheduleService.create({
      type: 'agent.task',
      name,
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {
        agentId,
        prompt: `Prompt for ${name}`,
        timeoutMinutes: 2,
        workspace: { type: 'system' }
      },
      catchUpPolicy: { kind: 'skip-missed' }
    }).id
  }

  it('retains actual execution facts through queueing, cancellation request and terminal settlement', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    dbh.db
      .insert(jobTable)
      .values({
        id: 'run',
        type: 'agent.task',
        scheduleId: taskId,
        queue: 'agent:owner',
        status: 'pending',
        scheduledAt: 1000,
        input: {},
        createdAt: 1000
      })
      .run()
    expect(agentTaskService.getTaskRun(taskId, 'run')).toMatchObject({
      status: 'pending',
      startedAt: null,
      finishedAt: null,
      outcome: 'unknown',
      resultLocation: { kind: 'none' }
    })
    dbh.db
      .update(jobTable)
      .set({ status: 'running', startedAt: 2000, cancelRequested: true, cancelRequestedAt: 3000 })
      .where(eq(jobTable.id, 'run'))
      .run()
    expect(agentTaskService.getTaskRun(taskId, 'run')).toMatchObject({
      status: 'running',
      cancelRequested: true,
      startedAt: new Date(2000).toISOString(),
      finishedAt: null
    })
    expect(agentTaskService.getTaskLogs(taskId).logs[0].status).toBe('cancelled')
    dbh.db.update(jobTable).set({ status: 'cancelled', finishedAt: 4000 }).where(eq(jobTable.id, 'run')).run()
    expect(agentTaskService.getTaskRun(taskId, 'run')).toMatchObject({
      status: 'cancelled',
      finishedAt: new Date(4000).toISOString()
    })
  })

  it('orders equal-time run pages by identity and enforces task ownership and job type', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    const otherTask = seedTask('other', 'owner')
    for (const id of ['a', 'c', 'b'])
      dbh.db
        .insert(jobTable)
        .values({
          id,
          type: 'agent.task',
          scheduleId: taskId,
          queue: 'agent:owner',
          status: 'completed',
          scheduledAt: 1000,
          createdAt: 1000,
          input: {},
          output: { kind: 'skipped' },
          finishedAt: 2000
        })
        .run()
    dbh.db
      .insert(jobTable)
      .values({
        id: 'foreign',
        type: 'other.job',
        status: 'pending',
        scheduleId: taskId,
        queue: 'other',
        scheduledAt: 1000,
        input: {}
      })
      .run()
    expect(agentTaskService.listTaskRuns(taskId, { limit: 2 })).toMatchObject({
      total: 3,
      runs: [{ id: 'c', outcome: 'skipped', startedAt: null }, { id: 'b' }]
    })
    expect(agentTaskService.listTaskRuns(taskId, { limit: 2, offset: 2 }).runs.map((run) => run.id)).toEqual(['a'])
    expect(jobService.list({ type: 'agent.task', scheduleId: taskId, limit: 3 }).map((job) => job.id)).toEqual([
      'c',
      'b',
      'a'
    ])
    expect(() => agentTaskService.getTaskRun(otherTask, 'a')).toThrow()
    expect(() => agentTaskService.getTaskRun(taskId, 'foreign')).toThrow()
    dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, 'owner')).run()
    expect(() => agentTaskService.listTaskRuns(taskId, { limit: 2 })).toThrow()
    expect(() => agentTaskService.getTaskRun(taskId, 'a')).toThrow()
  })

  it('shows a skipped run as skipped in the desktop summary and history', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    jobService.create({
      type: 'agent.task',
      scheduleId: taskId,
      queue: 'agent:owner',
      status: 'completed',
      scheduledAt: 1000,
      input: {},
      finishedAt: 2000,
      output: { kind: 'skipped', result: 'Skipped (session busy)' }
    })

    expect(agentTaskService.getTaskDetail(taskId)?.runSummary).toMatchObject({ status: 'skipped' })
    expect(agentTaskService.getTaskLogs(taskId).logs[0]).toMatchObject({
      status: 'skipped',
      result: 'Skipped (session busy)'
    })
  })

  it.each(['skipped', 'executed', 'legacy'] as const)(
    'restores the status of a missed one-shot after a %s catch-up',
    (outcome) => {
      seedAgent('owner')
      const taskId = seedTask('task', 'owner')
      const job = jobService.create({
        type: 'agent.task',
        scheduleId: taskId,
        queue: 'agent:owner',
        status: 'completed',
        scheduledAt: 1000,
        input: {},
        finishedAt: 2000,
        output: outcome === 'legacy' ? { result: 'Done' } : { kind: outcome }
      })
      jobScheduleService.update(taskId, {
        trigger: { kind: 'once', at: 1000 },
        enabled: false,
        metadata: { missed: { reason: 'agent_archived', at: 1000, jobId: job.id } }
      })

      dbh.db.transaction((tx) => agentTaskService.reconcileOwnerStatesTx(tx, 3000))

      expect(agentTaskService.getTaskDetail(taskId)?.status).toBe(outcome === 'skipped' ? 'missed' : 'completed')
    }
  )

  it('validates the public status query and returns only the requested group', async () => {
    seedAgent('owner')
    seedTask('active', 'owner')
    const paused = seedTask('paused', 'owner')
    jobScheduleService.update(paused, { enabled: false })
    const response = await agentHandlers['/agent-tasks'].GET({
      query: { status: 'paused', page: 1, limit: 50 }
    } as never)
    expect(response).toMatchObject({ total: 1, page: 1, items: [{ id: paused, status: 'paused' }] })
    await expect(agentHandlers['/agent-tasks'].GET({ query: { status: 'unknown' } } as never)).rejects.toThrow()
  })

  it('paginates the paused and missed union with one ordering and total', async () => {
    seedAgent('owner')
    const ids: string[] = []
    for (let i = 0; i < 55; i++) {
      const id = seedTask(`stopped-${i}`, 'owner')
      jobScheduleService.update(id, {
        enabled: false,
        ...(i % 2 ? { trigger: { kind: 'once', at: 1 }, metadata: { missed: { reason: 'agent_archived' } } } : {})
      })
      dbh.db
        .update(jobScheduleTable)
        .set({ createdAt: 1000 + i })
        .where(eq(jobScheduleTable.id, id))
        .run()
      ids.unshift(id)
    }
    seedTask('active', 'owner')
    const first = await agentHandlers['/agent-tasks'].GET({ query: { status: ['paused', 'missed'], limit: 50 } })
    const second = await agentHandlers['/agent-tasks'].GET({
      query: { status: ['paused', 'missed'], limit: 50, page: 2 }
    })
    expect(first).toMatchObject({ total: 55, page: 1 })
    expect(second).toMatchObject({ total: 55, page: 2 })
    expect(first).toHaveProperty('items.length', 50)
    expect(second).toHaveProperty('items.length', 5)
    expect('items' in first && 'items' in second && [...first.items, ...second.items].map((item) => item.id)).toEqual(
      ids
    )
    await expect(agentHandlers['/agent-tasks'].GET({ query: { status: [] } })).rejects.toThrow()
    await expect(
      agentHandlers['/agent-tasks'].GET({ query: { status: ['paused', 'unknown'] } } as never)
    ).rejects.toThrow()
  })

  it('paginates one Agent’s tasks and counts the full active list', async () => {
    seedAgent('owner')
    for (let index = 0; index < 51; index++) seedTask(`task-${index}`, 'owner')
    jobScheduleService.setEnabled(seedTask('paused-task', 'owner'), false)

    const first = await agentHandlers['/agents/:agentId/tasks'].GET({
      params: { agentId: 'owner' },
      query: { page: 1, limit: 50 }
    })
    const second = await agentHandlers['/agents/:agentId/tasks'].GET({
      params: { agentId: 'owner' },
      query: { page: 2, limit: 50 }
    })

    expect(first).toMatchObject({ total: 52, activeTotal: 51 })
    expect(second).toMatchObject({ total: 52, activeTotal: 51 })
    expect(first).toHaveProperty('items.length', 50)
    expect(second).toHaveProperty('items.length', 2)
    expect(
      'items' in first && 'items' in second && new Set([...first.items, ...second.items].map((task) => task.id)).size
    ).toBe(52)
  })

  it('hides tasks owned by trashed or missing Agents from every normal read and shows them after restore', () => {
    seedAgent('agent-active')
    seedAgent('agent-trashed', Date.now())
    const activeTaskId = seedTask('task-active', 'agent-active')
    const trashedTaskId = seedTask('task-trashed', 'agent-trashed')
    const missingTaskId = seedTask('task-missing', 'agent-missing')

    expect(agentTaskService.listAllTasks().tasks.map((task) => task.id)).toEqual([activeTaskId])
    expect(agentTaskService.listTasks('agent-trashed')).toEqual({ tasks: [], total: 0, activeTotal: 0 })
    expect(agentTaskService.listTasks('agent-missing')).toEqual({ tasks: [], total: 0, activeTotal: 0 })
    expect(agentTaskService.getTaskById(trashedTaskId)).toBeNull()
    expect(agentTaskService.getTaskDetail(trashedTaskId)).toBeNull()
    expect(agentTaskService.getTask('agent-trashed', trashedTaskId)).toBeNull()
    expect(agentTaskService.getTaskById(missingTaskId)).toBeNull()
    expect(agentTaskService.getTaskDetail(missingTaskId)).toBeNull()
    expect(agentTaskService.getTask('agent-missing', missingTaskId)).toBeNull()

    dbh.db.update(agentTable).set({ deletedAt: null }).where(eq(agentTable.id, 'agent-trashed')).run()

    expect(new Set(agentTaskService.listAllTasks().tasks.map((task) => task.id))).toEqual(
      new Set([activeTaskId, trashedTaskId])
    )
    expect(agentTaskService.listTasks('agent-trashed').tasks.map((task) => task.id)).toEqual([trashedTaskId])
    expect(agentTaskService.getTaskById(trashedTaskId)).toMatchObject({
      id: trashedTaskId,
      agentId: 'agent-trashed'
    })
    expect(agentTaskService.getTask('agent-trashed', trashedTaskId)).toMatchObject({ id: trashedTaskId })
  })

  it.each(['pending', 'delayed'])(
    'reports %s as queued until execution starts, then reports its actual outcome',
    (status) => {
      seedAgent('agent-active')
      const taskId = seedTask('task-active', 'agent-active')
      expect(agentTaskService.getTaskDetail(taskId)?.runSummary).toBeNull()
      const now = Date.now()
      dbh.db
        .insert(jobTable)
        .values({
          id: 'run',
          type: 'agent.task',
          queue: 'agent:agent-active',
          scheduleId: taskId,
          status,
          scheduledAt: now,
          input: {}
        })
        .run()
      expect(agentTaskService.getTaskDetail(taskId)?.runSummary).toEqual({ status: 'queued' })

      dbh.db.update(jobTable).set({ status: 'running', startedAt: now }).where(eq(jobTable.id, 'run')).run()
      expect(agentTaskService.getTaskDetail(taskId)?.runSummary).toEqual({ status: 'running' })

      dbh.db
        .update(jobTable)
        .set({ status: 'failed', finishedAt: now + 1000 })
        .where(eq(jobTable.id, 'run'))
        .run()
      expect(agentTaskService.getTaskDetail(taskId)).toMatchObject({
        status: 'active',
        runSummary: { status: 'failed', finishedAt: new Date(now + 1000).toISOString() }
      })
    }
  )

  it('returns the reason for the displayed failed run in task detail', () => {
    seedAgent('agent-active')
    const taskId = seedTask('task-active', 'agent-active')
    const now = Date.now()
    const base = { type: 'agent.task', queue: 'agent:agent-active', scheduleId: taskId, input: {} } as const
    dbh.db
      .insert(jobTable)
      .values([
        {
          ...base,
          id: 'old-failure',
          status: 'failed',
          scheduledAt: now + 500,
          finishedAt: now + 1000,
          error: { code: 'execution_failed', message: 'Earlier failure', retryable: false }
        },
        {
          ...base,
          id: 'last-failure',
          status: 'failed',
          scheduledAt: now,
          finishedAt: now + 2000,
          error: { code: 'execution_failed', message: 'Durable response ended: length', retryable: false }
        }
      ])
      .run()

    expect(agentTaskService.getTaskDetail(taskId)?.runSummary).toEqual({
      status: 'failed',
      finishedAt: new Date(now + 2000).toISOString(),
      error: 'Durable response ended: length'
    })
    expect(agentTaskService.listAllTasks().tasks[0]?.runSummary).not.toHaveProperty('error')
  })

  it('keeps an active execution visible when a newer run is queued', () => {
    seedAgent('agent-active')
    const taskId = seedTask('task-active', 'agent-active')
    const now = Date.now()
    dbh.db
      .insert(jobTable)
      .values([
        {
          id: 'running',
          type: 'agent.task',
          queue: 'agent:agent-active',
          scheduleId: taskId,
          status: 'running',
          scheduledAt: now,
          startedAt: now,
          input: {}
        },
        {
          id: 'queued',
          type: 'agent.task',
          queue: 'agent:agent-active',
          scheduleId: taskId,
          status: 'pending',
          scheduledAt: now + 1000,
          input: {}
        }
      ])
      .run()
    expect(agentTaskService.getTaskDetail(taskId)?.runSummary).toEqual({ status: 'running' })
  })

  it('filters before pagination and keeps consumed once schedules out of paused tasks', () => {
    seedAgent('owner')
    const active = new Set<string>()
    const paused = new Set<string>()
    for (let i = 0; i < 55; i++) {
      active.add(seedTask(`active-${i}`, 'owner'))
      const id = seedTask(`paused-${i}`, 'owner')
      jobScheduleService.update(id, { enabled: false })
      paused.add(id)
    }
    const once = seedTask('once', 'owner')
    jobScheduleService.update(once, { trigger: { kind: 'once', at: 1000 }, enabled: false })
    jobScheduleService.markFiredTx(dbh.db, once, 2000, null)
    const missed = seedTask('missed', 'owner')
    jobScheduleService.update(missed, { enabled: false, metadata: { missed: { reason: 'agent_archived' } } })
    for (const [status, ids] of [
      ['active', active],
      ['paused', paused]
    ] as const) {
      const first = agentTaskService.listAllTasks({ status, limit: 50 })
      const second = agentTaskService.listAllTasks({ status, limit: 50, offset: 50 })
      expect(first.total).toBe(55)
      expect(second.total).toBe(55)
      expect(first.tasks).toHaveLength(50)
      expect(second.tasks).toHaveLength(5)
      expect(new Set([...first.tasks, ...second.tasks].map((task) => task.id))).toEqual(ids)
    }
    expect(agentTaskService.listAllTasks({ status: 'completed' }).tasks.map((task) => task.id)).toEqual([once])
    expect(agentTaskService.listAllTasks({ status: 'missed' }).tasks.map((task) => task.id)).toEqual([missed])
    expect(agentTaskService.listAllTasks().total).toBe(112)
  })

  it('returns later execution pages with the full total and task isolation', () => {
    seedAgent('owner')
    const taskId = seedTask('history', 'owner')
    const other = seedTask('other', 'owner')
    for (let i = 0; i < 105; i++) {
      dbh.db
        .insert(jobTable)
        .values({
          id: `run-${i}`,
          type: 'agent.task',
          queue: 'agent:owner',
          scheduleId: taskId,
          status: 'completed',
          scheduledAt: i,
          createdAt: i,
          input: {},
          metadata: { sessionId: `session-${i}` }
        })
        .run()
    }
    dbh.db
      .insert(jobTable)
      .values({
        id: 'other-run',
        type: 'agent.task',
        queue: 'agent:owner',
        scheduleId: other,
        status: 'completed',
        scheduledAt: 1000,
        input: {}
      })
      .run()
    const page = agentTaskService.getTaskLogs(taskId, { limit: 50, offset: 100 })
    expect(page.total).toBe(105)
    expect(page.logs.map((log) => log.id)).toEqual(['run-4', 'run-3', 'run-2', 'run-1', 'run-0'])
    expect(page.logs[0].sessionId).toBe('session-4')
  })
})

describe('AgentTaskService ownership mutation contract', () => {
  const dbh = setupTestDatabase()

  it.each(['targeted', 'reconciliation'] as const)(
    '%s returns deleted schedules without deciding workspace ownership',
    (mode) => {
      dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: 'workspace', type: 'user', name: 'Workspace', path: '/tmp/task-workspace', orderKey: 'a0' })
        .run()
      const schedule = jobScheduleService.create({
        type: 'agent.task',
        name: 'heartbeat_missing',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {
          agentId: 'missing',
          prompt: '__heartbeat__',
          workspace: { type: 'user', workspaceId: 'workspace' }
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      const result = dbh.db.transaction((tx) =>
        mode === 'targeted'
          ? agentTaskService.setOwnerStateTx(tx, 'missing', 'missing', Date.now())
          : agentTaskService.reconcileOwnerStatesTx(tx, Date.now())
      )

      expect(jobScheduleService.getById(schedule.id)).toBeNull()
      expect(dbh.db.select().from(agentWorkspaceTable).all()).toMatchObject([{ id: 'workspace' }])
      expect(result).toEqual({ scheduleIds: [schedule.id], deletedSchedules: [schedule] })
    }
  )
})
