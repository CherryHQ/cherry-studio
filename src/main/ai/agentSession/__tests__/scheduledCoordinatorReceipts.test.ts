import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable as rows } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { assistantAssignmentTable as assignments, assistantProjectTable } from '@data/db/schemas/personalAssistant'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentWorkspaceService as spaces } from '@data/services/AgentWorkspaceService'
import { openAssignmentsTx } from '@data/services/assistantAssignments'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import {
  reserveManagedScheduleContextTx,
  requireManagedScheduleContextTx,
  retireManagedScheduleContextsTx
} from '@data/services/managedScheduleContext'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { finishManagedScheduleTurn, eligibleScheduledRunTx } from '@main/ai/agents/paScheduleAdmission'
import { readManagedScheduleTx, requireScheduledScopeTx } from '@main/ai/agents/paScheduleRuns'
import { reconcileAssignments } from '@main/ai/agentSession/coordinatorAssignmentRecovery'
import { coordinateProject } from '@main/ai/agentSession/coordinatorAssignments'
import { dispatchWork, listWorkTargets } from '@main/ai/agentSession/coordinatorDispatch'
import { readProjectBrief } from '@main/ai/agentSession/coordinatorProjects'
import { listParentAssignments, replyToParent } from '@main/ai/agentSession/coordinatorReply'
import { createTrustedTurn, mayDispatchScheduledWork } from '@main/ai/agentSession/paAccess'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

