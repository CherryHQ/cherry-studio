/**
 * AC16: a database written by the release before the background-runs migrations keeps its task
 * conversations, and the jobs it queued run under the new rules after the upgrade.
 *
 * The other tables are seeded with today's schema objects, except the reuse flag that `agent_task_conversation` replaced.
 */
import { resolve } from 'node:path'

import {
  insertAgentSessionMessages,
  linkSessionMessageChain,
  seedSessionRoot,
  setupTestDatabase
} from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import type { DbType } from '@data/db/types'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentTaskService } from '@data/services/AgentTaskService'
import type { JobContext } from '@main/core/job/types'

import { type AgentTaskInput, runAgentTask } from '../runAgentTask'

const mocks = vi.hoisted(() => ({
  forkPoint: vi.fn(),
  forkSession: vi.fn(),
  startRun: vi.fn(),
  accept: vi.fn(),
  acceptWithNewSession: vi.fn()
}))

vi.mock('@main/ai/agentSession/fork', () => ({ findTaskRunForkPoint: mocks.forkPoint }))
vi.mock('@main/ai/streamManager/api/startAgentSessionRun', () => ({ startAgentSessionRun: mocks.startRun }))

const AGENT_ID = 'agent-1'
const OLD_INPUT = { agentId: AGENT_ID, prompt: 'Check the inbox', timeoutMinutes: 5, reuseRevision: 2 }

/** Rows as the previous release left them: an existing-session task and a new-session task with history. */
function seedPreviousRelease(db: DbType) {
  db.insert(userProviderTable)
    .values({ providerId: 'provider', name: 'Provider', isEnabled: true, orderKey: 'a0' })
    .run()
  db.insert(userModelTable)
    .values({
      id: 'provider::model',
      providerId: 'provider',
      modelId: 'model',
      name: 'Model',
      capabilities: ['function-call'],
      supportsStreaming: true,
      isEnabled: true,
      orderKey: 'a0'
    })
    .run()
  db.insert(agentTable)
    .values({
      id: AGENT_ID,
      type: 'claude-code',
      model: 'provider::model',
      name: 'Agent',
      instructions: '',
      orderKey: 'a0'
    })
    .run()
  // Table columns may lag behind the latest schema before migrations run.
  db.run(sql`
    INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
    VALUES
      ('ws-bound', 'Bound', '/tmp/system/bound', 'system', 'a0', 1, 1),
      ('ws-per-run', 'Per run', '/tmp/system/per-run', 'system', 'a1', 1, 1)
  `)
  db.insert(jobScheduleTable)
    .values([
      {
        id: 'task-reuse',
        type: 'agent.task',
        name: 'Inbox check',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: OLD_INPUT,
        catchUpPolicy: { kind: 'skip-missed' },
        metadata: { reuse: { enabled: true, revision: 2 } }
      },
      {
        id: 'task-fresh',
        type: 'agent.task',
        name: 'Digest',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: { ...OLD_INPUT, prompt: 'Write the digest', reuseRevision: 0 },
        catchUpPolicy: { kind: 'skip-missed' }
      }
    ])
    .run()
  // Pre-0058 agent_session lacks later columns such as completed_at.
  db.run(sql`
    INSERT INTO agent_session (id, agent_id, workspace_id, name, task_id, order_key, is_task_reuse_target, created_at, updated_at, last_activity_at)
    VALUES
      ('bound', ${AGENT_ID}, 'ws-bound', 'Inbox check', 'task-reuse', 'a0', 1, 1, 1, 1),
      ('per-run', ${AGENT_ID}, 'ws-per-run', 'Digest', 'task-fresh', 'a1', 0, 1, 1, 1)
  `)
  for (const sessionId of ['bound', 'per-run']) {
    insertAgentSessionMessages(db, {
      parentId: seedSessionRoot(db, sessionId),
      id: `${sessionId}-reply`,
      sessionId,
      role: 'assistant',
      data: { parts: [{ type: 'text', text: `${sessionId} result` }] },
      status: 'success'
    })
    // The previous release reads a conversation along its selected branch.
    linkSessionMessageChain(db, sessionId, [`${sessionId}-reply`])
  }
  db.insert(jobTable)
    .values([
      {
        id: 'old-run',
        type: 'agent.task',
        status: 'completed',
        queue: `agent:${AGENT_ID}`,
        scheduleId: 'task-fresh',
        scheduledAt: 1000,
        input: { ...OLD_INPUT, reuseRevision: 0 },
        metadata: { sessionId: 'per-run' }
      },
      ...(['task-reuse', 'task-fresh'] as const).map((scheduleId) => ({
        id: `queued-${scheduleId}`,
        type: 'agent.task',
        status: 'pending' as const,
        queue: `agent:${AGENT_ID}`,
        scheduleId,
        scheduledAt: 2000,
        input: scheduleId === 'task-reuse' ? OLD_INPUT : { ...OLD_INPUT, prompt: 'Write the digest', reuseRevision: 0 }
      }))
    ])
    .run()
}

function upgrade(db: DbType) {
  applyMigrations(db, resolve('migrations/sqlite-drizzle'))
  // Startup reconciliation backfills the audit from the jobs that survived.
  db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))
}

/** The texts a conversation shows, read the way the app reads it. */
function shownTexts(sessionId: string) {
  return agentSessionMessageService
    .listSessionMessages(sessionId)
    .items.flatMap((message) => message.data.parts ?? [])
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
}

function messageIds(db: DbType, sessionId: string) {
  return db
    .select({ id: agentSessionMessageTable.id })
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.sessionId, sessionId))
    .all()
    .map((row) => row.id)
    .sort()
}

