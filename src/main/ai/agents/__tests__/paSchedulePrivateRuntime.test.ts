import { randomUUID } from 'node:crypto'

import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import {
  seedCoordinatorTargetModel,
  seedCoordinatorTurn,
  seedLegacyScheduleWakeTx
} from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import type { InputDraft, SubmitResult } from '@cherrystudio/agent-runtime'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { assistantProjectTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentTaskRunService as runs } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import { reserveManagedScheduleContextTx } from '@data/services/managedScheduleContext'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import {
  assertScheduledReservationTx,
  finishManagedScheduleTurn,
  startManagedScheduleTurn,
  reconcileManagedScheduleTurn
} from '@main/ai/agents/paScheduleAdmission'
import {
  assertOwnerScheduleWakeTx,
  claimNextTurnScheduleAwareness,
  listOwnerScheduleRunStatus,
  pendingOwnerScheduleWakesTx,
  readOwnerScheduleAwareness
} from '@main/ai/agents/paScheduleAwareness'
import { changePaScheduleTx } from '@main/ai/agents/paScheduleRecovery'
import { requireScheduledScopeTx } from '@main/ai/agents/paScheduleRuns'
import { reconcileOwnerScheduleWake } from '@main/ai/agents/paScheduleWake'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { dispatchWork } from '@main/ai/agentSession/coordinatorDispatch'
import { onCoordinatorEvent } from '@main/ai/agentSession/coordinatorEvents'
import * as nativeContext from '@main/ai/agentSession/durableNativeContext'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { assertRecordedScheduleReply, requireScheduleRoot } from '@main/ai/runtime/piDurable/managedScheduleRoot'
import { PiDurableRuntimeConnection } from '@main/ai/runtime/piDurable/PiDurableRuntimeConnection'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

