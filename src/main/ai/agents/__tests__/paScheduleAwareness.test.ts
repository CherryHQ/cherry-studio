import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import { assistantPublicationTable } from '@data/db/schemas/personalAssistant'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { isCoordinatedMessage } from '@data/services/coordinatedMessageVisibility'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

import {
  claimNextTurnScheduleAwareness,
  claimOwnerScheduleWakeTx,
  eligibleOwnerScheduleWakeTx,
  listOwnerScheduleRunStatus,
  pendingOwnerScheduleWakesTx,
  readOwnerScheduleAwareness
} from '../paScheduleAwareness'

vi.mock('../paScheduleAvailability', () => ({ isPaSchedulingEnabled: () => true }))

describe('scheduled run owner awareness', () => {
  const dbh = setupTestDatabase()
  const now = Date.parse('2026-12-18T01:00:00Z')
  afterEach(() => MockApplicationUtils.resetServices())

  function seed(awareness: PaPlan['awareness']) {
    const owner = seedCoordinatorTurn(dbh.db)
    const origin = owner.next('origin')
    const plan: PaPlan = {
      revision: 1,
      owner: 'global',
      ownerSessionId: owner.sessionId,
      reportSessionId: owner.sessionId,
      targetAuthoritySessionId: owner.sessionId,
      originSessionId: owner.sessionId,
      originSourceRef: origin.sourceRef,
      operationKey: 'save',
      intentDigest: 'digest',
      execution: 'remind',
      awareness,
      delivery: 'always',
      instruction: 'PRIVATE INSTRUCTION',
      timezone: 'UTC',
      sources: [],
      observeOnCreate: false
    }
    const task = schedules.create({
      type: 'agent.task',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      metadata: { paPlan: plan },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    dbh.db
      .insert(runs)
      .values({
        id: 'run',
        taskId: task.id,
        agentId: owner.agentId,
        targetSessionId: owner.sessionId,
        planRevision: plan.revision,
        trigger: 'schedule',
        status: 'completed',
        scheduledAt: now,
        handoffAt: now,
        finishedAt: now + 20
      })
      .run()
    return { owner, origin }
  }

  it('binds one status to the admitted owner input and omits it from another native context', () => {
    const { owner } = seed('next_turn')
    const next = owner.next('next')
    const input = { inputId: next.sourceRef, sessionId: owner.sessionId, interactive: true }
    claimNextTurnScheduleAwareness({ ...input, sessionId: 'other-session' })
    expect(dbh.db.select({ input: runs.ownerAwarenessInputId }).from(runs).get()?.input).toBeNull()

    claimNextTurnScheduleAwareness(input)
    const received = readOwnerScheduleAwareness(owner.sessionId, next.sourceRef, next.contextId)
    expect(received).toMatchObject([{ scheduledAt: now, status: 'completed' }])
    expect(JSON.stringify(received)).not.toContain('PRIVATE INSTRUCTION')
    expect(readOwnerScheduleAwareness(owner.sessionId, next.sourceRef, 'other-context')).toEqual([])

    const later = owner.next('later')
    claimNextTurnScheduleAwareness({ ...input, inputId: later.sourceRef })
    expect(readOwnerScheduleAwareness(owner.sessionId, later.sourceRef, later.contextId)).toEqual([])
    expect(readOwnerScheduleAwareness(owner.sessionId, next.sourceRef, next.contextId)).toEqual(received)
  })

  it('keeps the wake attached to its original private pending reply even after another queue check', () => {
    const { owner, origin } = seed('wake')
    expect(eligibleOwnerScheduleWakeTx(dbh.db, owner.sessionId)?.run.id).toBe('run')
    insertAgentSessionMessages(dbh.db, [
      {
        sessionId: owner.sessionId,
        id: 'wake',
        parentId: origin.turnRef,
        role: 'user',
        status: 'success',
        data: { parts: [] }
      },
      {
        sessionId: owner.sessionId,
        id: 'wake-reply',
        parentId: 'wake',
        role: 'assistant',
        status: 'pending',
        data: { parts: [] }
      }
    ])
    application.get('DbService').withWriteTx((tx) =>
      claimOwnerScheduleWakeTx(tx, owner.sessionId, 'run', {
        userMessageId: 'wake',
        assistantMessageId: 'wake-reply'
      })
    )
    expect(eligibleOwnerScheduleWakeTx(dbh.db, owner.sessionId)).toBeUndefined()
    expect(pendingOwnerScheduleWakesTx(dbh.db, owner.sessionId)).toEqual([
      {
        runId: 'run',
        inputMessageId: 'wake',
        assistantMessageId: 'wake-reply'
      }
    ])
    expect(agentSessionMessageService.findCrashOrphanedAssistantMessages().map(({ id }) => id)).not.toContain(
      'wake-reply'
    )
    expect(isCoordinatedMessage(owner.sessionId, 'wake')).toBe(true)
    expect(isCoordinatedMessage(owner.sessionId, 'wake-reply')).toBe(true)
    expect(dbh.db.select().from(assistantPublicationTable).all()).toHaveLength(0)

    dbh.db.update(messages).set({ status: 'success' }).where(eq(messages.id, 'wake-reply')).run()
    expect(pendingOwnerScheduleWakesTx(dbh.db, owner.sessionId)).toEqual([])
    expect(eligibleOwnerScheduleWakeTx(dbh.db, owner.sessionId)).toBeUndefined()
  })

  it('provides status on lookup without accepting an owner input', () => {
    const { owner, origin } = seed('lookup')
    const input = { inputId: origin.sourceRef, sessionId: owner.sessionId, turnRef: origin.turnRef, interactive: true }
    expect(listOwnerScheduleRunStatus(input)).toMatchObject([{ status: 'completed' }])
    expect(listOwnerScheduleRunStatus({ ...input, interactive: false })).toEqual([])
    expect(eligibleOwnerScheduleWakeTx(dbh.db, owner.sessionId)).toBeUndefined()
    claimNextTurnScheduleAwareness(input)
    expect(readOwnerScheduleAwareness(owner.sessionId, origin.sourceRef, origin.contextId)).toEqual([])
  })
})
