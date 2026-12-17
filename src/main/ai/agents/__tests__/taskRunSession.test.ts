import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { jobScheduleService } from '@data/services/JobScheduleService'

const mocks = vi.hoisted(() => ({
  forkPoint: vi.fn(),
  forkSession: vi.fn(),
  bindTaskSessionReuse: vi.fn(() => true)
}))

vi.mock('@main/ai/agentSession/fork', () => ({ findTaskRunForkPoint: mocks.forkPoint }))

import { openTaskRunSession } from '../taskRunSession'

// AC1–AC3: every run gets its own background session; an existing-session run forks or declares a fresh start.
describe('openTaskRunSession', () => {
  const dbh = setupTestDatabase()
  let taskId: string
  const agent = { id: 'agent-1', type: 'pi-durable' as const }

  function row(sessionId: string) {
    return dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).get()!
  }

  function seedBoundConversation() {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'provider', name: 'Provider', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'provider::bound-model',
        providerId: 'provider',
        modelId: 'bound-model',
        name: 'Model',
        capabilities: ['function-call'],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-bound', name: 'Bound', path: '/tmp/system/bound', type: 'system', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceEnvironmentTable)
      .values({
        id: 'env-bound',
        workspaceId: 'ws-bound',
        name: 'Env',
        path: '/tmp/env/bound',
        pluginId: 'plugin',
        provisionerId: 'provisioner'
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'bound',
        agentId: agent.id,
        workspaceId: 'ws-bound',
        environmentId: 'env-bound',
        model: 'provider::bound-model',
        name: 'Digest',
        orderKey: 'a0'
      })
      .run()
    dbh.db.transaction((tx) => agentTaskConversationService.bindTx(tx, taskId, 'bound'))
  }

  function open(reuse: boolean, signal = new AbortController().signal) {
    return openTaskRunSession({
      agent,
      scheduleId: taskId,
      name: 'Digest',
      workspace: { type: 'system' },
      reuseBinding: reuse ? { scheduleId: taskId, reuseRevision: 0 } : null,
      signal
    })
  }

  beforeEach(() => {
    mocks.forkPoint.mockReset()
    mocks.forkSession.mockReset()
    mocks.bindTaskSessionReuse.mockClear()
    MockApplicationUtils.setService('AgentSessionRuntimeService', { forkSession: mocks.forkSession })
    MockApplicationUtils.setService('AgentJobsService', { bindTaskSessionReuse: mocks.bindTaskSessionReuse })
    dbh.db
      .insert(agentTable)
      .values({ id: agent.id, type: agent.type, name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
    taskId = jobScheduleService.create({
      type: 'agent.task',
      name: 'Digest',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    }).id
  })

  it('runs a new-session task in a background session with its own workspace and no context source', async () => {
    const { session, context, boundSessionId } = await open(false)

    expect(context).toBeNull()
    expect(boundSessionId).toBeNull()
    expect(row(session.id)).toMatchObject({ type: 'background', taskId })
    expect(session.workspace.type).toBe('system')
    expect(mocks.forkPoint).not.toHaveBeenCalled()
  })

  it('runs a fork of the bound conversation when it has a forkable reply', async () => {
    seedBoundConversation()
    mocks.forkPoint.mockReturnValue({ messageId: 'reply-7' })
    const forked = agentSessionService.create(
      { agentId: agent.id, name: 'Digest', workspace: { type: 'shared', workspaceId: 'ws-bound' } },
      'background',
      taskId
    )
    mocks.forkSession.mockResolvedValue(forked.id)

    const controller = new AbortController()
    const { session, context, boundSessionId } = await open(true, controller.signal)

    expect(boundSessionId).toBe('bound')
    expect(mocks.forkPoint).toHaveBeenCalledWith('bound', 'pi-durable')
    expect(mocks.forkSession).toHaveBeenCalledWith('bound', 'reply-7', { taskId, name: 'Digest' }, controller.signal)
    expect(context).toEqual({ source: 'fork' })
    expect(session.id).toBe(forked.id)
  })

  it.each([
    { reason: 'runtime-unsupported', forkPoint: { reason: 'runtime-unsupported' }, forkFails: false },
    { reason: 'no-forkable-reply', forkPoint: { reason: 'no-forkable-reply' }, forkFails: false },
    { reason: 'fork-failed', forkPoint: { messageId: 'reply-7' }, forkFails: true }
  ])(
    'starts fresh in the bound workspace and environment and declares why: $reason',
    async ({ reason, forkPoint, forkFails }) => {
      seedBoundConversation()
      mocks.forkPoint.mockReturnValue(forkPoint)
      if (forkFails) mocks.forkSession.mockRejectedValue(new Error('native fork failed'))

      const { session, context, boundSessionId } = await open(true)

      expect(context).toEqual({ source: 'fresh', reason })
      expect(boundSessionId).toBe('bound')
      expect(session.id).not.toBe('bound')
      expect(row(session.id)).toMatchObject({
        type: 'background',
        taskId,
        workspaceId: 'ws-bound',
        environmentId: 'env-bound',
        model: 'provider::bound-model'
      })
      expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(1)
      expect(agentSessionService.getByTaskScheduleId(taskId)?.id).toBe('bound')
    }
  )

  // Catches a cancelled run whose failed fork still opens a fresh session that nothing runs in.
  it('opens no fresh session when the fork fails because the run was cancelled', async () => {
    seedBoundConversation()
    mocks.forkPoint.mockReturnValue({ messageId: 'reply-7' })
    const controller = new AbortController()
    mocks.forkSession.mockImplementation(async () => {
      controller.abort(new Error('run cancelled'))
      throw new Error('fork cancelled')
    })

    await expect(open(true, controller.signal)).rejects.toThrow('run cancelled')

    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .map((session) => session.id)
    ).toEqual(['bound'])
  })

  it('binds a new conversation when the bound one is gone, then starts fresh from it', async () => {
    mocks.forkPoint.mockReturnValue({ reason: 'no-forkable-reply' })

    const { session, context, boundSessionId } = await open(true)

    const [bound] = mocks.bindTaskSessionReuse.mock.calls.map(
      (call) => (call as unknown as [{ sessionId: string; scheduleId: string }])[0]
    )
    expect(boundSessionId).toBe(bound.sessionId)
    expect(bound.scheduleId).toBe(taskId)
    expect(row(bound.sessionId)).toMatchObject({ type: 'conversation', taskId: null })
    expect(context).toEqual({ source: 'fresh', reason: 'no-forkable-reply' })
    expect(row(session.id)).toMatchObject({ type: 'background', workspaceId: row(bound.sessionId).workspaceId })
  })
})