describe('private schedule coordinator receipts', () => {
  const dbh = setupTestDatabase()
  const runId = 'managed-run'
  afterEach(() => {
    vi.restoreAllMocks()
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })
  function seed(workspaceId?: string, targetWorkspaceId?: string) {
    const owner = seedCoordinatorTurn(dbh.db)
    const origin = owner.next('origin')
    const { mainSessionId: sessionId, agentId } = targetWorkspaceId
      ? pa.ensureProjectCoordinator(targetWorkspaceId)
      : pa.getGlobalBinding()!
    const head = getAgentSessionHead(dbh.db, sessionId)
    const plan: PaPlan = {
      revision: 1,
      owner: workspaceId ? 'project' : 'global',
      workspaceId,
      ownerSessionId: workspaceId ? pa.ensureProjectCoordinator(workspaceId).mainSessionId : owner.sessionId,
      reportSessionId: owner.sessionId,
      originSessionId: owner.sessionId,
      originSourceRef: origin.sourceRef,
      targetAuthoritySessionId: owner.sessionId,
      operationKey: 'save',
      intentDigest: 'digest',
      execution: 'coordinate',
      awareness: 'lookup',
      delivery: 'silent',
      instruction: 'Private assignment',
      timezone: 'UTC',
      sources: [],
      observeOnCreate: false,
      targetWorkspaceId,
      targetAgentId: agentId,
      targetSessionId: sessionId
    }
    const task = schedules.create({
      type: 'agent.task',
      trigger: { kind: 'interval', ms: 60000 },
      jobInputTemplate: {},
      metadata: { paPlan: plan },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    const inputId = randomUUID(),
      replyId = randomUUID()
    dbh.db
      .insert(agentTaskRunTable)
      .values({
        id: runId,
        taskId: task.id,
        agentId,
        targetSessionId: sessionId,
        planRevision: 1,
        trigger: 'schedule',
        status: 'running',
        scheduledAt: 10,
        handoffAt: 10,
        executionStartedAt: 10,
        inputMessageId: inputId,
        assistantMessageId: replyId
      })
      .run()
    const scope = requireScheduledScopeTx(dbh.db, sessionId, runId)
    const branch = reserveManagedScheduleContextTx(dbh.db, sessionId, scope)
    messages.saveMessagesTx(dbh.db, {
      sessionId,
      ...branch,
      managedScheduleRunId: runId,
      messages: [
        { id: inputId, role: 'user', status: 'success', data: { parts: [{ type: 'text', text: plan.instruction }] } },
        { id: replyId, role: 'assistant', status: 'pending', data: { parts: [] } }
      ]
    })
    messages.linkReply(sessionId, [inputId], replyId)
    contexts.activateContext(branch.contextId, '1')
    messages.bindInputContextTx(dbh.db, sessionId, inputId, branch.contextId)
    MockApplicationUtils.setService('AgentJobsService', {
      requireScheduledScopeTx,
      readManagedScheduleTx
    })
    const sender = { senderSessionId: sessionId, senderAgentId: agentId, senderMessageId: replyId }
    const remember = (id: string, target: { sessionId: string; agentId: string; workspaceId: string }) =>
      works.recordTx(dbh.db, {
        deliveryId: id,
        workRef: randomUUID(),
        revision: 1,
        ownerSessionId: sessionId,
        sourceId: inputId,
        title: 'Assignment',
        fingerprint: 'one',
        ...target
      })
    const verify = () => requireManagedScheduleContextTx(dbh.db, sessionId, scope, inputId, replyId)
    const receipt = (id: string) => dbh.db.select().from(rows).where(eq(rows.id, id)).get()
    const check = (id: string) => {
      expect(receipt(id)).toMatchObject({
        sessionId,
        contextId: branch.contextId,
        parentId: replyId,
        deliveryStatus: 'consumed',
        data: { managedScheduleRunId: runId, coordinatedWork: true }
      })
      expect(messages.listAcceptedSessionDeliveries(sessionId)).toEqual([])
      expect(getAgentSessionHead(dbh.db, sessionId)).toBe(head)
    }
    return { owner, sender, remember, receipt, check, verify, replyId, sessionId, scope, inputId, branch }
  }
  function worker() {
    const fixture = seed()
    const workspaceId = spaces.createSystemWorkspaceForSessionTx(dbh.db, {
      sessionId: 'worker',
      createdAt: Date.now()
    }).id
    const target = { agentId: 'agent', workspaceId, sessionId: 'worker' }
    dbh.db
      .insert(agentTable)
      .values({
        id: target.agentId,
        type: 'pi-durable',
        name: 'Worker',
        instructions: '',
        orderKey: 'a0',
        configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: target.sessionId,
        agentId: target.agentId,
        workspaceId: target.workspaceId,
        purpose: 'worker',
        name: 'Worker',
        orderKey: 'a0'
      })
      .run()
    seedSessionRoot(dbh.db, target.sessionId)
    const dispatch = () =>
      messages.acceptCoordinatorDeliveryTx(dbh.db, {
        ...fixture.sender,
        receiverSessionId: target.sessionId,
        receiverPurpose: 'worker',
        content: 'Assignment'
      })
    return { ...fixture, target, dispatch }
  }
  it.each(['success', 'failure', 'delete-session', 'delete-agent'] as const)(
    'stores a consumed receipt on the issuing private branch for %s',
    (mode) => {
      const f = worker()
      const request = f.dispatch()
      f.remember(request.id, f.target)
      expect(f.receipt(request.id)?.data.deliveryReplyAnchor).toBe(f.replyId)
      let result
      if (mode === 'success') {
        const reply = messages.saveMessage({
          sessionId: request.sessionId,
          parentId: request.id,
          message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Private answer' }] } }
        })
        messages.linkReply(request.sessionId, [request.id], reply.id)
        messages.claimSessionDeliveryTx(dbh.db, request.sessionId, request.id, reply.id)
        const finish = () =>
          messages.finalizeSessionDelivery({
            requestSessionId: request.sessionId,
            requestMessageId: request.id,
            assistantMessageId: reply.id,
            outcome: 'success'
          })
        result = finish()
        expect(finish()).toBeNull()
      } else if (mode === 'failure') {
        retireManagedScheduleContextsTx(dbh.db, f.sessionId)
        expect(f.dispatch).toThrow()
        result = messages.failSessionDelivery(request, { code: 'TARGET_UNAVAILABLE', message: 'Unavailable' })
      } else if (mode === 'delete-session') {
        result = messages.prepareSessionDeletionTx(dbh.db, [request.sessionId])[0]
      } else {
        result = messages
          .prepareRetainedSessionAgentDeletionTx(dbh.db, [request.sessionId])
          .find((row) => row.sessionId === f.sessionId)
      }
      expect(result).toBeTruthy()
      f.check(result!.id)
      expect(f.receipt(result!.id)?.deliveryInReplyTo).toBe(request.id)
      if (mode !== 'failure') expect(f.verify().id).toBe(f.branch.contextId)
    }
  )
  it('forbids a different user workspace even with an unused built-in worker and an authenticated private root', () => {
    const f = worker()
    const alternate = spaces.findOrCreateByPath(tmpdir())
    dbh.db
      .update(agentSessionTable)
      .set({ workspaceId: alternate.id })
      .where(eq(agentSessionTable.id, f.target.sessionId))
      .run()
    expect(f.dispatch).toThrow()
    expect(messages.listAcceptedSessionDeliveries(f.target.sessionId)).toEqual([])
  })

  it('refuses a custom agent, an ordinary thread and already occupied workers', () => {
    const f = worker()
    dbh.db.update(agentTable).set({ configuration: {} }).where(eq(agentTable.id, f.target.agentId)).run()
    expect(f.dispatch).toThrow()
    dbh.db
      .update(agentTable)
      .set({ configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT } })
      .where(eq(agentTable.id, f.target.agentId))
      .run()
    dbh.db
      .update(agentSessionTable)
      .set({ purpose: 'ordinary' })
      .where(eq(agentSessionTable.id, f.target.sessionId))
      .run()
    expect(() =>
      messages.acceptCoordinatorDeliveryTx(dbh.db, {
        ...f.sender,
        receiverSessionId: f.target.sessionId,
        receiverPurpose: 'ordinary',
        content: 'Other'
      })
    ).toThrow()
    dbh.db
      .update(agentSessionTable)
      .set({ purpose: 'worker' })
      .where(eq(agentSessionTable.id, f.target.sessionId))
      .run()
    messages.saveMessage({
      sessionId: f.target.sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Earlier' }] } }
    })
    expect(f.dispatch).toThrow()
    expect(messages.listAcceptedSessionDeliveries(f.target.sessionId)).toEqual([])
  })
  it('rejects non-running and initialization anchors without relaxing ordinary sender checks', () => {
    const f = worker()
    dbh.db.update(agentTaskRunTable).set({ status: 'completed' }).where(eq(agentTaskRunTable.id, runId)).run()
    expect(f.dispatch).toThrow()
    dbh.db
      .update(agentTaskRunTable)
      .set({ status: 'running', operationKind: 'initialize', operationId: 'init' })
      .where(eq(agentTaskRunTable.id, runId))
      .run()
    expect(f.dispatch).toThrow()
    expect(messages.listAcceptedSessionDeliveries(f.target.sessionId)).toEqual([])
  })
  it('never falls back to a public parent on a broken request anchor', () => {
    const f = worker()
    const request = f.dispatch()
    f.remember(request.id, f.target)
    dbh.db
      .update(rows)
      .set({ data: sql`json_remove(${rows.data},'$.deliveryReplyAnchor')` })
      .where(eq(rows.id, request.id))
      .run()
    expect(() =>
      messages.failSessionDelivery(request, { code: 'TARGET_UNAVAILABLE', message: 'Unavailable' })
    ).toThrow()
    expect(messages.listAcceptedSessionDeliveries(f.sessionId)).toEqual([])
  })
  function enableProject() {
    const original = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.agents.builtin' ? resolve('resources/builtin-agents', file ?? '') : original(key, file)
    )
    const workspaceId = spaces.findOrCreateByPath(tmpdir()).id
    pa.enableProject({ workspaceId })
    return workspaceId
  }

  it('limits a globally managed plan to its bound project executor through dispatch, claim and private receipt', async () => {
    const workspaceId = enableProject()
    const other = pa.enableProject({ workspaceId: spaces.findOrCreateByPath(resolve('.')).id }).workspaceId
    const f = seed(undefined, workspaceId)
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      inspect: () => ({ status: 'active', assistantMessageId: f.replyId }),
      getInteractionState: () => ({ currentTurn: 'headless' })
    })
    const origin = createTrustedTurn({
      sessionId: f.sessionId,
      agentId: f.sender.senderAgentId,
      sourceRef: f.inputId,
      turnRef: f.replyId,
      contextId: f.branch.contextId,
      nativeRoot: '1',
      headless: true,
      permission: {}
    })
    if (!origin?.scheduledRun) throw new Error('Missing scheduled project turn')
    const message = 'Private assignment'
    const work = await dispatchWork(origin, { message })
    expect(works.byDeliveryTx(dbh.db, work.deliveryId)).toMatchObject({
      ownerSessionId: f.sessionId,
      workspaceId,
      sourceId: f.inputId
    })
    const choices = listWorkTargets(origin)
    expect(choices.visible.workspaces).toHaveLength(1)
    expect(choices.workspace(choices.visible.workspaces[0].workspace_id)).toBe(workspaceId)
    expect(readProjectBrief(origin, workspaceId)).toEqual([])
    expect(() => readProjectBrief(origin, other)).toThrow()
    expect(mayDispatchScheduledWork(dbh.db, origin, 'coordinate_project')).toBe(false)
    await expect(dispatchWork(origin, { message, title: 'Follow-up', workspace_id: other })).rejects.toThrow()
    const claim = () => pa.assertWorkDeliveryTx(dbh.db, work.sessionId, work.deliveryId)
    const setProjectState = (state: 'active' | 'paused') =>
      dbh.db
        .update(assistantProjectTable)
        .set({ state })
        .where(eq(assistantProjectTable.workspaceId, workspaceId))
        .run()
    setProjectState('paused')
    await expect(dispatchWork(origin, { message, title: 'Follow-up' })).rejects.toThrow()
    expect(claim).toThrow(expect.objectContaining({ code: 'RESOURCE_LOCKED' }))
    expect(f.receipt(work.deliveryId)?.deliveryStatus).toBe('accepted')
    setProjectState('active')
    expect(claim).not.toThrow()
    dbh.db
      .update(assistantProjectTable)
      .set({ agentId: null, mainSessionId: null })
      .where(eq(assistantProjectTable.workspaceId, workspaceId))
      .run()
    expect(claim).toThrow()
    await expect(dispatchWork(origin, { message, title: 'Follow-up' })).rejects.toThrow()
    const request = messages.getSessionMessage(work.sessionId, work.deliveryId)
    const result = messages.failSessionDelivery(request, { code: 'TARGET_UNAVAILABLE', message: 'Unavailable' })
    f.check(result!.id)
  })

  function projectStart() {
    const workspaceId = enableProject()
    const f = seed(workspaceId)
    const project = seedCoordinatorTurn(dbh.db, workspaceId)
    const start = messages.acceptCoordinatorNoticeTx(dbh.db, {
      ...f.sender,
      receiverSessionId: project.sessionId,
      content: 'Review project'
    })
    f.remember(start.id, { sessionId: project.sessionId, agentId: project.agentId, workspaceId })
    dbh.db
      .insert(assignments)
      .values({
        deliveryId: start.id,
        acceptance: 'Review project',
        projectRevision: 1,
        replyAnchor: f.replyId,
        deadlineAt: Date.now() + 3600000
      })
      .run()
    const turn = project.receive(start.id)
    return { f, project, start, turn, workspaceId }
  }
  it.each(['resumed', 'retired', 'retired during project pause'] as const)(
    'rechecks an open assignment only while the schedule remains authorized (%s)',
    async (state) => {
      const retired = state !== 'resumed'
      const { f, project, start, turn, workspaceId } = projectStart()
      dbh.db.update(rows).set({ status: 'success' }).where(eq(rows.id, turn.turnRef)).run()
      messages.finalizeSessionDelivery({
        requestSessionId: project.sessionId,
        requestMessageId: start.id,
        assistantMessageId: turn.turnRef,
        outcome: 'success'
      })
      if (state === 'retired during project pause')
        dbh.db
          .update(assistantProjectTable)
          .set({ state: 'paused' })
          .where(eq(assistantProjectTable.workspaceId, workspaceId))
          .run()
      if (retired) retireManagedScheduleContextsTx(dbh.db, f.sessionId)
      else {
        schedules.setEnabledTx(dbh.db, f.scope.taskId, false)
        await reconcileAssignments()
        expect(openAssignmentsTx(dbh.db)).toMatchObject([
          { assignment: { needsReview: false, reviewDeliveryId: null } }
        ])
        schedules.setEnabledTx(dbh.db, f.scope.taskId, true)
      }
      await reconcileAssignments()
      const assignment = dbh.db.select().from(assignments).where(eq(assignments.deliveryId, start.id)).get()
      if (retired) {
        expect(openAssignmentsTx(dbh.db)).toEqual([])
        expect(assignment).toMatchObject({ reviewDeliveryId: null, outcome: 'cancelled', needsReview: false })
        f.check(assignment!.finalDeliveryId!)
        await reconcileAssignments()
        expect(dbh.db.select().from(rows).where(eq(rows.deliveryInReplyTo, start.id)).all()).toHaveLength(1)
      } else {
        expect(assignment?.needsReview).toBe(false)
        const review = f.receipt(assignment!.reviewDeliveryId!)
        expect(review?.data.deliveryReplyAnchor).toBe(f.replyId)
        expect(review?.delivery?.projectEvent).toMatchObject({ kind: 'review', startId: start.id })
        expect(review?.deliveryStatus).toBe('accepted')
      }
    }
  )
  it('retains the project obligation while the original assigned turn is still running', async () => {
    const { f, turn, start } = projectStart()
    retireManagedScheduleContextsTx(dbh.db, f.sessionId)
    await reconcileAssignments()
    expect(openAssignmentsTx(dbh.db)).toMatchObject([{ assignment: { deliveryId: start.id, outcome: null } }])
    expect(f.receipt(start.id)?.deliveryTurnRef).toBe(turn.turnRef)
  })
  it('keeps the scheduled report and an ordinary report in separate reply choices on one project', async () => {
    const { f, project, start, turn, workspaceId } = projectStart()
    const ordinary = f.owner.next('ordinary-input', 'Prepare slides. Check slide numbers.')
    const item = await coordinateProject(ordinary, {
      project: workspaceId,
      message: 'Prepare slides.',
      acceptance: 'Check slide numbers.'
    })
    const scheduledChoices = listWorkTargets(turn).visible.assignments
    expect(scheduledChoices).toMatchObject([{ assignment_id: start.id, acceptance: 'Review project' }])
    expect(listWorkTargets(turn).visible.previousWork).toBeUndefined()
    dbh.db.update(rows).set({ status: 'success' }).where(eq(rows.id, turn.turnRef)).run()
    messages.finalizeSessionDelivery({
      requestSessionId: project.sessionId,
      requestMessageId: start.id,
      assistantMessageId: turn.turnRef,
      outcome: 'success'
    })
    const regular = project.receive(item.deliveryId)
    expect(listParentAssignments(regular).map((row) => row.acceptance)).toEqual(['Check slide numbers.'])
    const sent = await replyToParent(regular, { message: 'Slides verified.', final: true, outcome: 'success' })
    expect(f.receipt(sent.deliveryId)?.deliveryInReplyTo).toBe(item.deliveryId)
    expect(dbh.db.select().from(assignments).where(eq(assignments.deliveryId, start.id)).get()?.outcome).toBeNull()
  })
  it('keeps project progress and the single final on the same private turn', async () => {
    const { f, start, turn } = projectStart()
    dbh.db.update(rows).set({ status: 'success' }).where(eq(rows.id, f.replyId)).run()
    const doneEvent = {
      sessionId: f.sessionId,
      assistantMessageId: f.replyId,
      boundary: 'turn' as const,
      status: 'success' as const
    }
    expect(finishManagedScheduleTurn(doneEvent)).toBe(true)
    const progress = await replyToParent(turn, { message: 'In progress', final: false })
    expect(eligibleScheduledRunTx(dbh.db, f.sessionId)).toBeNull()
    f.check(progress.deliveryId)
    const reply = createCoordinatorTools(true).find((tool) => tool.name === 'reply')!
    const report = await reply.execute(
      turn,
      { message: 'In progress', final: false, needs_attention: true },
      new AbortController().signal
    )
    expect(JSON.parse(report.output)).toMatchObject({
      reported: true,
      message_id: progress.deliveryId,
      attention_queued: false
    })
    expect(eligibleScheduledRunTx(dbh.db, f.sessionId)).toBeNull()
    expect(f.receipt(progress.deliveryId)?.delivery?.projectEvent?.startId).toBe(start.id)
    const done = { message: 'Verified', final: true, outcome: 'success' as const }
    const final = await replyToParent(turn, done)
    expect(await replyToParent(turn, done)).toEqual(final)
    f.check(final.deliveryId)
    expect(f.receipt(final.deliveryId)?.deliveryInReplyTo).toBe(start.id)
    expect(eligibleScheduledRunTx(dbh.db, f.sessionId)?.review?.results).toEqual([
      { item: 1, status: 'success', text: 'Verified' }
    ])
    expect(f.verify().id).toBe(f.branch.contextId)
  })
})
