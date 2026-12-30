import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentTaskRunService as runs } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

import { isScheduledCandidateSource } from '../../agentSession/coordinatorScheduler'
import { coordinatorService } from '../../agentSession/CoordinatorService'
import { eligibleScheduledRunTx, handoffRun, readScheduledTurnTx } from '../paScheduleAdmission'
import { verifyPaPlanTx } from '../paSchedulePolicy'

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

  function seedRun(
    id: string,
    scheduleId?: string,
    createdAt = readyAt,
    operation?: { id: string; kind: 'initialize' | 'manual' }
  ) {
    return application.get('DbService').withWriteTx((tx) => {
      const taskId =
        scheduleId ??
        jobScheduleService.createTx(tx, {
          type: 'agent.task',
          name: id,
          trigger: { kind: 'once', at: createdAt },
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
          trigger: operation?.kind === 'manual' ? 'manual' : 'schedule',
          scheduledAt: createdAt,
          createdAt
        },
        { revision: 1, targetSessionId: target, operation }
      )
      return taskId
    })
  }

  function receipt(offset: number, base = readyAt): AgentSessionMessageEntity {
    return { id: 'p1', createdAt: new Date(base + offset).toISOString() } as AgentSessionMessageEntity
  }

  it('ranks one target consistently by earliest ready deadline and preserves a waiting P0', async () => {
    const taskId = seedRun('p2')
    await handoffRun('p2', taskId)
    const handoffAt = runs.getManagedRunTx(dbh.db, 'p2')!.handoffAt!
    expect(coordinatorService.nextBackgroundInputTx(dbh.db, target)?.ref).toBe('p2')
    expect(
      [1_000, 28_000, 25_000].map(
        (offset) => coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(offset, handoffAt))?.ref
      )
    ).toEqual(['p1', 'p2', 'p2'])
    pendingUser.mockReturnValue(true)
    expect(coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(31_000, handoffAt))?.source).toBe('user')
  })

  it('anchors queued readiness to handoffAt and prior run finish time rather than createdAt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t0 = Date.now()
      vi.setSystemTime(t0)
      const taskId = seedRun('delayed-handoff', undefined, t0)

      vi.setSystemTime(t0 + 40_000)
      await handoffRun('delayed-handoff', taskId)
      expect(eligibleScheduledRunTx(dbh.db, target)?.readyAt).toBe(t0 + 40_000)
      expect(coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(20_000, t0))?.ref).toBe('p1')
      expect(coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(42_000, t0))?.ref).toBe('p1')

      vi.setSystemTime(t0 + 45_000)
      const first = runs.getManagedRunTx(dbh.db, 'delayed-handoff')!
      expect(
        application
          .get('DbService')
          .withWriteTx((tx) =>
            runs.claimManagedRunTx(tx, first, { userMessageId: 'input-1', assistantMessageId: 'reply-1' }, t0 + 45_000)
          )
      ).toBe(true)

      vi.setSystemTime(t0 + 46_000)
      seedRun('queued-behind-running', taskId, t0 + 46_000)
      await handoffRun('queued-behind-running', taskId)
      expect(eligibleScheduledRunTx(dbh.db, target)).toBeNull()

      vi.setSystemTime(t0 + 90_000)
      expect(
        application
          .get('DbService')
          .withWriteTx((tx) => runs.finishManagedRunTx(tx, runs.getManagedRunTx(tx, first.id)!, 'completed'))
      ).toBe(true)

      const nextEligible = eligibleScheduledRunTx(dbh.db, target)
      expect(nextEligible?.run.id).toBe('queued-behind-running')
      expect(nextEligible?.readyAt).toBe(t0 + 90_000)
      expect(coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(92_000, t0))?.ref).toBe('p1')
    } finally {
      vi.useRealTimers()
    }
  })

  it('ranks manual immediate runs at P1 ahead of newer user receipts and earlier automatic runs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t0 = Date.now() + 5_000
      vi.setSystemTime(t0 - 1_000)
      const autoTaskId = seedRun('auto-p2', undefined, t0 - 1_000)
      await handoffRun('auto-p2', autoTaskId)

      vi.setSystemTime(t0)
      const manualTaskId = seedRun('manual-p1', undefined, t0, { id: 'manual-op-1', kind: 'manual' })
      await handoffRun('manual-p1', manualTaskId)

      expect(eligibleScheduledRunTx(dbh.db, target)?.run.id).toBe('manual-p1')
      const vsAuto = coordinatorService.nextBackgroundInputTx(dbh.db, target)
      expect(vsAuto?.ref).toBe('manual-p1')
      expect(vsAuto?.source).toBe('manual_schedule')
      expect(isScheduledCandidateSource(vsAuto?.source)).toBe(true)

      const vsReceipt = coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(1_000, t0))
      expect(vsReceipt?.ref).toBe('manual-p1')
      expect(vsReceipt?.source).toBe('manual_schedule')
      expect(isScheduledCandidateSource(vsReceipt?.source)).toBe(true)

      expect(coordinatorService.nextBackgroundInputTx(dbh.db, target, receipt(-1_000, t0))?.ref).toBe('p1')
    } finally {
      vi.useRealTimers()
    }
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

  it('yields due managed schedules to runnable composer follow-ups on the target session', async () => {
    const taskId = seedRun('due-run')
    await handoffRun('due-run', taskId)
    let runnable = true
    MockApplicationUtils.setService('ComposerFollowupQueueService', {
      hasRunnableItemsForSession: (sessionId: string) => runnable && sessionId === target
    })

    expect(coordinatorService.nextBackgroundInputTx(dbh.db, target)).toMatchObject({ source: 'user' })
    runnable = false
    const chosen = coordinatorService.nextBackgroundInputTx(dbh.db, target)
    expect(isScheduledCandidateSource(chosen?.source)).toBe(true)
    expect(chosen?.ref).toBe('due-run')
  })

  it('does not let an audit-only missed row demote an already queued run behind newer work', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t0 = readyAt
      vi.setSystemTime(t0)
      const olderPlan = seedRun('older-run', undefined, t0)
      await handoffRun('older-run', olderPlan)

      vi.setSystemTime(t0 + 1_000)
      const newerPlan = seedRun('newer-run', undefined, t0 + 1_000)
      await handoffRun('newer-run', newerPlan)

      dbh.db
        .insert(agentTaskRunTable)
        .values({
          taskId: olderPlan,
          agentId: 'worker',
          trigger: 'missed',
          status: 'missed',
          planRevision: plan.revision,
          scheduledAt: t0 + 2_000,
          missedCount: 1,
          finishedAt: t0 + 10_000
        })
        .run()

      expect(eligibleScheduledRunTx(dbh.db, target)?.run.id).toBe('older-run')
    } finally {
      vi.useRealTimers()
    }
  })
})