describe('private scheduled execution and work-owner wake', () => {
  const dbh = setupTestDatabase()
  const now = Date.parse('2026-12-18T01:00:00Z')
  const runId = 'scheduled-run'

  afterEach(() => {
    vi.restoreAllMocks()
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  async function seed(workspaceId?: string) {
    const executor = seedCoordinatorTurn(dbh.db)
    dbh.db
      .insert(agentTable)
      .values({
        id: 'worker',
        model: seedCoordinatorTargetModel(dbh.db),
        type: 'pi-durable',
        name: 'Worker',
        instructions: '',
        orderKey: 'a0'
      })
      .run()
    const origin = executor.next('assign', 'Prepare the weekly report.')
    const work = await dispatchWork(origin, {
      target_agent_id: 'worker',
      workspace_id: workspaceId,
      message: 'Prepare the weekly report.',
      item: 1
    })
    const plan: PaPlan = {
      revision: 1,
      owner: 'work',
      ownerWorkRef: work.workRef,
      ownerSessionId: work.sessionId,
      reportSessionId: executor.sessionId,
      targetAuthoritySessionId: executor.sessionId,
      originSessionId: executor.sessionId,
      originSourceRef: origin.sourceRef,
      operationKey: 'save',
      intentDigest: 'digest',
      execution: 'coordinate',
      targetAgentId: executor.agentId,
      targetSessionId: executor.sessionId,
      awareness: 'wake',
      delivery: 'silent',
      instruction: 'Private coordinator instruction',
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
      .insert(agentTaskRunTable)
      .values({
        id: runId,
        taskId: task.id,
        agentId: executor.agentId,
        targetSessionId: executor.sessionId,
        planRevision: 1,
        trigger: 'schedule',
        status: 'queued',
        scheduledAt: now,
        handoffAt: now
      })
      .run()
    return { executor, work, task, plan }
  }

  function reserve(sessionId: string, wake = false, occurrenceId = runId) {
    return application.get('DbService').withWriteTx((tx) => {
      const scope = requireScheduledScopeTx(tx, sessionId, occurrenceId)
      const branch = reserveManagedScheduleContextTx(tx, sessionId, scope)
      const inputMessageId = randomUUID()
      const assistantMessageId = randomUUID()
      messages.saveMessagesTx(tx, {
        sessionId,
        ...branch,
        managedScheduleRunId: occurrenceId,
        messages: [
          {
            id: inputMessageId,
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'Private input' }] }
          },
          { id: assistantMessageId, role: 'assistant', status: 'pending', data: { parts: [] } }
        ]
      })
      const refs = { userMessageId: inputMessageId, assistantMessageId }
      if (wake) seedLegacyScheduleWakeTx(tx, sessionId, occurrenceId, refs)
      else {
        const { run } = assertScheduledReservationTx(tx, sessionId, occurrenceId)
        expect(runs.claimManagedRunTx(tx, run, refs, now)).toBe(true)
        messages.linkReplyTx(tx, sessionId, [inputMessageId], assistantMessageId)
      }
      return {
        sessionId,
        headless: true,
        managedScheduleWake: wake,
        managedSchedule: { runId: occurrenceId, inputMessageId, assistantMessageId }
      }
    })
  }

  function bind(request: ReturnType<typeof reserve>) {
    const root = requireScheduleRoot(request)
    const current = contexts.bindContext(root.id, '1')
    messages.bindInputContextTx(dbh.db, request.sessionId, request.managedSchedule.inputMessageId, root.id)
    return current
  }

  function finish(request: ReturnType<typeof reserve>) {
    const { run } = assertScheduledReservationTx(dbh.db, request.sessionId, runId, request.managedSchedule)
    runs.markManagedExecutionStartedTx(dbh.db, run.id, request.managedSchedule.inputMessageId, now)
    messages.saveMessage({
      sessionId: request.sessionId,
      message: {
        id: request.managedSchedule.assistantMessageId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Private result' }] }
      }
    })
    expect(runs.finishManagedRunTx(dbh.db, run, 'completed')).toBe(true)
  }

  function idleRuntime() {
    const runtime = {
      isSessionBusy: () => false,
      isDeliverySettlementPending: () => false,
      recoverPendingReplies: vi.fn(async () => {}),
      releaseUnacceptedScheduleInput: vi.fn(async () => false),
      resumeBoundScheduleInput: vi.fn(async () => true)
    }
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    return runtime
  }
  const listener = {
    id: 'test',
    onChunk: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    onPaused: vi.fn(),
    isAlive: () => true
  }

  function seedModel() {
    dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', isEnabled: true, orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'test::model',
        providerId: 'test',
        modelId: 'model',
        name: 'Test',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db.update(agentTable).set({ model: 'test::model' }).run()
  }

  it.each([
    ['rejected', 'skipped', 2],
    ['unsupported', 'skipped', 2],
    ['queued', 'skipped', 2],
    ['transport', 'failed', 3],
    ['unknown', 'skipped', 2],
    ['unknown', 'failed', 3],
    ['failed', 'failed', 3],
    ['completed', 'completed', 0]
  ] as const)('settles a scheduled submission from %s to %s once', async (result, expected, failures) => {
    const { executor, task } = await seed()
    seedModel()
    const sessionId = executor.sessionId
    const manager = new AiStreamManager()
    const runtime = new AgentSessionRuntimeService()
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    MockApplicationUtils.setService('AiStreamManager', manager)
    MockApplicationUtils.setService('AgentSessionDeliveryService', { isWriteQuiesced: false })
    MockApplicationUtils.setService('AiService', {
      streamText: ({
        runtime: turn,
        requestOptions
      }: {
        runtime: { sessionId: string; turnId: string }
        requestOptions: { signal: AbortSignal }
      }) => runtime.openTurnStream({ ...turn, signal: requestOptions.signal })
    })
    MockApplicationUtils.setService('JobManager', { syncJobScheduleTimerById: vi.fn() })
    const saved = () => runs.getManagedRunTx(dbh.db, runId)!
    const count = () => schedules.getById(task.id)?.metadata.paExecutionFailures
    schedules.setMetadataTx(dbh.db, task.id, { ...task.metadata, paExecutionFailures: { revision: 1, count: 2 } })
    const terminal = vi.fn(finishManagedScheduleTurn)
    const subscription = runtime.onTurnTerminal(terminal)
    const submitted = vi.fn()
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      validateSession: () => {},
      connect: async (request) => {
        const root = contexts.bindContext(requireScheduleRoot(request).id, '1')
        contexts.bindDurableStore(root.durableStoreId!)
        const connection = new PiDurableRuntimeConnection(request, undefined!)
        const submitTurn = async ({ inputId }: InputDraft): Promise<SubmitResult> => {
          submitted(inputId, saved().executionStartedAt)
          if (result === 'unknown')
            connection.events.push({
              type: 'input-state',
              contextId: root.id,
              input: { inputId, facts: ['dispatch-started'] }
            })
          if (result === 'transport') {
            connection.events.push({
              type: 'input-state',
              contextId: root.id,
              input: { inputId, facts: ['accepted', 'placed'] }
            })
            connection.events.push({ type: 'error', error: new Error('Observation lost') })
            return { status: 'acknowledged', inputId, facts: ['accepted', 'placed'] }
          }
          if (result === 'queued') {
            connection.events.push({
              type: 'turn-complete',
              nativeRun: { contextId: root.id, inputs: [{ inputId, facts: ['accepted'], outcome: 'unanswered' }] }
            })
            return { status: 'acknowledged', inputId, facts: ['accepted', 'queued'] }
          }
          if (result === 'completed') {
            connection.events.push({
              type: 'message-projection',
              projection: {
                contextId: root.id,
                messages: [{ id: 'answer', role: 'assistant', parts: [{ type: 'text', text: 'Checked.' }] }],
                live: ['answer'],
                replaces: {},
                removed: []
              }
            })
          }
          if (result === 'failed' || result === 'completed') {
            connection.events.push({
              type: 'turn-complete',
              nativeRun: { contextId: root.id, inputs: [{ inputId, facts: ['accepted', 'placed'], outcome: result }] }
            })
            return { status: 'acknowledged', inputId, facts: ['accepted', 'placed'] }
          }
          return {
            status: result,
            inputId,
            error: { operation: 'submit', code: 'test', message: 'Submission unavailable' }
          }
        }
        Object.assign(connection, {
          context: root,
          handle: { thread: { id: '1', backendId: root.durableStoreId }, durable: { submitTurn } }
        })
        return connection
      }
    })
    await manager._doInit()
    onTestFinished(async () => {
      subscription.dispose()
      await runtime.closeSession(sessionId)
      await manager._doStop()
    })
    messages.selectBranch(sessionId, 'assign-reply')
    const started = await startManagedScheduleTurn({ sessionId, runId, subscriber: listener, stillNext: () => true })
    expect(started).toBe(true)
    const { inputMessageId, assistantMessageId } = saved()
    await manager.drainRuntimeReply(buildAgentSessionTopicId(sessionId), assistantMessageId!)
    expect(submitted).toHaveBeenCalledExactlyOnceWith(inputMessageId, null)
    const reply = () => messages.getSessionMessage(sessionId, assistantMessageId!)
    if (result === 'unknown' || result === 'transport') {
      await runtime.closeSession(sessionId)
      expect(saved()).toMatchObject({
        status: 'running',
        executionStartedAt: result === 'unknown' ? null : expect.any(Number)
      })
      expect(reply().status).toBe('pending')
      expect(terminal).not.toHaveBeenCalled()
      expect(count()).toEqual({ revision: 1, count: 2 })
      const contextId = messages.inputBinding(sessionId, inputMessageId!)!.contextId
      const request = {
        modelId: 'test::model',
        headless: true,
        managedSchedule: { runId, inputMessageId, assistantMessageId }
      }
      const submissionByRequest = vi.fn(async () =>
        expected === 'failed'
          ? {
              type: 'input',
              id: 2,
              conversationId: 1,
              status: 'unanswered',
              reason: 'model_error',
              entry: 3
            }
          : undefined
      )
      const empty = async () => ({ items: [] })
      let verified = false
      const storage = {
        conversation: async () => ({ id: 1 }),
        findDocument: async () => ({ id: 1 }),
        document: async () => ({ version: 1, value: { contextId: verified ? contextId : 'another-context', request } }),
        submissionByRequest,
        scanEntries: empty,
        scanSubmissions: empty,
        scanTasks: empty,
        close: async () => {}
      }
      const open = vi
        .spyOn(nativeContext, 'openDurableStorage')
        .mockResolvedValue(storage as unknown as Awaited<ReturnType<typeof nativeContext.openDurableStorage>>)
      await reconcileManagedScheduleTurn(sessionId, listener, () => true)
      expect(saved().status).toBe('running')
      expect(submissionByRequest).not.toHaveBeenCalled()
      verified = true
      await reconcileManagedScheduleTurn(sessionId, listener, () => true)
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ id: contexts.context(contextId!).durableStoreId }),
        'ro'
      )
      expect(submissionByRequest).toHaveBeenCalledWith(1, inputMessageId, expect.anything())
    }
    expect(saved().status).toBe(expected)
    expect(reply().status).toBe(expected === 'completed' ? 'success' : 'error')
    await reconcileManagedScheduleTurn(sessionId, listener, () => true)
    if (terminal.mock.calls.length) finishManagedScheduleTurn(terminal.mock.calls[0][0])
    expect(submitted).toHaveBeenCalledTimes(1)
    expect(count()).toEqual({ revision: 1, count: failures })
    expect(schedules.getById(task.id)?.enabled).toBe(failures < 3)
  })

  it.each(['next_turn', 'wake'] as const)(
    'routes work-owned %s status only to the reporting coordinator on the current branch',
    async (awareness) => {
      const { executor, work, task, plan } = await seed()
      schedules.update(task.id, {
        metadata: {
          paPlan: { ...plan, awareness, execution: 'remind', targetSessionId: undefined, targetAgentId: undefined }
        }
      })
      dbh.db
        .update(agentTaskRunTable)
        .set({ status: 'completed', finishedAt: now })
        .where(eq(agentTaskRunTable.id, runId))
        .run()
      const { sessionId, deliveryId } = work
      const reply = messages.saveMessage({
        sessionId,
        parentId: deliveryId,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      dbh.db
        .update(agentSessionMessageTable)
        .set({ deliveryStatus: 'delivering', deliveryTurnRef: reply.id, replyId: reply.id })
        .where(eq(agentSessionMessageTable.id, deliveryId))
        .run()
      const worker = { sessionId, inputId: deliveryId, turnRef: reply.id, interactive: false }
      expect(listOwnerScheduleRunStatus(worker)).toEqual([])
      claimNextTurnScheduleAwareness(worker)
      expect(runs.getManagedRunTx(dbh.db, runId)?.ownerAwarenessInputId).toBeNull()

      const turn = executor.next('check')
      const input = { sessionId: executor.sessionId, inputId: turn.sourceRef, turnRef: turn.turnRef, interactive: true }
      const status = () => readOwnerScheduleAwareness(input.sessionId, input.inputId, turn.contextId)
      expect(listOwnerScheduleRunStatus(input)).toMatchObject([{ run_id: runId }])
      claimNextTurnScheduleAwareness(input)
      expect(status()).toMatchObject([{ run_id: runId }])
      const sibling = messages.saveMessage({
        sessionId,
        parentId: seedSessionRoot(dbh.db, sessionId),
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Other branch' }] } }
      })
      messages.selectBranch(sessionId, sibling.id)
      expect(listOwnerScheduleRunStatus(input)).toEqual([])
      expect(status()).toEqual([])
    }
  )

  it('revokes global access when a work plan loses its project but the workspace survives', async () => {
    const workspaceId = agentWorkspaceService.findOrCreateByPath('/tmp/pa-removed-project').id
    pa.enableProject({ workspaceId })
    const { executor, task, plan } = await seed(workspaceId)
    schedules.update(task.id, {
      metadata: {
        paPlan: { ...plan, workspaceId, execution: 'remind', targetSessionId: undefined, targetAgentId: undefined }
      }
    })
    dbh.db
      .update(agentTaskRunTable)
      .set({ status: 'completed', finishedAt: now })
      .where(eq(agentTaskRunTable.id, runId))
      .run()
    const turn = executor.next('check', undefined, (sessionId, id) =>
      publications.recordInputTx(dbh.db, sessionId, id, undefined, workspaceId)
    )
    const input = { sessionId: executor.sessionId, inputId: turn.sourceRef, turnRef: turn.turnRef, interactive: true }
    expect(listOwnerScheduleRunStatus(input)).toMatchObject([{ run_id: runId }])
    claimNextTurnScheduleAwareness(input)
    expect(runs.getManagedRunTx(dbh.db, runId)?.ownerAwarenessInputId).toBe(input.inputId)
    dbh.db.delete(assistantProjectTable).where(eq(assistantProjectTable.workspaceId, workspaceId)).run()
    expect(listOwnerScheduleRunStatus(input)).toEqual([])
    expect(readOwnerScheduleAwareness(input.sessionId, input.inputId, turn.contextId)).toEqual([])
  })

  it('does not repeat a work plan execution already accepted by its reporting coordinator', async () => {
    const { executor } = await seed()
    const execution = reserve(executor.sessionId)
    bind(execution)
    finish(execution)
    dbh.db
      .update(agentSessionMessageTable)
      .set({ nativeInputId: 'accepted' })
      .where(eq(agentSessionMessageTable.id, execution.managedSchedule.inputMessageId))
      .run()
    const turn = executor.next('check')
    const input = { sessionId: executor.sessionId, inputId: turn.sourceRef, interactive: true }
    expect(listOwnerScheduleRunStatus(input)).toMatchObject([{ run_id: runId }])
    claimNextTurnScheduleAwareness(input)
    expect(runs.getManagedRunTx(dbh.db, runId)?.ownerAwarenessInputId).toBeNull()
  })

  it('signals only the reporting coordinator once when recovery finds a missing execution reply', async ({
    onTestFinished
  }) => {
    const { executor } = await seed()
    const { managedSchedule } = reserve(executor.sessionId)
    runs.markManagedExecutionStartedTx(dbh.db, runId, managedSchedule.inputMessageId, now)
    dbh.db
      .delete(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, managedSchedule.assistantMessageId))
      .run()
    idleRuntime()
    const seen = vi.fn()
    const subscription = onCoordinatorEvent((event) => {
      if (event.kind === 'schedule') seen(event.sessionId, event.ref, runs.getManagedRunTx(dbh.db, event.ref)?.status)
    })
    onTestFinished(() => subscription.dispose())
    await reconcileManagedScheduleTurn(executor.sessionId, listener, () => true)
    await reconcileManagedScheduleTurn(executor.sessionId, listener, () => true)
    expect(runs.getManagedRunTx(dbh.db, runId)?.reasonCode).toBe('turn-unavailable')
    expect(seen).toHaveBeenCalledExactlyOnceWith(executor.sessionId, runId, 'interrupted')
  })

  it.each(['removed', 'revised'] as const)('retires a %s reservation without wedging the next input', async (state) => {
    const { executor, task, plan } = await seed()
    const sessionId = executor.sessionId
    const request = reserve(sessionId)
    const bound = state === 'removed' ? bind(request) : undefined
    const runtime = idleRuntime()
    if (state === 'removed') {
      dbh.db.transaction((tx) =>
        changePaScheduleTx(tx, { id: task.id, expectedRevision: 1, action: 'remove' }, () => true, now)
      )
    } else {
      schedules.update(task.id, { metadata: { paPlan: { ...plan, revision: 2 } } })
    }
    if (bound) {
      expect(() => requireScheduleRoot(request, bound, true)).toThrow()
      expect(() => assertRecordedScheduleReply(request, bound)).not.toThrow()
      expect(() => assertRecordedScheduleReply(request, { ...bound, durableStoreId: randomUUID() })).toThrow()
    }
    expect(await reconcileManagedScheduleTurn(sessionId, listener, () => true)).toBe(false)
    expect(runs.hasRunningManagedPlanTx(dbh.db, task.id)).toBe(false)
    expect(messages.getSessionMessage(sessionId, request.managedSchedule.assistantMessageId).status).toBe('paused')
    expect(runs.getManagedRunTx(dbh.db, runId)).toMatchObject({
      status: state === 'removed' ? 'interrupted' : 'cancelled',
      report: 'none'
    })
    expect(runtime.recoverPendingReplies).toHaveBeenCalledTimes(state === 'removed' ? 1 : 0)
    expect(runtime.resumeBoundScheduleInput).not.toHaveBeenCalled()
    expect(runtime.releaseUnacceptedScheduleInput).not.toHaveBeenCalled()
  })

  it('keeps a paused reservation and reopens only its bound store when resumed', async () => {
    const { executor, task } = await seed()
    const sessionId = executor.sessionId
    const request = reserve(sessionId)
    bind(request)
    const runtime = idleRuntime()
    schedules.setEnabled(task.id, false)
    expect(await reconcileManagedScheduleTurn(sessionId, listener, () => true)).toBe(false)
    expect(runtime.resumeBoundScheduleInput).not.toHaveBeenCalled()
    expect(runs.hasRunningManagedPlanTx(dbh.db, task.id)).toBe(true)
    schedules.setEnabled(task.id, true)
    expect(await reconcileManagedScheduleTurn(sessionId, listener, () => false)).toBe(true)
    expect(runtime.resumeBoundScheduleInput).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      request.managedSchedule.inputMessageId,
      request.managedSchedule.assistantMessageId
    )
    expect(runs.getManagedRunTx(dbh.db, runId)).toMatchObject({
      status: 'running',
      inputMessageId: request.managedSchedule.inputMessageId,
      assistantMessageId: request.managedSchedule.assistantMessageId
    })
  })

  it.each(['execution', 'wake', 'restart'] as const)(
    'preserves user priority before replaying an unbound reservation (%s)',
    async (kind) => {
      const { executor, work } = await seed()
      const execution = reserve(executor.sessionId)
      if (kind === 'wake') {
        bind(execution)
        finish(execution)
      }
      const { sessionId, managedSchedule } = kind === 'wake' ? reserve(work.sessionId, true) : execution
      const queued =
        kind === 'restart'
          ? messages.saveMessage({
              sessionId,
              coordinatorInput: {},
              message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Resume me first' }] } }
            })
          : undefined
      seedModel()
      const manager = new AiStreamManager()
      const runtime = new AgentSessionRuntimeService()
      const delivery = new AgentSessionDeliveryService()
      MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
      MockApplicationUtils.setService('AiStreamManager', manager)
      MockApplicationUtils.setService('AgentSessionDeliveryService', delivery)
      const topic = buildAgentSessionTopicId(sessionId)
      const foreground = vi.spyOn(manager, 'hasPendingSessionUser').mockReturnValue(false)
      vi.spyOn(manager, 'hasLiveStream').mockImplementation((id) => id !== topic)
      vi.spyOn(manager, 'send').mockReturnValue({ mode: 'started', activeExecutions: [] })
      const beginTurn = vi.spyOn(runtime, 'beginTurn').mockImplementation((turn) => ({
        turnId: turn.assistantMessageId,
        listeners: [],
        abortController: new AbortController()
      }))
      const prepare = vi.spyOn(runtime, 'prepareBranch').mockResolvedValue(undefined)
      if (!queued)
        prepare.mockImplementationOnce(async () => {
          foreground.mockImplementation((id) => id === topic)
        })
      vi.spyOn(runtime, 'whenStartupRecoverySettles').mockResolvedValue()
      await manager._doInit()
      await delivery._doInit()
      try {
        await delivery._doAllReady()
        await delivery.drainSessionQueues([executor.sessionId, work.sessionId])
        expect(prepare).toHaveBeenCalled()
        const started = beginTurn.mock.calls.map(([turn]) => turn.userMessage?.id)
        expect(started).not.toContain(managedSchedule.inputMessageId)
        expect(started).not.toContain(work.deliveryId)
        expect(started).toEqual(queued ? [queued.id] : [])
        foreground.mockReturnValue(false)
        delivery.kick(sessionId)
        await delivery.drainSessionQueues([sessionId])
        expect(beginTurn).toHaveBeenCalledTimes(started.length + 1)
        expect(beginTurn).toHaveBeenLastCalledWith(
          expect.objectContaining({
            sessionId,
            managedScheduleRunId: runId,
            assistantMessageId: managedSchedule.assistantMessageId,
            userMessage: expect.objectContaining({ id: managedSchedule.inputMessageId })
          })
        )
      } finally {
        await delivery._doStop()
        await manager._doStop()
      }
    }
  )

  it('resumes only the reserved native store behind a ready user input', async () => {
    BaseService.resetInstances()
    const { executor } = await seed()
    const sessionId = executor.sessionId
    const request = reserve(sessionId)
    const root = bind(request)
    const driver = new PiDurableRuntimeDriver()
    const recover = vi.spyOn(driver, 'recoverBackend').mockResolvedValue()
    const submit = vi.spyOn(driver, 'connect')
    runtimeDriverRegistry.register(driver)
    const runtime = new AgentSessionRuntimeService()
    const foreground = vi.fn(() => true)
    MockApplicationUtils.setService('AiStreamManager', {
      withDispatchLock: async (_id: string, operation: () => Promise<unknown>) => operation(),
      whenTerminalDispatchSettled: async () => {},
      hasPendingSessionUser: foreground,
      hasUnsettledTopicWork: () => false
    })
    contexts.markDurableStoreRecoveryCheck(root.durableStoreId!, true)
    const another = contexts.createDurableStoreTx(dbh.db, randomUUID() + '.sqlite', 'creating')
    contexts.markDurableStoreRecoveryCheck(another.id, true)
    const resume = () =>
      runtime.resumeBoundScheduleInput(
        sessionId,
        request.managedSchedule.inputMessageId,
        request.managedSchedule.assistantMessageId
      )
    await resume()
    expect(recover).not.toHaveBeenCalled()
    foreground.mockReturnValue(false)
    await resume()
    expect(recover.mock.calls.map(([store]) => store.id)).toEqual([root.durableStoreId])
    expect(submit).not.toHaveBeenCalled()
  })

  it('recovers a prior wake even while a newer reservation is paused on the same owner', async () => {
    const { executor, task, work, plan } = await seed()
    const exec = reserve(executor.sessionId)
    bind(exec)
    finish(exec)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const first = reserve(work.sessionId, true)
    bind(first)
    schedules.setEnabled(task.id, false)
    const other = schedules.create({
      type: 'agent.task',
      name: 'second-plan',
      trigger: { kind: 'interval', ms: 60000 },
      jobInputTemplate: {},
      metadata: { paPlan: { ...plan, operationKey: 'other' } },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    dbh.db
      .insert(agentTaskRunTable)
      .values({
        id: 'other',
        taskId: other.id,
        agentId: executor.agentId,
        targetSessionId: executor.sessionId,
        planRevision: 1,
        trigger: 'schedule',
        status: 'completed',
        scheduledAt: now + 1,
        handoffAt: now + 1,
        executionStartedAt: now + 1,
        finishedAt: now + 2
      })
      .run()
    clock.mockReturnValue(now + 3)
    const second = reserve(work.sessionId, true, 'other')
    schedules.setEnabled(other.id, false)
    schedules.setEnabled(task.id, true)
    const runtime = idleRuntime()
    expect(await reconcileOwnerScheduleWake(work.sessionId, listener, () => false)).toBe(true)
    expect(runtime.resumeBoundScheduleInput).toHaveBeenCalledExactlyOnceWith(
      work.sessionId,
      first.managedSchedule.inputMessageId,
      first.managedSchedule.assistantMessageId
    )
    expect(messages.getSessionMessage(work.sessionId, second.managedSchedule.assistantMessageId).status).toBe('pending')
    schedules.setEnabled(task.id, false)
    schedules.setEnabled(other.id, true)
    bind(second)
    runtime.resumeBoundScheduleInput.mockClear()
    expect(await reconcileOwnerScheduleWake(work.sessionId, listener, () => false)).toBe(true)
    expect(runtime.resumeBoundScheduleInput).toHaveBeenCalledExactlyOnceWith(
      work.sessionId,
      second.managedSchedule.inputMessageId,
      second.managedSchedule.assistantMessageId
    )
  })

  it('holds an unsubmitted owner wake on pause and retains the exact reservation', async () => {
    const { executor, work, task } = await seed()
    const request = reserve(executor.sessionId)
    bind(request)
    finish(request)
    const wake = reserve(work.sessionId, true)
    idleRuntime()
    schedules.setEnabled(task.id, false)
    expect(await reconcileOwnerScheduleWake(work.sessionId, listener, () => true)).toBe(false)
    expect(pendingOwnerScheduleWakesTx(dbh.db, work.sessionId)).toEqual([wake.managedSchedule])
    schedules.setEnabled(task.id, true)
    expect(requireScheduleRoot(wake).sessionId).toBe(work.sessionId)
  })

  it('keeps a retry on the original input and rejects that execution after handoff to the owner', async () => {
    const { executor, work, task } = await seed()
    expect(() => requireScheduledScopeTx(dbh.db, work.sessionId, runId)).toThrow()
    const request = reserve(executor.sessionId)
    const root = bind(request)
    const replay = () => requireScheduleRoot(request, root, true)
    expect(replay().id).toBe(root.id)
    expect(() => reserve(executor.sessionId)).toThrow()
    schedules.setEnabled(task.id, false)
    expect(replay).toThrow(/not found/i)
    schedules.setEnabled(task.id, true)
    expect(() => requireScheduleRoot(request, { ...root, durableStoreId: randomUUID() }, true)).toThrow(
      /different native root/i
    )
    expect(() =>
      requireScheduleRoot(
        { ...request, managedSchedule: { ...request.managedSchedule, assistantMessageId: randomUUID() } },
        root,
        true
      )
    ).toThrow()
    expect(replay().id).toBe(root.id)
    finish(request)
    expect(replay).toThrow()
    expect(() => requireScheduledScopeTx(dbh.db, executor.sessionId, runId)).toThrow()
    const wake = reserve(work.sessionId, true)
    const owner = bind(wake)
    expect(owner.durableStoreId).not.toBe(root.durableStoreId)
    expect(() => requireScheduleRoot(wake, root, true)).toThrow()
    expect(requireScheduleRoot(wake, owner, true).id).toBe(owner.id)
  })

  it('authorizes a private wake against the selected work branch and revokes both status and replay on a sibling', async () => {
    const { work, executor } = await seed()
    const { sessionId, deliveryId } = work
    const execution = reserve(executor.sessionId)
    bind(execution)
    finish(execution)
    const request = reserve(sessionId, true)
    const root = bind(request)
    const ref = request.managedSchedule
    const retry = () => assertOwnerScheduleWakeTx(dbh.db, sessionId, runId, ref)
    const status = () => readOwnerScheduleAwareness(sessionId, ref.inputMessageId, root.id)
    expect(retry().run.id).toBe(runId)
    expect(getAgentSessionHead(dbh.db, sessionId)).toBe(deliveryId)
    expect(status()).toMatchObject([{ status: 'completed' }])
    const sibling = messages.saveMessage({
      sessionId,
      parentId: seedSessionRoot(dbh.db, sessionId),
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Ordinary message' }] } }
    })
    messages.selectBranch(sessionId, sibling.id)
    expect(status()).toEqual([])
    expect(() => requireScheduledScopeTx(dbh.db, sessionId, runId)).toThrow(/not found/i)
    expect(retry).toThrow()
    expect(() => requireScheduleRoot(request, root, true)).toThrow()
    const publicRoot = prepareDurableBranch(sessionId, sibling.id)
    expect(publicRoot.durableStoreId).not.toBe(root.durableStoreId)
    const history = await readSessionHistory(sessionId, sibling.id, publicRoot.id, true)
    expect(JSON.stringify(history)).toContain('Ordinary message')
    expect(JSON.stringify(history)).not.toContain('Private input')
    expect(await readSessionHistory(sessionId, ref.assistantMessageId, publicRoot.id, true)).toBeUndefined()
    expect(readOwnerScheduleAwareness(sessionId, ref.inputMessageId, publicRoot.id)).toEqual([])
    messages.selectBranch(sessionId, deliveryId)
    expect(pendingOwnerScheduleWakesTx(dbh.db, sessionId)).toEqual([ref])
    expect(retry().run.id).toBe(runId)
    expect(requireScheduleRoot(request, root, true).id).toBe(root.id)
    expect(status()).toMatchObject([{ status: 'completed' }])
  })
})
