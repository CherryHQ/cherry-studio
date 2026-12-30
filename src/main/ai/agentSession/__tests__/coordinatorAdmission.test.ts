import { tmpdir } from 'node:os'
import path from 'node:path'

import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorReceipt } from '@test-helpers/db/coordinatorReceipt'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeEvent } from '@main/ai/runtime/types'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { Emitter } from '@main/core/lifecycle/event'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ErrorCode } from '@shared/data/api/errors'
import { createUniqueModelId, MODEL_CAPABILITY } from '@shared/data/types/model'
import { AsyncEventQueue } from '@shared/utils/async'

import { AgentSessionDeliveryService } from '../AgentSessionDeliveryService'
import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { onCoordinatorEvent } from '../coordinatorEvents'
import { coordinatorService } from '../CoordinatorService'

const input = (text: string) => ({ userMessageParts: [{ type: 'text' as const, text }] })
const subscriber = { id: 'owner', isAlive: () => true, onChunk() {}, onError() {}, onDone() {}, onPaused() {} }

describe('coordinator admission through Main', () => {
  const dbh = setupTestDatabase()
  let sessionId: string
  let manager: AiStreamManager
  let delivery: AgentSessionDeliveryService
  let runtime: AgentSessionRuntimeService
  const launched: Parameters<AgentSessionRuntimeService['beginTurn']>[0][] = []
  let busy = false
  const idle = new Emitter<{ sessionId: string }>()
  beforeEach(async () => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      validateSession: async () => {},
      connect: async () => {
        throw Error('unexpected connection')
      }
    })
    const model = createUniqueModelId('pa-provider', 'model')
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'pa-provider', name: 'PA', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: model,
        providerId: 'pa-provider',
        modelId: 'model',
        name: 'model',
        orderKey: 'a0',
        capabilities: [],
        supportsStreaming: true
      })
      .run()
    const binding = pa.ensureGlobal()
    sessionId = binding.mainSessionId
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', model)
    launched.length = 0
    busy = false
    manager = new AiStreamManager()
    runtime = new AgentSessionRuntimeService()
    MockApplicationUtils.setService('AiStreamManager', manager)
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    vi.spyOn(runtime, 'prepareBranch').mockResolvedValue(undefined)
    vi.spyOn(runtime, 'isSessionBusy').mockImplementation(() => busy)
    vi.spyOn(runtime, 'beginTurn').mockImplementation((turn) => {
      launched.push(turn)
      busy = true
      return { turnId: turn.assistantMessageId, listeners: [], abortController: new AbortController() }
    })
    vi.spyOn(manager, 'send').mockReturnValue({ mode: 'started', activeExecutions: [] })
    vi.spyOn(runtime, 'onRuntimeIdle').mockImplementation(idle.event)
    await manager._doInit()
    delivery = new AgentSessionDeliveryService()
    MockApplicationUtils.setService('AgentSessionDeliveryService', delivery)
    await delivery._doInit()
  })
  afterEach(async () => {
    await delivery?._doStop()
    await manager?._doStop()
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    MockMainPreferenceServiceUtils.resetMocks()
    runtimeDriverRegistry.clearForTest()
    BaseService.resetInstances()
  })

  const workerResult = (anchor?: string) => seedCoordinatorReceipt(dbh.db, sessionId, { anchor })

  function parts(text: string) {
    return { parts: input(text).userMessageParts }
  }

  function addSecondModel() {
    const model = createUniqueModelId('pa-provider', 'changed')
    dbh.db
      .insert(userModelTable)
      .values({
        id: model,
        providerId: 'pa-provider',
        modelId: 'changed',
        name: 'changed',
        orderKey: 'a1',
        capabilities: [],
        supportsStreaming: true
      })
      .run()
    return model
  }

  function enableReasoning() {
    dbh.db
      .update(userModelTable)
      .set({
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: { controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }] }
      })
      .run()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.reasoning_effort', 'high')
  }

  it.each(['global', 'project'])(
    'compacts an idle %s coordinator with the current shared model and effort',
    async (scope) => {
      const next = addSecondModel()
      enableReasoning()
      const workspaceId = scope === 'project' ? workspaces.findOrCreateByPath(tmpdir()).id : undefined
      if (workspaceId) pa.enableProject({ workspaceId })
      const id = workspaceId ? pa.ensureProjectCoordinator(workspaceId).mainSessionId : sessionId
      const compacted: string[] = []
      runtimeDriverRegistry.register({
        type: 'pi-durable',
        validateSession() {},
        async connect({ modelId, reasoningEffort }) {
          const events = new AsyncEventQueue<AgentRuntimeEvent>()
          return {
            events,
            send: vi.fn(),
            close: async () => events.close(),
            reconcile: async (target) =>
              target.modelId === modelId && target.reasoningEffort === reasoningEffort ? 'current' : 'rebuild',
            compact: async () => {
              compacted.push(`${modelId}/${reasoningEffort}`)
              return { status: 'confirmed', value: { compacted: false } }
            }
          }
        }
      })
      vi.mocked(runtime.beginTurn).mockRestore()
      vi.mocked(runtime.isSessionBusy).mockRestore()
      vi.mocked(runtime.prepareBranch).mockRestore()
      const compact = () => runtime.runSlashCommand(id, '/compact', undefined, undefined, 'compact')
      try {
        await coordinatorService.submit({ ...input('first'), coordinatorWorkspaceId: workspaceId }, subscriber)
        await expect(compact()).resolves.toMatchObject({ accepted: false })
        runtime.markTurnTerminal(id, 'success')
        await expect(compact()).resolves.toMatchObject({ accepted: true })
        MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', next)
        MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.reasoning_effort', 'low')
        await expect(compact()).resolves.toMatchObject({ accepted: true })
        expect(compacted).toEqual(['pa-provider::model/high', 'pa-provider::changed/low'])
        MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', '')
        await expect(compact()).resolves.toMatchObject({ accepted: false })
        expect(compacted).toHaveLength(2)
      } finally {
        await runtime.closeSession(id)
      }
    }
  )

  it('uses the shared effort for an omitted selection and resolves explicit choices on the final model', async () => {
    enableReasoning()
    await coordinatorService.submit(input('implicit'), subscriber)
    expect(launched[0].reasoningEffort).toBe('high')
    busy = false
    await coordinatorService.submit({ ...input('explicit'), reasoningEffort: 'low' }, subscriber)
    expect(launched[1].reasoningEffort).toBe('low')
    busy = false
    const model = addSecondModel()
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', model)
    })
    await coordinatorService.submit({ ...input('new model'), reasoningEffort: 'high' }, subscriber)
    expect(launched[2]).toMatchObject({ modelId: model, reasoningEffort: 'default' })
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.personal_assistant.reasoning_effort')).toBe(
      'high'
    )
  })

  it.each([false, true])(
    'recovers the accepted model and effort after changing both selections (follow-up %s)',
    async (followUp) => {
      enableReasoning()
      const other = addSecondModel()
      busy = true
      await coordinatorService.submit({ ...input('queued'), followUp }, subscriber)
      const queued = messages.getPendingCoordinatorInput(sessionId)!
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', other)
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.reasoning_effort', 'low')
      busy = false
      await coordinatorService.recover(sessionId, subscriber)
      expect(launched).toHaveLength(1)
      expect(launched[0]).toMatchObject({
        userMessage: { id: queued.id },
        modelId: 'pa-provider::model',
        reasoningEffort: 'high'
      })
      expect(messages.getPendingCoordinatorInput(sessionId)).toBeUndefined()
    }
  )

  it('replays a project input through Pi preflight even when the new shared selection is unavailable', async () => {
    enableReasoning()
    const { id: workspaceId } = workspaces.findOrCreateByPath(tmpdir())
    pa.enableProject({ workspaceId })
    const project = pa.ensureProjectCoordinator(workspaceId)
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
    busy = true
    await coordinatorService.submit(
      { ...input('pending project'), coordinatorWorkspaceId: workspaceId, followUp: true },
      subscriber
    )
    const queued = messages.getPendingCoordinatorInput(project.mainSessionId)!
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', '')
    busy = false
    await coordinatorService.recover(project.mainSessionId, subscriber)
    expect(launched[0]).toMatchObject({
      sessionId: project.mainSessionId,
      userMessage: { id: queued.id },
      modelId: 'pa-provider::model',
      reasoningEffort: 'high'
    })
  })

  it('drains a live follow-up on its accepted model and effort after the shared choice changes', async () => {
    enableReasoning()
    const other = addSecondModel()
    vi.mocked(runtime.beginTurn).mockRestore()
    vi.mocked(runtime.isSessionBusy).mockRestore()
    const start = vi.spyOn(manager, 'startRuntimeTurn')
    try {
      await coordinatorService.submit(input('first'), subscriber)
      await coordinatorService.submit({ ...input('follow-up'), followUp: true, reasoningEffort: 'low' }, subscriber)
      const queued = messages.getPendingCoordinatorInput(sessionId)!
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', other)
      runtime.markTurnTerminal(sessionId, 'success')
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
      expect(start.mock.calls[0][0]).toMatchObject({
        modelId: 'pa-provider::model',
        taskIds: [queued.id],
        request: { reasoningEffort: 'low' }
      })
      const reply = messages.replyTo(sessionId, queued.id)!
      expect(messages.getSessionMessage(sessionId, reply.id).modelId).toBe('pa-provider::model')
    } finally {
      await runtime.closeSession(sessionId)
    }
  })

  it.each(['model', 'effort'])(
    'leaves the input unclaimed when its accepted %s becomes unavailable during recovery',
    async (change) => {
      enableReasoning()
      const other = addSecondModel()
      busy = true
      await coordinatorService.submit(input('no fallback'), subscriber)
      const queued = messages.getPendingCoordinatorInput(sessionId)!
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', other)
      vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
        if (change === 'model')
          dbh.sqlite.prepare('UPDATE user_model SET is_enabled = 0 WHERE id = ?').run('pa-provider::model')
        else dbh.db.update(userModelTable).set({ capabilities: [], reasoning: null }).run()
      })
      busy = false
      await expect(coordinatorService.recover(sessionId, subscriber)).rejects.toMatchObject({
        code: ErrorCode.CONCURRENT_MODIFICATION
      })
      expect(launched).toHaveLength(0)
      expect(messages.getPendingCoordinatorInput(sessionId)?.id).toBe(queued.id)
      expect(messages.replyTo(sessionId, queued.id)).toBeUndefined()
    }
  )

  it.each(['before submit', 'during branch preparation'])(
    'uses a shared model changed %s for exactly one input on the existing project',
    async (when) => {
      const workspaceId = workspaces.findOrCreateByPath(path.resolve('test', 'preexisting')).id
      pa.enableProject({ workspaceId })
      const binding = pa.ensureProjectCoordinator(workspaceId)
      const model = addSecondModel()
      const changeModel = () =>
        MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', model)
      if (when === 'before submit') changeModel()
      else
        vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
          changeModel()
        })
      const dispatch = vi.spyOn(manager, 'dispatch')
      await coordinatorService.submit({ ...input('new turn'), coordinatorWorkspaceId: workspaceId }, subscriber)
      const originalId = dispatch.mock.calls[0][2]!.ref
      expect(launched).toHaveLength(1)
      expect(launched[0]).toMatchObject({
        modelId: model,
        sessionId: binding.mainSessionId,
        userMessage: { id: originalId }
      })
      expect(publications.conversation(workspaceId).entries.map(({ text }) => text)).toEqual(['new turn'])
      expect(pa.ensureProjectCoordinator(workspaceId)).toEqual(binding)
    }
  )

  it('leaves no input or reply when the shared selection changes again during revalidation', async () => {
    const model = addSecondModel()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', model)
      vi.spyOn(driver, 'validateSession').mockImplementationOnce(async () => {
        MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', 'pa-provider::model')
      })
    })
    await expect(coordinatorService.submit(input('do not duplicate'), subscriber)).rejects.toMatchObject({
      code: ErrorCode.CONCURRENT_MODIFICATION
    })
    expect(launched).toHaveLength(0)
    expect(publications.conversation().entries).toEqual([])
    expect(messages.hasSessionMessages(sessionId)).toBe(false)
  })

  it('preserves different project selections for both a fresh input and a Steer in the same coordinator', async () => {
    const [a, b] = ['a', 'b'].map((name) => {
      const ws = workspaces.findOrCreateByPath(path.resolve('test', name))
      return pa.enableProject({ workspaceId: ws.id })
    })
    const enqueue = vi.spyOn(runtime, 'enqueueUserMessage').mockImplementation(() => {})
    await coordinatorService.submit({ ...input('first'), workspaceId: a.workspaceId }, subscriber)
    await coordinatorService.submit({ ...input('second'), workspaceId: b.workspaceId }, subscriber)
    expect(launched).toHaveLength(1)
    expect(enqueue).toHaveBeenCalledOnce()
    expect(publications.conversation().entries.map((entry) => entry.workspaceId)).toEqual([
      a.workspaceId,
      b.workspaceId
    ])
    expect(pa.listProjects().map((scope) => scope.binding)).toEqual(['unbound', 'unbound'])
    pa.updateProject(a.workspaceId, { expectedRevision: 1, state: 'archived' })
    await expect(
      coordinatorService.submit({ ...input('third'), workspaceId: a.workspaceId }, subscriber)
    ).rejects.toThrow()
    expect(publications.conversation().entries.map((entry) => entry.text)).toEqual(['first', 'second'])
    expect(enqueue).toHaveBeenCalledOnce()
  })

  it('gives two ordered user messages priority while terminal persistence blocks a receipt, then claims the receipt once', async () => {
    const receipt = workerResult()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(manager, 'whenTerminalDispatchSettled').mockImplementationOnce(() => {
      entered.resolve()
      return release.promise
    })
    const enqueue = vi.spyOn(runtime, 'enqueueUserMessage').mockImplementation(() => {})
    delivery.kick(sessionId)
    await entered.promise
    const first = coordinatorService.submit(input('Please send it'), subscriber)
    const second = coordinatorService.submit({ ...input('Wait'), followUp: true }, subscriber)
    delivery.kick(sessionId)
    release.resolve()
    await Promise.all([first, second])
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.data.parts)).toEqual([input('Please send it').userMessageParts])
    expect(enqueue).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({ data: expect.objectContaining(parts('Wait')) }),
      expect.objectContaining({ followUp: true, coordinatorInput: true })
    )
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('accepted')
    expect(publications.conversation().entries.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: 'input', text: 'Please send it' },
      { kind: 'input', text: 'Wait' }
    ])
    const queued = enqueue.mock.calls[0][1]
    expect(messages.getPendingCoordinatorInput(sessionId)?.id).toBe(queued.id)
    messages.linkReply(sessionId, [queued.id], launched[0].assistantMessageId)
    busy = false
    idle.fire({ sessionId })
    idle.fire({ sessionId })
    await delivery.drainSessionQueues([sessionId])
    expect(launched).toHaveLength(2)
    expect(launched[1]).toMatchObject({
      modelId: 'pa-provider::model',
      headless: true,
      userMessage: { id: receipt.id },
      trustedNotifyChannels: []
    })
    expect(
      vi
        .mocked(manager.send)
        .mock.calls.filter(([input]) => input.models.length)
        .map(([input]) => input.privateConversationTurn)
    ).toEqual([true, true])
    expect(launched[1].autoApproveHeadlessTools).not.toBe(true)
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('delivering')
  })

  it('rolls back stale work selections with the input and reserved reply before launching a model', async () => {
    await expect(
      coordinatorService.submit(
        { ...input('Edit the selected work'), workRef: 'missing', expectedRevision: 1 },
        subscriber
      )
    ).rejects.toThrow()
    expect(launched).toHaveLength(0)
    expect(publications.conversation().entries).toHaveLength(0)
    expect(messages.getPendingCoordinatorInput(sessionId)).toBeUndefined()
  })

  it('never grants an ordinary stream a coordinator turn or publishes a rejected input', async () => {
    const seen: string[] = []
    const observer = onCoordinatorEvent((e) => {
      if (e.kind === 'input') seen.push(e.ref)
    })
    try {
      await expect(
        manager.dispatch(subscriber, {
          trigger: 'submit-message',
          topicId: buildAgentSessionTopicId(sessionId),
          ...input('direct')
        })
      ).rejects.toThrow()
      expect(seen).toEqual([])
      expect(publications.conversation().entries).toEqual([])
      await coordinatorService.submit(input('hello'), subscriber)
      expect(seen).toEqual([launched[0].userMessage?.id])
      expect(messages.getSessionMessage(sessionId, seen[0]).data.parts).toEqual(parts('hello').parts)
    } finally {
      observer.dispose()
    }
  })

  it.each([false, true])('recovers an unbound busy input only once after restart (follow-up %s)', async (followUp) => {
    const saved = messages.saveMessage({
      sessionId,
      coordinatorInput: { followUp, fastMode: true },
      ...(followUp ? { stageFollowup: true } : {}),
      message: { role: 'user', status: 'success', data: parts('resume once') }
    })
    expect(saved.data).not.toHaveProperty('coordinatorInput')
    vi.spyOn(runtime, 'whenStartupRecoverySettles').mockResolvedValue()
    await delivery._doAllReady()
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((turn) => turn.userMessage?.id)).toEqual([saved.id])
    expect(launched[0].fastMode).toBe(true)
    expect(messages.isStagedFollowup(sessionId, saved.id)).toBe(false)
    expect(messages.replyTo(sessionId, saved.id)?.id).toBe(launched[0].assistantMessageId)
    busy = false
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched).toHaveLength(1)
  })

  it('rechecks priority after async branch preparation, before claiming the receipt', async () => {
    const receipt = workerResult()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
    })
    delivery.kick(sessionId)
    await entered.promise
    const first = coordinatorService.submit(input('Change the report'), subscriber)
    release.resolve()
    await first
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.data.parts)).toEqual([parts('Change the report').parts])
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('accepted')
  })

  it('does not consume a receipt on a different selected branch', async () => {
    const receipt = workerResult()
    const other = messages.saveMessage({
      sessionId,
      parentId: seedSessionRoot(dbh.db, sessionId),
      message: { role: 'user', data: parts('Different branch') }
    })
    messages.selectBranch(sessionId, other.id)
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched).toHaveLength(0)
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('accepted')
    messages.selectBranch(sessionId, receipt.id)
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.id)).toEqual([receipt.id])
  })

  it('does not run a stale stored revision if the input changed while the branch was being prepared', async () => {
    const queued = messages.saveMessage({
      sessionId,
      coordinatorInput: {},
      message: { role: 'user', data: parts('previous revision') }
    })
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      dbh.sqlite.prepare('UPDATE agent_session_message SET updated_at = updated_at + 1 WHERE id = ?').run(queued.id)
    })
    await expect(coordinatorService.recover(sessionId, subscriber)).rejects.toThrow()
    expect(launched).toHaveLength(0)
    expect(messages.getPendingCoordinatorInput(sessionId)?.id).toEqual(queued.id)
  })

  it('rechecks the worker identity inside the receipt claim after async validation', async () => {
    const receipt = workerResult()
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      dbh.sqlite
        .prepare('UPDATE agent_session SET deleted_at = ? WHERE id = ?')
        .run(1, receipt.delivery!.sender.sessionId)
    })
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched).toHaveLength(0)
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('failed')
    expect(messages.replyTo(sessionId, receipt.id)).toBeUndefined()
  })

  it('keeps a cold user input ahead of a new submission without taking the topic lock twice', async () => {
    const first = messages.saveMessage({
      sessionId,
      coordinatorInput: {},
      message: { role: 'user', data: parts('First') }
    })
    await coordinatorService.submit(input('Second'), subscriber)
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.id)).toEqual([first.id])
    const second = messages.getPendingCoordinatorInput(sessionId)
    expect(second?.id).toBeDefined()
    expect(second?.id).not.toBe(first.id)
    busy = false
    idle.fire({ sessionId })
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.id)).toEqual([first.id, second?.id])
    expect(launched[1].userMessage?.data.parts).toEqual(parts('Second').parts)
  })

  it('leaves an old off-branch result pending without starving the selected branch', async () => {
    const old = workerResult()
    const root = seedSessionRoot(dbh.db, sessionId)
    const other = messages.saveMessage({ sessionId, parentId: root, message: { role: 'user', data: parts('Other') } })
    messages.selectBranch(sessionId, other.id)
    const active = workerResult(other.id)
    expect(messages.listAcceptedSessionDeliveries(sessionId).map((m) => m.id)).toEqual([old.id, active.id])
    vi.spyOn(runtime, 'whenStartupRecoverySettles').mockResolvedValue()
    await delivery._doAllReady()
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.id)).toEqual([active.id])
    expect(messages.getSessionMessage(sessionId, old.id).delivery?.status).toBe('accepted')
  })

  it('keeps later user input and receipts behind a native submission with an unknown outcome', async () => {
    const a = messages.saveMessage({
      sessionId,
      coordinatorInput: {},
      message: { role: 'user', data: parts('Earlier input') }
    })
    const context = prepareDurableBranch(sessionId)
    dbh.db.transaction((tx) => messages.bindInputContextTx(tx, sessionId, a.id, context.id))
    const original = messages.getCoordinatorInputOwner(sessionId)
    expect(original).toMatchObject({ id: a.id, contextId: context.id })
    const receipt = workerResult()
    const check = vi.spyOn(runtime, 'reconcileCoordinatorInput')
    await coordinatorService.submit(input('Later input'), subscriber)
    await delivery.drainSessionQueues([sessionId])
    expect(check).toHaveBeenCalledWith(sessionId)
    expect(launched).toHaveLength(0)
    expect(messages.getCoordinatorInputOwner(sessionId)).toEqual(original)
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('accepted')

    const released = dbh.db.transaction((tx) => messages.releaseInputBindingTx(tx, sessionId, a.id, context.id))
    expect(released).toBe(true)
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.id)).toEqual([a.id])
    busy = false
    idle.fire({ sessionId })
    await delivery.drainSessionQueues([sessionId])
    expect(launched[1]?.userMessage?.data.parts).toEqual(parts('Later input').parts)
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('accepted')
  })

  it('retires a confirmed original input without releasing its binding, then starts the next pending input', async () => {
    const prior = messages.saveMessage({
      sessionId,
      coordinatorInput: {},
      message: { role: 'user', data: parts('Already complete') }
    })
    const context = prepareDurableBranch(sessionId)
    dbh.db.transaction((tx) => messages.bindInputContextTx(tx, sessionId, prior.id, context.id))
    const next = messages.saveMessage({
      sessionId,
      coordinatorInput: {},
      message: { role: 'user', data: parts('Continue here') }
    })
    expect(messages.getCoordinatorInputOwner(sessionId)?.id).toBe(prior.id)
    dbh.db.transaction((tx) => messages.confirmCoordinatorInputTx(tx, sessionId, prior.id, context.id, '47'))
    expect(messages.inputBinding(sessionId, prior.id)).toEqual({ contextId: context.id, nativeInputId: '47' })
    expect(messages.getCoordinatorInputOwner(sessionId)?.id).toBe(next.id)
    await coordinatorService.recover(sessionId, subscriber)
    expect(launched.map((t) => t.userMessage?.id)).toEqual([next.id])
    expect(dbh.db.transaction((tx) => messages.releaseInputBindingTx(tx, sessionId, prior.id, context.id))).toBe(false)
  })

  it('never replays a user-looking row without a Main admission, even across two startup checks', async () => {
    const manual = messages.saveMessage({
      sessionId,
      message: { role: 'user', data: { ...parts('other'), ...{ coordinatorInput: { followUp: false } } } }
    })
    expect(messages.getPendingCoordinatorInput(sessionId, manual.id)).toBeUndefined()
    expect(await coordinatorService.recover(sessionId, subscriber)).toBe(false)
    expect(await coordinatorService.recover(sessionId, subscriber)).toBe(false)
    expect(launched).toHaveLength(0)
  })

  it('does not grant a suspended or revoked input after the terminal lock opens', async () => {
    const pause = manager.pause('coordinator test')
    try {
      expect(await coordinatorService.submit(input('paused'), subscriber)).toMatchObject({
        mode: 'blocked',
        reason: 'paused'
      })
    } finally {
      pause.dispose()
    }
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      dbh.sqlite.prepare('UPDATE agent_session SET deleted_at = ? WHERE id = ?').run(1, sessionId)
    })
    await expect(coordinatorService.submit(input('stale'), subscriber)).rejects.toThrow()
    expect(launched).toHaveLength(0)
    expect(
      dbh.sqlite
        .prepare("SELECT count(*) n FROM agent_session_message WHERE session_id=? AND role='user'")
        .get(sessionId)
    ).toEqual({ n: 0 })
  })
})
