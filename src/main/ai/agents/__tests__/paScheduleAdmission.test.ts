import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunService as runs } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

import { coordinatorService } from '../../agentSession/CoordinatorService'
import { eligibleScheduledRunTx, handoffRun, readScheduledTurnTx } from '../paScheduleAdmission'
import { verifyPaPlanTx } from '../paSchedulePolicy'

vi.mock('../paScheduleAvailability', () => ({ isPaSchedulingEnabled: () => true }))
vi.mock('../paSchedulePolicy', () => ({ verifyPaPlanTx: vi.fn() }))

// The one-shot must belong to this process or admission correctly expires it.
const readyAt = Date.now()
const plan: PaPlan = {
  revision: 1,
  operationKey: 'create-schedule',
  intentDigest: 'digest',
  originSessionId: 'coordinator',
  originSourceRef: 'original-request',
  targetAuthoritySessionId: 'coordinator',
  owner: 'global',
  ownerSessionId: 'coordinator',
  reportSessionId: 'coordinator',
  execution: 'work',
  targetSessionId: 'existing-session',
  targetAgentId: 'worker',
  targetBranch: 'selected-branch',
  awareness: 'lookup',
  delivery: 'silent',
  instruction: 'Read current results',
  sources: [],
  timezone: 'Asia/Shanghai',
  observeOnCreate: false
}
const target = plan.targetSessionId!
const pendingUser = vi.fn(() => false)

describe('managed schedule admission', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.mocked(verifyPaPlanTx).mockReturnValue(true)
    pendingUser.mockReturnValue(false)
    const workspaceId = agentWorkspaceService.findOrCreateByPath('/tmp/pa-existing-work').id
    dbh.db
      .insert(agentTable)
      .values({ id: 'worker', type: 'pi-durable', name: 'Executor', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: target, workspaceId, agentId: 'worker', name: 'Existing report', orderKey: 'a0' })
      .run()
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      hasPendingCoordinatorInput: () => false
    })
    MockApplicationUtils.setService('AiStreamManager', { hasPendingSessionUser: pendingUser })
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    vi.clearAllMocks()
  })

  function seedRun(id: string, scheduleId?: string, createdAt = readyAt) {
    return application.get('DbService').withWriteTx((tx) => {
      const taskId =
        scheduleId ??
        jobScheduleService.createTx(tx, {
          type: 'agent.task',
          name: id,
          trigger: { kind: 'once', at: readyAt },
          jobInputTemplate: {},
          metadata: { paPlan: plan },
          catchUpPolicy: { kind: 'skip-missed' }
        }).id
      runs.recordManagedQueuedTx(
        tx,
        {
          jobId: id,
          taskId,
          agentId: 'worker',
          trigger: 'schedule',
          scheduledAt: createdAt,
          createdAt
        },
        { revision: 1, targetSessionId: target }
      )
      return taskId
    })
  }

  function receipt(offset: number): AgentSessionMessageEntity {
    return { id: 'p1', createdAt: new Date(readyAt + offset).toISOString() } as AgentSessionMessageEntity
  }

  it('ranks one target consistently by earliest ready deadline and preserves a waiting P0', async () => {
    const taskId = seedRun('p2')
    await handoffRun('p2', taskId)
    expect(coordinatorService.nextBackgroundInputTx(dbh.db, target)?.ref).toBe('p2')
    expect(
      [1_000, 28_000, 25_000].map(
        (offset) => coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(offset))?.ref
      )
    ).toEqual(['p1', 'p2', 'p2'])
    pendingUser.mockReturnValue(true)
    expect(coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(31_000))?.source).toBe('user')
  })

  it('retains each planned fire but only lets one run of a plan claim a reply at a time', async () => {
    const taskId = seedRun('first-run')
    seedRun('second-run', taskId, readyAt + 1000)
    await Promise.all([
      handoffRun('first-run', taskId),
      handoffRun('first-run', taskId),
      handoffRun('second-run', taskId)
    ])
    expect(runs.listManagedRunsForTargetTx(dbh.db, target, 'queued').map(({ id }) => id)).toEqual([
      'first-run',
      'second-run'
    ])
    const first = runs.getManagedRunTx(dbh.db, 'first-run')!
    await handoffRun(first.id, taskId)
    expect(runs.getManagedRunTx(dbh.db, first.id)).toMatchObject({ createdAt: readyAt, handoffAt: first.handoffAt })
    expect(
      application
        .get('DbService')
        .withWriteTx((tx) =>
          runs.claimManagedRunTx(tx, first, { userMessageId: 'input-1', assistantMessageId: 'reply-1' }, readyAt + 2000)
        )
    ).toBe(true)
    const second = runs.getManagedRunTx(dbh.db, 'second-run')!
    expect(
      application
        .get('DbService')
        .withWriteTx((tx) =>
          runs.claimManagedRunTx(
            tx,
            second,
            { userMessageId: 'input-2', assistantMessageId: 'reply-2' },
            readyAt + 2000
          )
        )
    ).toBe(false)
    expect(eligibleScheduledRunTx(dbh.db, target)).toBeNull()
    expect(runs.getManagedRunTx(dbh.db, second.id)?.status).toBe('queued')
    expect(
      application
        .get('DbService')
        .withWriteTx((tx) => runs.finishManagedRunTx(tx, runs.getManagedRunTx(tx, first.id)!, 'completed'))
    ).toBe(true)
    expect(eligibleScheduledRunTx(dbh.db, target)?.run.id).toBe('second-run')
  })

  it('authenticates only the reserved turn and rejects a revoked plan before native submission', async () => {
    const id = 'run-1'
    const taskId = seedRun(id)
    await expect(handoffRun(id, 'different-plan')).rejects.toThrow()
    expect(eligibleScheduledRunTx(dbh.db, target)).toBeNull()
    await handoffRun(id, taskId)
    application.get('DbService').withWriteTx((tx) =>
      runs.claimManagedRunTx(
        tx,
        runs.getManagedRunTx(tx, id)!,
        {
          userMessageId: 'bound-input',
          assistantMessageId: 'bound-reply'
        },
        readyAt + 2000
      )
    )
    expect(readScheduledTurnTx(dbh.db, target, 'bound-input', 'bound-reply')?.run.id).toBe(id)
    expect(readScheduledTurnTx(dbh.db, target, 'another-input', 'bound-reply')).toBeNull()
    expect(readScheduledTurnTx(dbh.db, 'another-session', 'bound-input', 'bound-reply')).toBeNull()
    vi.mocked(verifyPaPlanTx).mockReturnValue(false)
    expect(readScheduledTurnTx(dbh.db, target, 'bound-input', 'bound-reply')).toBeNull()
  })
})
