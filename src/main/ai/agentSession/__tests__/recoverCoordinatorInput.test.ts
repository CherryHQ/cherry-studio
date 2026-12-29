import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import {
  type ConversationId,
  createRegistry,
  createSession,
  InboxDoc,
  LiveDoc,
  type TaskId
} from '@earendil-works/pi-durable'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { v7 as uuid } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import { application } from '@application'
import { type OperationResult, runtimeId } from '@cherrystudio/agent-runtime'
import { createPiDurableRuntime } from '@cherrystudio/agent-runtime-pi-durable'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { personalAssistantTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { createUniqueModelId } from '@shared/data/types/model'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { coordinatorService } from '../CoordinatorService'
import { openDurableStorage, prepareDurableRoot } from '../durableNativeContext'
import { prepareNativeSubmission } from '../nativeSubmission'

function confirmed<T>(result: OperationResult<T>): T {
  if (result.status !== 'confirmed') throw new Error(result.error.message)
  return result.value
}

describe('recoverCoordinatorInput', () => {
  const dbh = setupTestDatabase()
  const getPath = vi.mocked(application.getPath)
  const defaultPath = getPath.getMockImplementation()!
  let manager: AiStreamManager
  let whenTerminalDispatchSettled: MockInstance<AiStreamManager['whenTerminalDispatchSettled']>
  let directory: string
  let sessionId: string

  beforeEach(() => {
    BaseService.resetInstances()
    directory = mkdtempSync(join(tmpdir(), 'cherry-coordinator-recovery-'))
    getPath.mockImplementation((key, filename) => join(directory, key, filename ?? ''))
    manager = new AiStreamManager()
    whenTerminalDispatchSettled = vi.spyOn(manager, 'whenTerminalDispatchSettled')
    MockApplicationUtils.setService('AiStreamManager', manager)
    sessionId = uuid()
    const workspaceId = uuid()
    const agentId = uuid()
    const model = createUniqueModelId('pa-provider', 'model')
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'pa-provider', name: 'PA', orderKey: 'a0', isEnabled: true })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: model,
        providerId: 'pa-provider',
        modelId: 'model',
        name: 'model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', path: directory, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: agentId,
        type: 'pi-durable',
        name: 'Personal Assistant',
        instructions: '',
        model,
        configuration: { builtin_role: 'personal-assistant' },
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, workspaceId, agentId, purpose: 'coordinator', name: 'Coordinator', orderKey: 'a0' })
      .run()
    dbh.db.insert(personalAssistantTable).values({ scope: 'global', agentId, mainSessionId: sessionId }).run()
  })

  afterEach(() => {
    runtimeDriverRegistry.clearForTest()
    getPath.mockImplementation(defaultPath)
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    rmSync(directory, { recursive: true, force: true })
  })

  async function bindInput(
    state:
      | 'before-submit'
      | 'accepted'
      | 'queued'
      | 'stranded-followup'
      | 'aborted'
      | 'foreign-thread'
      | 'missing-store'
  ) {
    const original = prepareDurableBranch(sessionId)
    const root = await prepareDurableRoot(original.id)
    if ('status' in root) throw new Error(root.reason)
    const faux = fauxProvider({ tokensPerSecond: 10000 })
    const models = createModels()
    models.setProvider(faux.provider)
    const runtime = confirmed(
      await createPiDurableRuntime({
        backendId: runtimeId(original.durableStoreId!),
        openStorage: async () => root.storage,
        harness: { models, registry: createRegistry() }
      })
    )

    try {
      const handle = confirmed(
        await runtime.create({
          ownership: { kind: 'ownerless' },
          init: root.init,
          agent: { model: { provider: 'faux', modelId: 'faux-1' } }
        })
      )
      const context = contexts.activateContext(original.id, handle.thread.id, { supersedeSession: false }).activated
      const id = uuid()
      messages.saveMessage({
        sessionId,
        message: { id, role: 'user', data: { parts: [{ type: 'text', text: 'Unsettled steer' }] } },
        coordinatorInput: { followUp: false }
      })
      const draft = prepareNativeSubmission(sessionId, id, context.id)
      let nativeInputId: string | undefined
      if (state === 'accepted') {
        faux.setResponses([fauxAssistantMessage('Already delivered')])
        expect(await handle.input.submit!(draft)).toMatchObject({ status: 'acknowledged', inputId: id })
        await expect
          .poll(() => runtime.lookupInput(handle.thread, draft.inputId))
          .toMatchObject({ inputId: id, outcome: 'completed' })
        nativeInputId = (await runtime.lookupInput(handle.thread, draft.inputId))?.nativeInput?.id
      } else if (state === 'queued' || state === 'stranded-followup' || state === 'aborted') {
        const native = await runtime.durable.commit(async (tx) => {
          const created = await tx.createSubmission({
            conversationId: Number(handle.thread.id) as ConversationId,
            type: 'input',
            requestId: draft.inputId,
            ...(state === 'aborted' ? { status: 'unanswered', reason: 'aborted' } : { status: 'queued' })
          })
          if (state === 'stranded-followup') {
            const inbox = await tx.doc(InboxDoc, Number(handle.thread.id) as ConversationId)
            inbox.items.push({ id: created.id, mode: 'followUp', content: 'Unsettled steer' })
          }
          return created
        }, BACKGROUND_CONTEXT)
        nativeInputId = String(native.id)
        const observed = await runtime.lookupInput(handle.thread, draft.inputId)
        expect(observed?.outcome).toBe(state === 'aborted' ? 'aborted' : undefined)
        expect(observed?.nativeInput?.id).toBe(nativeInputId)
      } else if (state === 'foreign-thread') {
        const other = confirmed(await runtime.create({ ownership: { kind: 'ownerless' } }))
        dbh.db
          .update(agentSessionContextTable)
          .set({ nativeThreadId: other.thread.id })
          .where(eq(agentSessionContextTable.id, context.id))
          .run()
      }
      return { contextId: context.id, inputId: id, nativeInputId }
    } finally {
      await runtime.shutdown()
      if (state === 'missing-store') {
        const store = contexts.durableStore(original.durableStoreId!)
        rmSync(application.getPath('feature.agents.durable.stores', store.fileName))
      }
    }
  }

  it('releases the original binding for a pre-submit crash and leaves the original input ready', async () => {
    const { contextId, inputId } = await bindInput('before-submit')
    const service = new AgentSessionRuntimeService()
    expect(messages.inputBinding(sessionId, inputId)?.contextId).toBe(contextId)
    expect(messages.getPendingCoordinatorInput(sessionId)).toBeUndefined()
    expect(messages.getCoordinatorInputOwner(sessionId)).toMatchObject({ id: inputId, contextId })
    await service.reconcileCoordinatorInput(sessionId)

    expect(messages.inputBinding(sessionId, inputId)).toBeUndefined()
    expect(messages.getPendingCoordinatorInput(sessionId)?.id).toBe(inputId)
  })

  it('keeps the input bound when writes are paused after the native check', async () => {
    const { contextId, inputId } = await bindInput('before-submit')
    const service = new AgentSessionRuntimeService()
    const terminal = Promise.withResolvers<void>()
    whenTerminalDispatchSettled.mockReturnValue(terminal.promise)
    const recovery = service.reconcileCoordinatorInput(sessionId)
    try {
      await vi.waitFor(() => expect(whenTerminalDispatchSettled).toHaveBeenCalledOnce())

      const pause = service.pause('restore')
      try {
        terminal.resolve()
        await recovery
        expect(messages.inputBinding(sessionId, inputId)?.contextId).toBe(contextId)
      } finally {
        pause.dispose()
      }

      await service.reconcileCoordinatorInput(sessionId)
      expect(messages.inputBinding(sessionId, inputId)).toBeUndefined()
    } finally {
      terminal.resolve()
      await recovery
    }
  })

  it('keeps a withdrawn input bound if ownership changed after the native check', async () => {
    const { contextId, inputId } = await bindInput('before-submit')
    const service = new AgentSessionRuntimeService()
    const terminal = Promise.withResolvers<void>()
    whenTerminalDispatchSettled.mockReturnValue(terminal.promise)
    const recovery = service.reconcileCoordinatorInput(sessionId)
    try {
      await vi.waitFor(() => expect(whenTerminalDispatchSettled).toHaveBeenCalledOnce())
      messages.markUserMessageUnsent(sessionId, inputId, contextId)
    } finally {
      terminal.resolve()
      await recovery
    }

    expect(messages.getSessionMessage(sessionId, inputId).status).toBe('paused')
    expect(messages.inputBinding(sessionId, inputId)?.contextId).toBe(contextId)
  })

  it('keeps a completed Pi input bound and starts the next P0 without replaying it', async () => {
    const { contextId, inputId, nativeInputId } = await bindInput('accepted')
    expect(nativeInputId).toBeDefined()
    const next = messages.saveMessage({
      sessionId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Next input' }] } },
      coordinatorInput: { followUp: false }
    })
    const service = new AgentSessionRuntimeService()
    MockApplicationUtils.setService('AgentSessionRuntimeService', service)
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      validateSession: async () => {},
      connect: async () => {
        throw new Error('Unexpected native connection')
      }
    })
    const launch = vi.spyOn(service, 'beginTurn')
    vi.spyOn(manager, 'send').mockReturnValue({ mode: 'started', activeExecutions: [] })
    const subscriber = { id: 'owner', isAlive: () => true, onChunk() {}, onError() {}, onDone() {}, onPaused() {} }
    await manager._doInit()
    try {
      expect(messages.getCoordinatorInputOwner(sessionId)?.id).toBe(inputId)
      await service.reconcileCoordinatorInput(sessionId)

      expect(messages.getCoordinatorInputOwner(sessionId)?.id).toBe(next.id)
      expect(messages.inputBinding(sessionId, inputId)).toEqual({ contextId, nativeInputId })
      await expect(coordinatorService.recover(sessionId, subscriber)).resolves.toBe(true)
      expect(launch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ userMessage: expect.objectContaining({ id: next.id }) })
      )
      expect(messages.replyTo(sessionId, next.id)?.status).toBe('pending')
      expect(messages.getCoordinatorInputOwner(sessionId)).toBeUndefined()
      expect(messages.inputBinding(sessionId, inputId)).toEqual({ contextId, nativeInputId })
    } finally {
      await manager._doStop()
    }
  })

  it('settles a confirmed native abort while preserving its original input binding', async () => {
    const { contextId, inputId, nativeInputId } = await bindInput('aborted')
    const service = new AgentSessionRuntimeService()

    await service.reconcileCoordinatorInput(sessionId)

    expect(messages.inputBinding(sessionId, inputId)).toEqual({ contextId, nativeInputId })
    expect(messages.getCoordinatorInputOwner(sessionId)).toBeUndefined()
  })

  async function readNativeState(contextId: string, inputId: string) {
    const context = contexts.context(contextId)
    const store = contexts.durableStore(context.durableStoreId!)
    const thread = Number(context.nativeThreadId) as ConversationId
    const storage = await openDurableStorage(store, 'ro')
    try {
      const submission = await storage.submissionByRequest(thread, inputId, BACKGROUND_CONTEXT)
      const inboxAddress = await storage.findDocument(
        { scope: { kind: 'conversation', conversationId: thread }, kind: InboxDoc.definition.kind },
        'current',
        BACKGROUND_CONTEXT
      )
      const inboxDoc = inboxAddress && (await storage.document(inboxAddress.id, 'current', BACKGROUND_CONTEXT))
      const items =
        inboxDoc?.value &&
        typeof inboxDoc.value === 'object' &&
        'items' in inboxDoc.value &&
        Array.isArray(inboxDoc.value.items)
          ? inboxDoc.value.items
          : []
      return { submission, items }
    } finally {
      await storage.close(BACKGROUND_CONTEXT)
    }
  }

  it('withdraws a stranded idle coordinator follow-up from native storage and marks it unsent on offline recovery', async () => {
    const { contextId, inputId } = await bindInput('stranded-followup')
    const service = new AgentSessionRuntimeService()

    await service.reconcileCoordinatorInput(sessionId)

    expect(messages.getSessionMessage(sessionId, inputId).status).toBe('paused')
    expect(messages.getCoordinatorInputOwner(sessionId)).toBeUndefined()
    expect(messages.inputBinding(sessionId, inputId)).toEqual({ contextId, nativeInputId: null })
    const native = await readNativeState(contextId, inputId)
    expect(native.items).toEqual([])
    expect(native.submission).toMatchObject({ type: 'input', status: 'unanswered', reason: 'withdrawn' })
  })

  it('marks an already-withdrawn native coordinator follow-up unsent during offline recovery', async () => {
    const { contextId, inputId } = await bindInput('stranded-followup')
    const context = contexts.context(contextId)
    const store = contexts.durableStore(context.durableStoreId!)
    const thread = Number(context.nativeThreadId) as ConversationId
    const session = createSession(await openDurableStorage(store, 'rw'))
    try {
      await session.commit(async (tx) => {
        const submission = await tx.submissionByRequest(thread, inputId)
        expect(submission?.type).toBe('input')
        const inbox = await tx.doc(InboxDoc, thread)
        inbox.items.splice(0, inbox.items.length)
        tx.settleSubmission(submission!.id, { status: 'unanswered', reason: 'withdrawn' })
      }, BACKGROUND_CONTEXT)
    } finally {
      await session.close(BACKGROUND_CONTEXT)
    }

    const service = new AgentSessionRuntimeService()
    await service.reconcileCoordinatorInput(sessionId)

    expect(messages.getSessionMessage(sessionId, inputId).status).toBe('paused')
    expect(messages.getCoordinatorInputOwner(sessionId)).toBeUndefined()
    expect(messages.inputBinding(sessionId, inputId)).toEqual({ contextId, nativeInputId: null })
  })

  it('preserves the input binding when a native run becomes active before stranded follow-up withdrawal', async () => {
    const { contextId, inputId } = await bindInput('stranded-followup')
    const service = new AgentSessionRuntimeService()
    const terminal = Promise.withResolvers<void>()
    whenTerminalDispatchSettled.mockReturnValue(terminal.promise)
    const recovery = service.reconcileCoordinatorInput(sessionId)
    try {
      await vi.waitFor(() => expect(whenTerminalDispatchSettled).toHaveBeenCalledOnce())
      const context = contexts.context(contextId)
      const store = contexts.durableStore(context.durableStoreId!)
      const thread = Number(context.nativeThreadId) as ConversationId
      const session = createSession(await openDurableStorage(store, 'rw'))
      try {
        await session.commit(async (tx) => {
          const live = await tx.doc(LiveDoc, thread)
          live.run = { taskId: 1 as TaskId, inputs: [], turns: 0 }
        }, BACKGROUND_CONTEXT)
      } finally {
        await session.close(BACKGROUND_CONTEXT)
      }
    } finally {
      terminal.resolve()
      await recovery
    }

    expect(messages.getSessionMessage(sessionId, inputId).status).toBe('success')
    expect(messages.getCoordinatorInputOwner(sessionId)?.id).toBe(inputId)
    expect(messages.inputBinding(sessionId, inputId)).toEqual({ contextId, nativeInputId: null })
    const native = await readNativeState(contextId, inputId)
    expect(native.items).toHaveLength(1)
    expect(native.submission).toMatchObject({ type: 'input', status: 'queued' })
  })

  it('preserves the input binding when native withdrawal fails on read-only durable storage', async () => {
    const { contextId, inputId } = await bindInput('stranded-followup')
    const context = contexts.context(contextId)
    const store = contexts.durableStore(context.durableStoreId!)
    const storePath = application.getPath('feature.agents.durable.stores', store.fileName)
    const service = new AgentSessionRuntimeService()
    chmodSync(storePath, 0o444)
    try {
      await service.reconcileCoordinatorInput(sessionId)
    } finally {
      chmodSync(storePath, 0o644)
    }

    expect(messages.getSessionMessage(sessionId, inputId).status).toBe('success')
    expect(messages.getCoordinatorInputOwner(sessionId)?.id).toBe(inputId)
    expect(messages.inputBinding(sessionId, inputId)).toEqual({ contextId, nativeInputId: null })
    const native = await readNativeState(contextId, inputId)
    expect(native.items).toHaveLength(1)
    expect(native.submission).toMatchObject({ type: 'input', status: 'queued' })
  })

  it.each(['queued', 'foreign-thread', 'missing-store'] as const)(
    'keeps the original input pending for %s',
    async (state) => {
      const { contextId, inputId } = await bindInput(state)
      const service = new AgentSessionRuntimeService()

      await service.reconcileCoordinatorInput(sessionId)

      expect(messages.inputBinding(sessionId, inputId)).toEqual({ contextId, nativeInputId: null })
      expect(messages.getCoordinatorInputOwner(sessionId)?.id).toBe(inputId)
    }
  )
})
