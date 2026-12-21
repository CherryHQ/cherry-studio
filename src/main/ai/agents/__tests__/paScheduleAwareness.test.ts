import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { HookApi } from '@earendil-works/pi-durable'
import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn, seedLegacyScheduleWakeTx } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { isCoordinatedMessage } from '@data/services/coordinatedMessageVisibility'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { coordinateProject } from '@main/ai/agentSession/coordinatorAssignments'
import { coordinatorService } from '@main/ai/agentSession/CoordinatorService'
import type { TrustedTurn } from '@main/ai/agentSession/paAccess'
import { coordinatorReminderHooks } from '@main/ai/runtime/piDurable/coordinatorReminderHooks'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

import {
  claimNextTurnScheduleAwareness,
  listOwnerScheduleRunStatus,
  pendingOwnerScheduleWakesTx,
  readOwnerScheduleAwareness
} from '../paScheduleAwareness'

describe('scheduled run owner awareness', () => {
  const dbh = setupTestDatabase()
  const now = Date.parse('2026-12-18T01:00:00Z')
  afterEach(() => MockApplicationUtils.resetServices())

  function project(name: string) {
    const workspaceId = agentWorkspaceService.findOrCreateByPath('/tmp/pa-awareness-' + name).id
    pa.enableProject({ workspaceId })
    return workspaceId
  }

  function recordInput(sessionId: string, sourceId: string) {
    publications.recordInputTx(dbh.db, sessionId, sourceId)
  }

  function seed(awareness: PaPlan['awareness'], workspaceId?: string) {
    const global = seedCoordinatorTurn(dbh.db)
    const origin = global.next('origin')
    if (workspaceId) publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef, undefined, workspaceId)
    const owner = workspaceId ? seedCoordinatorTurn(dbh.db, workspaceId) : global
    const plan: PaPlan = {
      revision: 1,
      owner: workspaceId ? 'project' : 'global',
      workspaceId,
      ownerSessionId: owner.sessionId,
      reportSessionId: origin.sessionId,
      targetAuthoritySessionId: origin.sessionId,
      originSessionId: origin.sessionId,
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
        agentId: origin.agentId,
        targetSessionId: origin.sessionId,
        planRevision: plan.revision,
        trigger: 'schedule',
        status: 'completed',
        scheduledAt: now,
        handoffAt: now,
        finishedAt: now + 20
      })
      .run()
    return { owner, origin, task, plan }
  }

  it('looks up a project plan from its own admitted interactive input only', () => {
    const { owner, task, plan } = seed('lookup', project('alpha'))
    const other = seedCoordinatorTurn(dbh.db, project('beta')).next('other', undefined, recordInput)
    const turn = owner.next('direct', undefined, recordInput)
    const input = { sessionId: turn.sessionId, inputId: turn.sourceRef, turnRef: turn.turnRef, interactive: true }
    expect(listOwnerScheduleRunStatus(input)).toMatchObject([
      {
        plan_id: task.id,
        run_id: 'run',
        plan_revision: plan.revision,
        scheduled_at: now,
        status: 'completed',
        report: 'none'
      }
    ])
    expect(listOwnerScheduleRunStatus(input, { plan_id: 'other' })).toEqual([])
    expect(listOwnerScheduleRunStatus(input, { run_id: 'other' })).toEqual([])
    expect(listOwnerScheduleRunStatus(input, { run_id: 'run' })).toHaveLength(1)
    expect(listOwnerScheduleRunStatus({ ...input, interactive: false })).toEqual([])
    expect(listOwnerScheduleRunStatus({ ...input, turnRef: other.turnRef })).toEqual([])
    expect(
      listOwnerScheduleRunStatus({
        ...input,
        sessionId: other.sessionId,
        inputId: other.sourceRef,
        turnRef: other.turnRef
      })
    ).toEqual([])
    dbh.db
      .update(messages)
      .set({ data: sql`json_remove(${messages.data}, '$.paInput')` })
      .where(eq(messages.id, turn.sourceRef))
      .run()
    expect(listOwnerScheduleRunStatus(input)).toEqual([])
  })

  it('claims a project result once on the next live project input, never on a stale or headless input', () => {
    const { owner, task } = seed('next_turn', project('alpha'))
    const other = seedCoordinatorTurn(dbh.db, project('beta')).next('other', undefined, recordInput)
    claimNextTurnScheduleAwareness({ sessionId: other.sessionId, inputId: other.sourceRef, interactive: true })
    const prior = owner.next('prior', undefined, recordInput)
    const turn = owner.next('direct', undefined, recordInput)
    const input = { sessionId: turn.sessionId, inputId: turn.sourceRef, interactive: true }
    claimNextTurnScheduleAwareness({ ...input, inputId: prior.sourceRef })
    claimNextTurnScheduleAwareness({ ...input, interactive: false })
    schedules.setEnabled(task.id, false)
    claimNextTurnScheduleAwareness(input)
    expect(dbh.db.select().from(runs).get()?.ownerAwarenessInputId).toBeNull()

    schedules.setEnabled(task.id, true)
    claimNextTurnScheduleAwareness(input)
    expect(readOwnerScheduleAwareness(turn.sessionId, turn.sourceRef, turn.contextId)).toMatchObject([
      { scheduled_at: now, status: 'completed' }
    ])
    const later = owner.next('later', undefined, recordInput)
    claimNextTurnScheduleAwareness({ ...input, inputId: later.sourceRef })
    expect(readOwnerScheduleAwareness(later.sessionId, later.sourceRef, later.contextId)).toEqual([])
  })

  it('keeps delegated project turns eligible for lookup and next-turn awareness', async () => {
    const workspaceId = project('alpha')
    const { origin, owner } = seed('next_turn', workspaceId)
    const assignment = await coordinateProject(origin, {
      project: workspaceId,
      message: 'Write a report',
      acceptance: 'report'
    })
    const turn = owner.receive(assignment.deliveryId)
    const input = { sessionId: turn.sessionId, inputId: turn.sourceRef, interactive: false }
    expect(listOwnerScheduleRunStatus({ ...input, turnRef: turn.turnRef })).toMatchObject([{ status: 'completed' }])
    claimNextTurnScheduleAwareness(input)
    expect(readOwnerScheduleAwareness(turn.sessionId, turn.sourceRef, turn.contextId)).toMatchObject([
      { status: 'completed' }
    ])
  })

  it.each(['paused project', 'superseded run'])('rejects new claims and lookup for a %s', (reason) => {
    const workspaceId = project('alpha')
    const { owner, task, plan } = seed('next_turn', workspaceId)
    const turn = owner.next('direct', undefined, recordInput)
    const input = { sessionId: turn.sessionId, inputId: turn.sourceRef, interactive: true }
    if (reason === 'paused project')
      pa.updateProject(workspaceId, { expectedRevision: pa.resolveProject(workspaceId).revision, state: 'paused' })
    else schedules.update(task.id, { metadata: { paPlan: { ...plan, revision: plan.revision + 1 } } })
    expect(listOwnerScheduleRunStatus({ ...input, turnRef: turn.turnRef })).toEqual([])
    claimNextTurnScheduleAwareness(input)
    expect(dbh.db.select().from(runs).get()?.ownerAwarenessInputId).toBeNull()
  })

  it('binds one status to the admitted owner input and omits it from another native context', () => {
    const { owner } = seed('next_turn')
    const next = owner.next('next')
    const input = { inputId: next.sourceRef, sessionId: owner.sessionId, interactive: true }
    claimNextTurnScheduleAwareness({ ...input, sessionId: 'other-session' })
    expect(dbh.db.select({ input: runs.ownerAwarenessInputId }).from(runs).get()?.input).toBeNull()

    claimNextTurnScheduleAwareness(input)
    const received = readOwnerScheduleAwareness(owner.sessionId, next.sourceRef, next.contextId)
    expect(received).toMatchObject([{ scheduled_at: now, status: 'completed' }])
    expect(JSON.stringify(received)).not.toContain('PRIVATE INSTRUCTION')
    expect(readOwnerScheduleAwareness(owner.sessionId, next.sourceRef, 'other-context')).toEqual([])

    const later = owner.next('later')
    claimNextTurnScheduleAwareness({ ...input, inputId: later.sourceRef })
    expect(readOwnerScheduleAwareness(owner.sessionId, later.sourceRef, later.contextId)).toEqual([])
    expect(readOwnerScheduleAwareness(owner.sessionId, next.sourceRef, next.contextId)).toEqual(received)
  })

  function request(turn: TrustedTurn, contextId = turn.contextId, threadId = turn.nativeRoot) {
    const { sessionId, sourceRef, nativeRoot } = turn
    const content = [{ type: 'text' as const, text: 'User body', cherryInputId: sourceRef }]
    return coordinatorReminderHooks(sessionId, () => nativeRoot, contextId).beforeRequest(
      { messages: [{ role: 'user', content, timestamp: now }] },
      { conversationId: Number(threadId) } as HookApi,
      BACKGROUND_CONTEXT
    )
  }

  it('keeps a committed project run in place after a plan revision without granting live access', async () => {
    const { owner, task, plan } = seed('next_turn', project('alpha'))
    const turn = owner.next('direct', undefined, recordInput)
    const input = { sessionId: owner.sessionId, inputId: turn.sourceRef, turnRef: turn.turnRef, interactive: true }
    claimNextTurnScheduleAwareness(input)
    const first = await request(turn)
    expect(first?.messages[0]).toMatchObject({
      content: [
        { type: 'text', text: 'User body' },
        { type: 'text', text: expect.stringContaining('plan_revision="1" status="completed"') }
      ]
    })
    expect(JSON.stringify(first)).not.toContain('PRIVATE INSTRUCTION')
    schedules.update(task.id, { metadata: { paPlan: { ...plan, revision: 2 } } })
    expect(listOwnerScheduleRunStatus(input)).toEqual([])
    expect(await request(turn)).toEqual(first)
    expect(JSON.stringify(await request(turn, 'other-context'))).not.toContain('<system-reminder>')
    expect(JSON.stringify(await request(owner.next('later', undefined, recordInput)))).not.toContain('scheduled-run')
  })

  it('reserves a late run for the next input when a request is retried', async () => {
    const { owner } = seed('next_turn')
    const turn = owner.next('first')
    const first = await request(turn)
    claimNextTurnScheduleAwareness({ sessionId: owner.sessionId, inputId: turn.sourceRef, interactive: true })
    expect(await request(turn)).toEqual(first)
    const next = owner.next('next')
    claimNextTurnScheduleAwareness({ sessionId: owner.sessionId, inputId: next.sourceRef, interactive: true })
    expect(JSON.stringify(await request(next))).toContain('scheduled-run')
  })

  it('delivers a settled status to the next owner input once without a separate acknowledgement turn', () => {
    const { owner } = seed('wake')
    expect(coordinatorService.nextBackgroundInputTx(dbh.db, owner.sessionId)).toBeNull()
    const next = owner.next('next')
    claimNextTurnScheduleAwareness({ sessionId: owner.sessionId, inputId: next.sourceRef, interactive: true })
    expect(readOwnerScheduleAwareness(owner.sessionId, next.sourceRef, next.contextId)).toMatchObject([
      { scheduled_at: now, status: 'completed' }
    ])
    const later = owner.next('later')
    claimNextTurnScheduleAwareness({ sessionId: owner.sessionId, inputId: later.sourceRef, interactive: true })
    expect(readOwnerScheduleAwareness(owner.sessionId, later.sourceRef, later.contextId)).toEqual([])
  })

  it('still hides a private wake in a fork after its run has been removed', async () => {
    const { owner } = seed('wake')
    const turn = owner.next('wake')
    seedLegacyScheduleWakeTx(dbh.db, owner.sessionId, 'run', {
      userMessageId: turn.sourceRef,
      assistantMessageId: turn.turnRef
    })
    dbh.db.delete(runs).where(eq(runs.id, 'run')).run()
    expect((await request(turn, turn.contextId, '9000'))?.messages).toEqual([])
  })

  it('keeps the wake attached to its original private pending reply even after another queue check', () => {
    const { owner, origin } = seed('wake')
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
      seedLegacyScheduleWakeTx(tx, owner.sessionId, 'run', {
        userMessageId: 'wake',
        assistantMessageId: 'wake-reply'
      })
    )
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
    expect(publications.conversation().entries).toEqual([])

    dbh.db.update(messages).set({ status: 'success' }).where(eq(messages.id, 'wake-reply')).run()
    expect(pendingOwnerScheduleWakesTx(dbh.db, owner.sessionId)).toEqual([])
  })

  it('provides status on lookup without accepting an owner input', () => {
    const { owner, origin } = seed('lookup')
    const input = { inputId: origin.sourceRef, sessionId: owner.sessionId, turnRef: origin.turnRef, interactive: true }
    expect(listOwnerScheduleRunStatus(input)).toMatchObject([{ status: 'completed' }])
    expect(listOwnerScheduleRunStatus({ ...input, interactive: false })).toEqual([])
    claimNextTurnScheduleAwareness(input)
    expect(readOwnerScheduleAwareness(owner.sessionId, origin.sourceRef, origin.contextId)).toEqual([])
  })
})