describe('upgrading task conversations (AC16)', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0058_agent_task_run' })

  it('keeps the bound conversation bound and lists historical per-run conversations as links of their task', () => {
    seedPreviousRelease(dbh.db)
    const perRunBefore = dbh.sqlite
      .prepare<[], Record<string, unknown>>("SELECT * FROM agent_session WHERE id = 'per-run'")
      .get()
    const perRunMessages = messageIds(dbh.db, 'per-run')

    upgrade(dbh.db)

    expect(agentSessionService.getByTaskScheduleId('task-reuse')?.id).toBe('bound')
    expect(agentTaskService.listBoundTasks().map((task) => [task.id, task.reuseSessionId])).toEqual([
      ['task-reuse', 'bound']
    ])
    const expectedPerRun: Record<string, unknown> = { ...perRunBefore, task_id: null, completed_at: null }
    delete expectedPerRun.is_task_reuse_target
    expect(dbh.sqlite.prepare("SELECT * FROM agent_session WHERE id = 'per-run'").get()).toEqual(expectedPerRun)
    expect(messageIds(dbh.db, 'per-run')).toEqual(perRunMessages)
    // Catches an upgrade that keeps the rows but leaves a conversation showing none of them.
    expect(shownTexts('per-run')).toEqual(['per-run result'])
    expect(shownTexts('bound')).toEqual(['bound result'])
    expect(agentSessionService.getById('per-run').name).toBe('Digest')
    expect(
      agentSessionService
        .listByCursor({})
        .items.map((session) => session.id)
        .sort()
    ).toEqual(['bound', 'per-run'])
    expect(agentSessionService.listByCursor({ taskId: 'task-fresh' }).items.map((session) => session.id)).toEqual([
      'per-run'
    ])
  })
})

describe('running jobs queued before the upgrade (AC16)', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0058_agent_task_run' })

  function contextFor(jobId: string): JobContext<AgentTaskInput> {
    const job = dbh.db.select().from(jobTable).where(eq(jobTable.id, jobId)).get()!
    return {
      jobId,
      input: job.input as AgentTaskInput,
      signal: new AbortController().signal,
      patchMetadata: vi.fn(async () => {})
    } as unknown as JobContext<AgentTaskInput>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    MockApplicationUtils.setService('AgentSessionRuntimeService', { forkSession: mocks.forkSession })
    MockApplicationUtils.setService('AgentJobsService', { bindTaskSessionReuse: vi.fn(), discardRunSession: vi.fn() })
    MockApplicationUtils.setService('AgentSessionDeliveryService', {
      accept: mocks.accept,
      acceptWithNewSession: mocks.acceptWithNewSession
    })
    MockApplicationUtils.setService('AiStreamManager', { removeListener: vi.fn(), abort: vi.fn() })
    mocks.forkSession.mockImplementation(
      async () =>
        agentSessionService.create(
          { agentId: AGENT_ID, name: 'Inbox check', workspace: { type: 'shared', workspaceId: 'ws-bound' } },
          'background',
          'task-reuse'
        ).id
    )
    mocks.startRun.mockImplementation(async ({ listeners }) => {
      const text = JSON.stringify({ summary: 'Checked', report: 'Two new messages' })
      queueMicrotask(() =>
        listeners[0].onDone({
          status: 'success',
          finalMessage: { id: 'final', role: 'assistant', parts: [{ type: 'text', text }] }
        })
      )
      return { mode: 'started' }
    })
  })

  it('runs an existing-session job in a fork of the bound conversation and a new-session job on its own', async () => {
    seedPreviousRelease(dbh.db)
    upgrade(dbh.db)
    mocks.forkPoint.mockReturnValue({ messageId: 'bound-reply' })
    const boundMessages = messageIds(dbh.db, 'bound')

    await expect(runAgentTask(contextFor('queued-task-reuse'))).resolves.toMatchObject({ kind: 'executed' })

    const reuseRunId = mocks.startRun.mock.calls[0][0].sessionId
    expect(mocks.forkSession).toHaveBeenCalledWith(
      'bound',
      'bound-reply',
      {
        taskId: 'task-reuse',
        name: 'Inbox check'
      },
      expect.any(AbortSignal)
    )
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, reuseRunId)).get()).toMatchObject({
      type: 'background',
      taskId: 'task-reuse'
    })
    expect(messageIds(dbh.db, 'bound')).toEqual(boundMessages)
    expect(mocks.accept).toHaveBeenCalledWith(
      expect.objectContaining({
        receiverSessionId: 'bound',
        senderSessionId: reuseRunId,
        parts: [expect.objectContaining({ data: expect.objectContaining({ report: 'Two new messages' }) })]
      })
    )
    expect(
      dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.id, 'queued-task-reuse')).get()
    ).toMatchObject({ runSessionId: reuseRunId, contextSource: 'fork' })

    mocks.forkPoint.mockClear()
    await expect(runAgentTask(contextFor('queued-task-fresh'))).resolves.toMatchObject({ kind: 'executed' })

    const freshRunId = mocks.startRun.mock.calls[1][0].sessionId
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, freshRunId)).get()).toMatchObject({
      type: 'background',
      taskId: 'task-fresh'
    })
    expect(mocks.forkPoint).not.toHaveBeenCalled()
    expect(mocks.acceptWithNewSession).toHaveBeenCalledWith(
      expect.objectContaining({
        senderSessionId: freshRunId,
        parts: [expect.objectContaining({ data: expect.objectContaining({ report: 'Two new messages' }) })]
      })
    )
  })
})
