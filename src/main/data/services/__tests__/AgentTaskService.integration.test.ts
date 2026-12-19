import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { agentHandlers } from '@data/api/handlers/agents'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  agentTaskRunFactsFromJob,
  agentTaskRunOutcomeFromJob,
  agentTaskRunService
} from '@data/services/AgentTaskRunService'
import { agentTaskService, writeTaskSessionReuse } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { agentTaskJobHandler } from '@main/ai/agents/agentTaskJobHandler'
import { computeCatchUpAction } from '@main/core/job/runtime/catchUp'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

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

  function seedJob(taskId: string, id: string, values: Partial<typeof jobTable.$inferInsert> = {}): void {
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
        input: { agentId: 'owner', prompt: 'Run', timeoutMinutes: 2, reuseRevision: 0 },
        ...values
      })
      .run()
  }

  /** Bring audit records in line with the seeded job rows, as startup reconciliation does. */
  function reconcileRuns(): void {
    dbh.db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))
  }

  function settleRun(id: string): void {
    const job = jobService.getById(id)!
    dbh.db.transaction((tx) =>
      agentTaskRunService.recordOutcomeTx(tx, agentTaskRunFactsFromJob(job)!, agentTaskRunOutcomeFromJob(job))
    )
  }

  // A conversation shows its task's state only while that task is bound to it and still reuses it.
  it('lists only tasks that report to a bound conversation', async () => {
    seedAgent('owner')
    const bound = seedTask('bound', 'owner')
    const unbound = seedTask('unbound', 'owner')
    const reuseOff = seedTask('reuse off', 'owner')
    for (const id of [bound, unbound])
      jobScheduleService.update(id, { metadata: writeTaskSessionReuse({}, { enabled: true, revision: 0 }) })
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws', name: 'ws', type: 'system', path: '/tmp/ws', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values([
        {
          id: 'conv',
          type: 'conversation',
          agentId: 'owner',
          workspaceId: 'ws',
          name: 'c',
          orderKey: 'a0'
        },
        {
          id: 'old',
          type: 'conversation',
          agentId: 'owner',
          workspaceId: 'ws',
          name: 'o',
          orderKey: 'a1'
        }
      ])
      .run()
    dbh.db
      .insert(agentTaskConversationTable)
      .values([
        { taskId: bound, sessionId: 'conv', isBound: true, createdAt: 1, updatedAt: 1 },
        { taskId: reuseOff, sessionId: 'old', isBound: true, createdAt: 1, updatedAt: 1 }
      ])
      .run()

    await expect(agentHandlers['/agent-task-conversations'].GET({})).resolves.toEqual([
      expect.objectContaining({ id: bound, reuseSessionId: 'conv' })
    ])
  })

  // Background run sessions are hidden from session reads, so this is the only way to see a failed run's steps.
  it('reads full retained replies and compact tool calls in order for a failed run', async () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws', name: 'ws', type: 'system', path: '/tmp/ws', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'run-session',
        type: 'background',
        agentId: 'owner',
        workspaceId: 'ws',
        name: 'run',
        orderKey: 'a0'
      })
      .run()
    seedJob(taskId, 'run', {
      status: 'failed',
      finishedAt: Date.UTC(2026, 11, 10, 8),
      metadata: { sessionId: 'run-session', contextSource: 'fresh', contextReason: 'runtime-unsupported' }
    })
    seedJob(taskId, 'live', { status: 'running', startedAt: 2000, metadata: { sessionId: 'run-session' } })
    seedJob(taskId, 'gone', { metadata: {} })
    reconcileRuns()
    const save = (role: 'user' | 'assistant', parts: unknown[]) =>
      agentSessionMessageService.saveMessage({
        sessionId: 'run-session',
        message: { role, status: 'success', data: { parts } as never }
      })
    const reply = 'END-OF-REPLY'.padStart(671, 'x')
    const input = { query: 'q'.repeat(200) }
    save('user', [{ type: 'text', text: 'Run the audit' }])
    save('assistant', [
      { type: 'text', text: '  Checking dependencies.  ' },
      { type: 'tool-bash', toolCallId: 'a', state: 'output-available', input: { command: 'npm audit' }, output: '' }
    ])
    save('assistant', [
      { type: 'text', text: ' ' },
      { type: 'dynamic-tool', toolName: 'fetch', toolCallId: 'b', state: 'output-error', input, errorText: '403' },
      { type: 'text', text: reply }
    ])

    // Retention clears a settled run's process seven days after it finished; an active run has no date yet.
    await expect(agentHandlers['/agent-task-runs/:runId/process'].GET({ params: { runId: 'run' } })).resolves.toEqual({
      steps: [
        { kind: 'text', text: 'Checking dependencies.' },
        { kind: 'tool', name: 'bash', input: '{"command":"npm audit"}', failed: false },
        { kind: 'tool', name: 'fetch', input: JSON.stringify(input).slice(0, 159) + '…', failed: true },
        { kind: 'text', text: reply }
      ],
      clearsAt: '2026-12-17T08:00:00.000Z'
    })
    await expect(
      agentHandlers['/agent-task-runs/:runId/process'].GET({ params: { runId: 'live' } })
    ).resolves.toMatchObject({ clearsAt: null })
    await expect(
      agentHandlers['/agent-task-runs/:runId/process'].GET({ params: { runId: 'gone' } })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  // Catches a forked run's process listing the conversation history it inherited as its own steps.
  it("shows a forked run's steps after the history it inherited", async () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws', name: 'ws', type: 'system', path: '/tmp/ws', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'run-session',
        type: 'background',
        agentId: 'owner',
        workspaceId: 'ws',
        name: 'run',
        orderKey: 'a0'
      })
      .run()
    seedJob(taskId, 'run', { status: 'failed', metadata: { sessionId: 'run-session', contextSource: 'fork' } })
    reconcileRuns()
    const save = (role: 'user' | 'assistant', parts: unknown[]) =>
      agentSessionMessageService.saveMessage({
        sessionId: 'run-session',
        message: { role, status: 'success', data: { parts } as never }
      })
    // More history than one 200-message page, so reading must stop at the marker, not at the page end.
    for (let turn = 0; turn < 100; turn++) {
      save('user', [{ type: 'text', text: `Earlier question ${turn}` }])
      save('assistant', [{ type: 'text', text: `Earlier answer ${turn}` }])
    }
    save('user', [{ type: 'text', text: 'Another earlier question' }])
    save('assistant', [
      { type: 'text', text: 'Another earlier answer' },
      { type: 'data-agent-session-fork', data: { sourceSessionId: 'conversation' } }
    ])
    save('user', [{ type: 'text', text: 'Run the audit' }])
    save('assistant', [{ type: 'text', text: 'Checking dependencies.' }])

    await expect(
      agentHandlers['/agent-task-runs/:runId/process'].GET({ params: { runId: 'run' } })
    ).resolves.toMatchObject({ steps: [{ kind: 'text', text: 'Checking dependencies.' }] })
  })

  it('retains actual execution facts through queueing, cancellation request and terminal settlement', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    seedJob(taskId, 'run', { status: 'pending' })
    reconcileRuns()
    expect(agentTaskService.getTaskRun(taskId, 'run')).toMatchObject({
      status: 'queued',
      startedAt: null,
      finishedAt: null,
      cancelRequested: false,
      resultLocation: { kind: 'none' }
    })
    dbh.db
      .update(jobTable)
      .set({ status: 'running', startedAt: 2000, cancelRequested: true, cancelRequestedAt: 3000 })
      .where(eq(jobTable.id, 'run'))
      .run()
    dbh.db.transaction((tx) =>
      agentTaskRunService.recordStartedTx(tx, agentTaskRunFactsFromJob(jobService.getById('run')!)!, 2000)
    )
    expect(agentTaskService.getTaskRun(taskId, 'run')).toMatchObject({
      status: 'running',
      cancelRequested: true,
      startedAt: new Date(2000).toISOString(),
      finishedAt: null
    })
    expect(agentTaskService.getTaskLogs(taskId).logs[0].status).toBe('cancelled')
    dbh.db.update(jobTable).set({ status: 'cancelled', finishedAt: 4000 }).where(eq(jobTable.id, 'run')).run()
    settleRun('run')
    // A cancelled run ends when its stop was requested; job recovery may settle the row only a launch later.
    expect(agentTaskService.getTaskRun(taskId, 'run')).toMatchObject({
      status: 'cancelled',
      cancelRequested: false,
      finishedAt: new Date(3000).toISOString()
    })
  })

  // Catches a projection that drops the reason a run did not complete, shows queue-wait as duration,
  // or dates a missed record by the run before it.
  it('projects audit records into the desktop run log', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    seedJob(taskId, 'queued', { status: 'pending', scheduledAt: 1 })
    seedJob(taskId, 'in-flight', { status: 'running', startedAt: 1000, scheduledAt: 2 })
    seedJob(taskId, 'stopping', {
      status: 'running',
      startedAt: 1000,
      cancelRequested: true,
      cancelRequestedAt: 11_000,
      scheduledAt: 3
    })
    seedJob(taskId, 'stopping-unstarted', {
      status: 'pending',
      cancelRequested: true,
      cancelRequestedAt: 3000,
      scheduledAt: 4
    })
    seedJob(taskId, 'late-cancel', {
      startedAt: 1000,
      finishedAt: 5000,
      cancelRequested: true,
      output: { kind: 'executed' },
      scheduledAt: 5
    })
    // Startup recovery stamped the terminal transition a day later.
    seedJob(taskId, 'recovered-cancel', {
      status: 'cancelled',
      startedAt: 1000,
      cancelRequested: true,
      cancelRequestedAt: 9000,
      finishedAt: 86_400_000,
      scheduledAt: 6
    })
    seedJob(taskId, 'failed', {
      status: 'failed',
      startedAt: 1000,
      finishedAt: 2000,
      error: { code: 'X', message: 'boom', retryable: false },
      scheduledAt: 7
    })
    seedJob(taskId, 'interrupted', {
      status: 'failed',
      startedAt: 1000,
      finishedAt: 2000,
      metadata: { taskResultStatus: 'interrupted' },
      error: { code: 'X', message: 'Task interrupted', retryable: false },
      scheduledAt: 8
    })
    reconcileRuns()
    const missedId = dbh.db.transaction((tx) =>
      agentTaskRunService.recordMissedTx(tx, {
        taskId,
        agentId: 'owner',
        missedCount: 3,
        lastFireAt: 40_000,
        detectedAt: 50_000
      })
    )

    const byId = new Map(agentTaskService.getTaskLogs(taskId).logs.map((log) => [log.id, log]))
    expect(byId.get('queued')).toMatchObject({ status: 'running', durationMs: null, trigger: 'schedule' })
    expect(byId.get('in-flight')).toMatchObject({ status: 'running', durationMs: null })
    expect(byId.get('stopping')).toMatchObject({ status: 'cancelled', durationMs: 10_000 })
    expect(byId.get('stopping-unstarted')).toMatchObject({ status: 'cancelled', durationMs: null })
    expect(byId.get('late-cancel')).toMatchObject({ status: 'completed', durationMs: 4000 })
    expect(byId.get('recovered-cancel')).toMatchObject({ status: 'cancelled', durationMs: 8000 })
    expect(byId.get('failed')).toMatchObject({ status: 'failed', error: 'boom', result: null })
    expect(byId.get('interrupted')).toMatchObject({ status: 'interrupted', error: 'Task interrupted' })
    expect(byId.get(missedId)).toMatchObject({
      status: 'missed',
      trigger: 'missed',
      reasonCode: 'app-not-running',
      missedCount: 3,
      startedAt: new Date(50_000).toISOString(),
      durationMs: null
    })
  })

  it.each([
    ['restart on day 4', 29, 14],
    ['schedule edit to eight days', 25.5, 10]
  ] as const)('keeps one recent miss and both historical misses after a %s', async (_scenario, elapsed, first) => {
    const day = 86_400_000
    const now = Date.now()
    const createdAt = now - elapsed * day
    seedAgent('owner')
    const taskId = seedTask('ten-day', 'owner')
    jobScheduleService.update(taskId, { trigger: { kind: 'interval', ms: 10 * day } })
    // Restarting on day 4 moves the first automatic fire to day 14 without changing creation time.
    dbh.db
      .update(jobScheduleTable)
      .set({ createdAt, nextRun: createdAt + first * day })
      .where(eq(jobScheduleTable.id, taskId))
      .run()
    const schedule = jobScheduleService.getById(taskId)!
    const { missEvent } = computeCatchUpAction(schedule, agentTaskJobHandler, now)
    expect(missEvent).toMatchObject({ missedCount: 2, lastFireAt: null })
    await agentTaskJobHandler.onMissed!(missEvent!)
    if (first === 10) {
      expect(agentTaskService.getTaskDetail(taskId)?.recentOutcomes.missed).toBe(1)
      jobScheduleService.update(taskId, { trigger: { kind: 'interval', ms: 8 * day } })
    } else {
      jobScheduleService.setNextRun(taskId, now + 10 * day)
    }

    const detection = { status: 'missed', missedCount: 2 }
    expect(agentTaskService.listAllRuns({ taskId, limit: 50 }).runs).toMatchObject([detection])
    expect(agentTaskService.getTaskLogs(taskId).logs).toMatchObject([detection])
    const detail = await agentHandlers['/agent-tasks/:taskId'].GET({ params: { taskId } })
    expect(detail).toMatchObject({ recentOutcomes: { missed: 1 } })
  })

  it.each([
    [28, 0],
    [25, 1]
  ])('limits task detail to recent misses but keeps both in history after %i days offline', async (days, missed) => {
    const day = 86_400_000
    const now = Date.now()
    seedAgent('owner')
    const taskId = seedTask('ten-day', 'owner')
    jobScheduleService.update(taskId, { trigger: { kind: 'interval', ms: 10 * day } })
    const id = dbh.db.transaction((tx) =>
      agentTaskRunService.recordMissedTx(tx, {
        taskId,
        agentId: 'owner',
        missedCount: 2,
        lastFireAt: now - days * day,
        firstMissedAt: now - (days - 10) * day,
        missedTrigger: { kind: 'interval', ms: 10 * day },
        detectedAt: now
      })
    )

    const detection = { id, status: 'missed', missedCount: 2 }
    expect(agentTaskService.listAllRuns({ taskId, limit: 50 }).runs).toMatchObject([detection])
    expect(agentTaskService.getTaskLogs(taskId).logs).toMatchObject([detection])
    const detail = await agentHandlers['/agent-tasks/:taskId'].GET({ params: { taskId } })
    expect(detail).toMatchObject({ recentOutcomes: { missed } })
    expect(agentTaskService.getTaskDetail(taskId)?.recentOutcomes.missed).toBe(missed)
  })

  // Catches a missed fire reaching remote clients, whose published schema has no status for it.
  it('keeps missed fires out of the remote run list but in the desktop log', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    seedJob(taskId, 'ran', { finishedAt: 2000, output: { kind: 'executed' } })
    reconcileRuns()
    const missedId = dbh.db.transaction((tx) =>
      agentTaskRunService.recordMissedTx(tx, {
        taskId,
        agentId: 'owner',
        missedCount: 1,
        lastFireAt: 4000,
        detectedAt: 5000
      })
    )

    expect(agentTaskService.getTaskLogs(taskId)).toMatchObject({ total: 2, logs: [{ id: missedId }, { id: 'ran' }] })
    expect(agentTaskService.listTaskRuns(taskId, { limit: 10 })).toMatchObject({ total: 1, runs: [{ id: 'ran' }] })
    expect(() => agentTaskService.getTaskRun(taskId, missedId)).toThrow()
  })

  it('orders equal-time run pages by identity and enforces task ownership and job type', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    const otherTask = seedTask('other', 'owner')
    for (const id of ['a', 'c', 'b']) seedJob(taskId, id, { output: { kind: 'skipped' }, finishedAt: 2000 })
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
    reconcileRuns()
    expect(agentTaskService.listTaskRuns(taskId, { limit: 2 })).toMatchObject({
      total: 3,
      runs: [{ id: 'c', status: 'skipped', startedAt: null }, { id: 'b' }]
    })
    expect(agentTaskService.listTaskRuns(taskId, { limit: 2, offset: 2 }).runs.map((run) => run.id)).toEqual(['a'])
    expect(() => agentTaskService.getTaskRun(otherTask, 'a')).toThrow()
    expect(() => agentTaskService.getTaskRun(taskId, 'foreign')).toThrow()
    dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, 'owner')).run()
    expect(() => agentTaskService.listTaskRuns(taskId, { limit: 2 })).toThrow()
    expect(() => agentTaskService.getTaskRun(taskId, 'a')).toThrow()
  })

  // Catches a run offering a report conversation that is archived, which the user cannot open from it.
  it('links a run to its report conversation only while that conversation is not archived', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    seedJob(taskId, 'reported')
    reconcileRuns()
    const report = agentSessionService.create({ agentId: 'owner', name: 'report', workspace: { type: 'system' } })
    const other = agentSessionService.create({ agentId: 'owner', name: 'other', workspace: { type: 'system' } })
    dbh.db
      .update(agentTaskRunTable)
      .set({ report: 'relayed', reportSessionId: report.id })
      .where(eq(agentTaskRunTable.id, 'reported'))
      .run()
    const linked = () => [
      agentTaskService.getTaskLogs(taskId).logs[0].reportSessionId,
      agentTaskService.listAllRuns({ limit: 10 }).runs[0].reportSessionId
    ]
    const refreshedRuns = () =>
      notifyDataApiDataChangeMock.mock.calls
        .flatMap(([effects]) => effects)
        .filter((effect) => effect.endpoint === '/agent-task-runs' || effect.endpoint.endsWith('/logs'))
    expect(linked()).toEqual([report.id, report.id])

    notifyDataApiDataChangeMock.mockClear()
    agentSessionService.deleteWithImpact(other.id)
    expect(refreshedRuns()).toEqual([])

    agentSessionService.deleteWithImpact(report.id)
    expect(linked()).toEqual([null, null])
    expect(refreshedRuns()).toHaveLength(2)

    notifyDataApiDataChangeMock.mockClear()
    agentSessionService.restore(report.id)
    expect(linked()).toEqual([report.id, report.id])
    expect(refreshedRuns()).toHaveLength(2)
  })

  // Catches ON DELETE SET NULL erasing reportSessionId before post-commit notifyReadModelChange checks it.
  it('refreshes run lists when a report conversation is physically deleted with its workspace', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    seedJob(taskId, 'reported')
    reconcileRuns()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-report', type: 'user', name: 'Workspace', path: '/tmp/report-workspace', orderKey: 'a0' })
      .run()
    const report = agentSessionService.create({
      agentId: 'owner',
      name: 'report',
      workspace: { type: 'user', workspaceId: 'ws-report' }
    })
    dbh.db
      .update(agentTaskRunTable)
      .set({ report: 'relayed', reportSessionId: report.id })
      .where(eq(agentTaskRunTable.id, 'reported'))
      .run()

    notifyDataApiDataChangeMock.mockClear()
    agentSessionService.deleteWorkspaceCascade('ws-report')

    expect(agentTaskService.getTaskLogs(taskId).logs[0].reportSessionId).toBeNull()
    expect(agentTaskService.listAllRuns({ limit: 10 }).runs[0].reportSessionId).toBeNull()
    expect(
      notifyDataApiDataChangeMock.mock.calls
        .flatMap(([effects]) => effects)
        .filter((effect) => effect.endpoint === '/agent-task-runs' || effect.endpoint.endsWith('/logs'))
    ).toEqual([
      { endpoint: '/agent-task-runs', kind: 'projection' },
      { endpoint: '/agents/:agentId/tasks/:taskId/logs', kind: 'projection' }
    ])
  })

  // Catches retained sessions failing an in-flight scheduled run relay without publishing a run refresh.
  it('refreshes run lists when deleting an Agent fails a pending scheduled run report', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    seedJob(taskId, 'run-pending')
    reconcileRuns()
    const runSession = agentSessionService.create(
      { agentId: 'owner', name: 'Run session', workspace: { type: 'system' } },
      'background',
      taskId
    )
    const scheduledRun = {
      taskId,
      taskName: 'task',
      runId: 'run-pending',
      firedAt: new Date(1000).toISOString()
    }
    agentSessionMessageService.createSessionWithDelivery({
      senderAgentId: 'owner',
      senderSessionId: runSession.id,
      sessionName: 'task · 1970-01-01 08:00',
      workspace: { type: 'system' },
      parts: [createScheduledRunReportPart({ ...scheduledRun, report: 'PR ready' })],
      replyPolicy: 'none',
      scheduledRun
    })

    notifyDataApiDataChangeMock.mockClear()
    agentService.deleteAgent('owner', { deleteSessions: false })

    expect(agentTaskRunService.getById('run-pending')?.report).toBe('relay-failed')
    expect(notifyDataApiDataChangeMock.mock.calls.flatMap(([effects]) => effects)).toEqual(
      expect.arrayContaining([
        { endpoint: '/agent-task-runs', kind: 'projection', entityIds: ['run-pending'] },
        {
          endpoint: '/agents/:agentId/tasks/:taskId/logs',
          kind: 'projection',
          routeParams: { taskId },
          entityIds: ['run-pending']
        }
      ])
    )
  })

  // Catches an earlier version's run, which ran in a conversation, offering a process view of that
  // conversation's whole history and a retention date that never applies to it.
  it('opens the conversation an earlier version ran a run in, not a process view', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    const conversation = agentSessionService.create({ agentId: 'owner', name: 'chat', workspace: { type: 'system' } })
    seedJob(taskId, 'legacy', { finishedAt: 2000, metadata: { sessionId: conversation.id } })
    reconcileRuns()
    const shown = () => {
      const [log] = agentTaskService.getTaskLogs(taskId).logs
      return { sessionId: log.sessionId, reportSessionId: log.reportSessionId }
    }

    expect(shown()).toEqual({ sessionId: null, reportSessionId: conversation.id })
    expect(() => agentTaskService.getRunProcess('legacy')).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))

    notifyDataApiDataChangeMock.mockClear()
    agentSessionService.deleteWithImpact(conversation.id)
    expect(shown()).toEqual({ sessionId: null, reportSessionId: null })
    expect(notifyDataApiDataChangeMock.mock.calls.flatMap(([effects]) => effects)).toContainEqual(
      expect.objectContaining({ endpoint: '/agent-task-runs' })
    )
  })

  it('shows a skipped run as skipped in the desktop summary and history', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    seedJob(taskId, 'skipped', { finishedAt: 2000, output: { kind: 'skipped', result: 'Skipped (session busy)' } })
    reconcileRuns()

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
    for (let i = 0; i < 105; i++) seedJob(taskId, `run-${i}`, { scheduledAt: i, createdAt: i })
    seedJob(other, 'other-run')
    reconcileRuns()
    const page = agentTaskService.getTaskLogs(taskId, { limit: 50, offset: 100 })
    expect(page.total).toBe(105)
    expect(page.logs.map((log) => log.id)).toEqual(['run-4', 'run-3', 'run-2', 'run-1', 'run-0'])
  })

  it('opens the conversation an earlier version ran a run in, not a process view', () => {
    seedAgent('owner')
    const taskId = seedTask('task', 'owner')
    const conversation = agentSessionService.create({ agentId: 'owner', name: 'old', workspace: { type: 'system' } })
    seedJob(taskId, 'legacy', { metadata: { sessionId: conversation.id } })
    reconcileRuns()
    const run = () => agentTaskService.listAllRuns({ limit: 10 }).runs[0]
    const logs = () => agentTaskService.getTaskLogs(taskId).logs[0]
    const refreshed = () =>
      notifyDataApiDataChangeMock.mock.calls
        .flatMap(([effects]) => effects)
        .filter((effect) => effect.endpoint === '/agent-task-runs' || effect.endpoint.endsWith('/logs'))

    expect(() => agentTaskService.getRunProcess('legacy')).toThrow()
    expect(run()).toMatchObject({ sessionId: null, reportSessionId: conversation.id })
    expect(logs()).toMatchObject({ sessionId: null, reportSessionId: conversation.id })

    notifyDataApiDataChangeMock.mockClear()
    agentSessionService.deleteWithImpact(conversation.id)
    expect(refreshed().length).toBeGreaterThan(0)
    expect(run().reportSessionId).toBeNull()

    notifyDataApiDataChangeMock.mockClear()
    agentSessionService.restore(conversation.id)
    expect(refreshed().length).toBeGreaterThan(0)
    expect(run().reportSessionId).toBe(conversation.id)
  })

  it('sorts active tasks by earliest nextRun across pages when sortBy is nextRun', async () => {
    seedAgent('owner')
    const base = Date.now()
    for (let i = 0; i < 55; i++) {
      const id = seedTask(`created-${i}`, 'owner')
      dbh.db
        .update(jobScheduleTable)
        .set({ createdAt: base + i, nextRun: base + 100_000 + i * 1000 })
        .where(eq(jobScheduleTable.id, id))
        .run()
    }
    const earliestOnSecondPage = seedTask('earliest-oldest-created', 'owner')
    dbh.db
      .update(jobScheduleTable)
      .set({ createdAt: base - 10_000, nextRun: base + 1000 })
      .where(eq(jobScheduleTable.id, earliestOnSecondPage))
      .run()

    const upcoming = await agentHandlers['/agent-tasks'].GET({
      query: { status: 'active', sortBy: 'nextRun', limit: 3 }
    })
    expect('items' in upcoming && upcoming.items.map((task) => task.id)[0]).toBe(earliestOnSecondPage)
    expect('items' in upcoming && upcoming.items).toHaveLength(3)
  })

  // Catches listBoundTasks() scanning all schedules/channels even when no task is bound to any conversation.
  it('short-circuits listBoundTasks when no task is bound and returns only bound tasks when one is', () => {
    seedAgent('owner')
    seedTask('unbound', 'owner')
    const boundTaskId = seedTask('bound', 'owner')
    const session = agentSessionService.create({ agentId: 'owner', name: 'bound', workspace: { type: 'system' } })

    const listAllSpy = vi.spyOn(jobScheduleService, 'listAll')
    try {
      expect(agentTaskService.listBoundTasks()).toEqual([])
      expect(listAllSpy).not.toHaveBeenCalled()

      jobScheduleService.update(boundTaskId, { metadata: writeTaskSessionReuse({}, { enabled: true, revision: 0 }) })
      dbh.db
        .insert(agentTaskConversationTable)
        .values({ taskId: boundTaskId, sessionId: session.id, isBound: true, createdAt: 1, updatedAt: 1 })
        .run()

      expect(agentTaskService.listBoundTasks()).toEqual([
        expect.objectContaining({ id: boundTaskId, reuseSessionId: session.id })
      ])
    } finally {
      listAllSpy.mockRestore()
    }
  })
})

describe('AgentTaskService ownership mutation contract', () => {
  const dbh = setupTestDatabase()

  it.each(['targeted', 'reconciliation'] as const)(
    '%s deletes the schedules of a missing owner without deleting their workspace',
    (mode) => {
      dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: 'workspace', type: 'user', name: 'Workspace', path: '/tmp/task-workspace', orderKey: 'a0' })
        .run()
      const schedule = jobScheduleService.create({
        type: 'agent.task',
        name: 'task_missing',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {
          agentId: 'missing',
          prompt: 'Run task',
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
      expect(result).toEqual({ scheduleIds: [schedule.id] })
    }
  )
})
