import { setupTestDatabase } from '@test-helpers/db'
import { defaultServiceInstances } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import type { agentService } from '@data/services/AgentService'
import type { agentSessionService } from '@data/services/AgentSessionService'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { KeyedMutex } from '@shared/utils/async'

const mocks = vi.hoisted(() => ({
  accept: vi.fn(),
  acceptWithNewSession: vi.fn(),
  claim: vi.fn(),
  fail: vi.fn(),
  finalize: vi.fn(),
  findByTurnRef: vi.fn(),
  getMessage: vi.fn(),
  markTerminalError: vi.fn(),
  publishDispatchChanges: vi.fn(),
  listAccepted: vi.fn(),
  listRecoverable: vi.fn(),
  listRuntimeResumeTokensBySession: vi.fn(),
  resolveCrash: vi.fn(),
  reuseOrCreate: vi.fn(),
  deleteByIds: vi.fn<typeof agentSessionService.deleteByIdsWithImpact>(),
  listActiveIdsByAgent: vi.fn(),
  listSystemWorkspaceSessions: vi.fn(),
  restore: vi.fn(),
  isExpiredTrash: vi.fn(),
  listExpiredTrashIds: vi.fn(),
  purgeExpiredByIdsTx: vi.fn(),
  deleteAgent: vi.fn<typeof agentService.deleteAgentStateTx>(),
  deleteWorkspace: vi.fn(),
  validateDispatch: vi.fn(),
  persistDispatchTx: vi.fn(),
  activateDispatch: vi.fn(),
  send: vi.fn(),
  hasLiveStream: vi.fn(),
  pauseRuntimeTurn: vi.fn(),
  abortAndDrain: vi.fn(),
  hasTerminalPersistenceInFlight: vi.fn(),
  whenTerminalDispatchSettled: vi.fn(),
  runtimeBusy: vi.fn(),
  followupsRunnable: vi.fn(),
  closeSession: vi.fn(),
  prepareBranch: vi.fn(),
  getPath: vi.fn(),
  purgeSystemWorkspace: vi.fn(),
  withDispatchLock: vi.fn(),
  hasUnsettledTopicWork: vi.fn(),
  getSubscribedChannels: vi.fn(),
  getAdapter: vi.fn(),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  },
  terminalListeners: new Set<(event: any) => void>(),
  idleListeners: new Set<(event: any) => void>()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => mocks.logger
  }
}))

vi.mock('@data/services/AgentSessionMessageService', () => ({
  AgentSessionDeliveryRoutingError: class extends Error {
    constructor(
      readonly code: string,
      message: string
    ) {
      super(message)
    }
  },
  agentSessionMessageService: {
    acceptSessionDelivery: mocks.accept,
    createSessionWithDelivery: mocks.acceptWithNewSession,
    claimSessionDeliveryTx: mocks.claim,
    failSessionDelivery: mocks.fail,
    finalizeSessionDelivery: mocks.finalize,
    findDeliveringSessionDeliveryByTurnRef: mocks.findByTurnRef,
    getSessionMessage: mocks.getMessage,
    inputTarget: () => undefined,
    markAssistantMessageTerminalError: mocks.markTerminalError,
    publishDispatchChanges: mocks.publishDispatchChanges,
    listAcceptedSessionDeliveriesTx: (_tx: unknown, sessionId?: string) => mocks.listAccepted(sessionId),
    listRecoverableSessionDeliveries: mocks.listRecoverable,
    listRuntimeResumeTokensBySession: mocks.listRuntimeResumeTokensBySession,
    resolveCrashOrphanedMessages: mocks.resolveCrash
  }
}))

vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: { getSubscribedChannels: mocks.getSubscribedChannels }
}))

vi.mock('@main/ai/runtime/agentSessionWorkspace', () => ({
  isAgentSessionWorkspaceError: (error: unknown) =>
    error instanceof Error && error.name === 'AgentSessionWorkspaceError'
}))

vi.mock('@data/services/JobService', () => ({
  jobService: {
    findActiveByIdempotencyKey: () => undefined,
    getById: () => undefined,
    setTerminalTx: vi.fn()
  }
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: {
    assertUnmanagedSessions: vi.fn(),
    assertOrdinaryAgent: vi.fn(),
    reuseOrCreatePlaceholderWithImpact: mocks.reuseOrCreate,
    deleteByIdsWithImpact: mocks.deleteByIds,
    listActiveIdsByAgent: mocks.listActiveIdsByAgent,
    listIdsByAgent: mocks.listActiveIdsByAgent,
    listIdsByWorkspace: () => [],
    listSystemWorkspaceSessions: mocks.listSystemWorkspaceSessions,
    restore: mocks.restore,
    notifyPurged: vi.fn(),
    isExpiredTrash: mocks.isExpiredTrash,
    listExpiredTrashIds: mocks.listExpiredTrashIds,
    purgeExpiredByIdsTx: mocks.purgeExpiredByIdsTx,
    deleteWorkspaceCascadeWithImpact: mocks.deleteWorkspace
  }
}))

vi.mock('@data/services/AgentWorkspaceService', () => ({
  agentWorkspaceService: {
    withWorkspaceDeletion: (_workspaceId: string, run: () => Promise<unknown>) => run()
  }
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: {
    assertAgentNotBound: vi.fn(),
    deleteAgentStateTx: mocks.deleteAgent,
    notifyDeleted: vi.fn(),
    getLifecycleState: () => 'trashed'
  }
}))

vi.mock('@main/ai/agents/agentOrphanSweep', () => ({
  sweepAgentOrphans: vi.fn(),
  reclaimPurgedRuntimeSessions: vi.fn()
}))
vi.mock('@data/services/AgentTaskService', () => ({
  agentTaskService: {
    setOwnerStateTx: () => ({ scheduleIds: [], deletedSchedules: [] }),
    notifyReadModelChange: vi.fn()
  }
}))

vi.mock('@data/services/AgentWorkspaceEnvironmentService', () => ({
  agentWorkspaceEnvironmentService: {
    listAllByPlugin: () => [],
    listActiveByWorkspace: () => [],
    listEnvironmentIdsBySessions: () => new Map<string, string>()
  }
}))

vi.mock('../../streamManager/context/AgentChatContextProvider', () => ({
  agentChatContextProvider: {
    validateDispatch: mocks.validateDispatch,
    persistDispatchTx: mocks.persistDispatchTx,
    activateDispatch: mocks.activateDispatch
  }
}))

const runtime = {
  whenStartupRecoverySettles: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  getExecutionHead: () => undefined,
  cancelSessionForks: vi.fn().mockResolvedValue(undefined),
  recoverSessionForks: vi.fn().mockResolvedValue(undefined),
  listActiveWork: () => [],
  drainInFlight: async () => ({ stragglerIds: [] }),
  isSessionBusy: mocks.runtimeBusy,
  isSessionBusyForArchive: mocks.runtimeBusy,
  isDeliverySettlementPending: () => false,
  closeSession: mocks.closeSession,
  closeSessionForArchive: mocks.closeSession,
  prepareBranch: mocks.prepareBranch,
  onTurnTerminal: (listener: (event: any) => void) => {
    mocks.terminalListeners.add(listener)
    return { dispose: () => mocks.terminalListeners.delete(listener) }
  },
  onRuntimeIdle: (listener: (event: any) => void) => {
    mocks.idleListeners.add(listener)
    return { dispose: () => mocks.idleListeners.delete(listener) }
  }
}
let scheduleRecoverySuspended = false
const manager = {
  isWriteQuiesced: false,
  withDispatchLock: mocks.withDispatchLock,
  hasUnsettledTopicWork: mocks.hasUnsettledTopicWork,
  hasLiveStream: mocks.hasLiveStream,
  pauseRuntimeTurn: mocks.pauseRuntimeTurn,
  abortAndDrain: mocks.abortAndDrain,
  hasTerminalPersistenceInFlight: mocks.hasTerminalPersistenceInFlight,
  whenTerminalDispatchSettled: mocks.whenTerminalDispatchSettled,
  send: mocks.send
}
vi.mock('@application', () => ({
  application: {
    isReady: () => false,
    getExisting: (name: string) => (name === 'AgentLifecycleService' ? lifecycleOwner : undefined),
    getPath: mocks.getPath,
    get: (name: string) => {
      if (name === 'TerminalService')
        return {
          closeConversation: async () => [],
          prepareReopenConversation: async () => {},
          reopenConversation: async () => {}
        }
      if (name === 'AgentWorkspaceStorageService')
        return {
          reserveWorkspaceStorage: () => () => {},
          workspaceStoragePaths: (path: string) => [path],
          archiveWorkspace: async () => {},
          restoreWorkspaces: (_workspaces: unknown[], activate: () => unknown) => activate(),
          reconcileWorkspace: async () => {},
          purgeWorkspace: mocks.purgeSystemWorkspace
        }
      if (name === 'AgentSessionRuntimeService') return runtime
      if (name === 'AiStreamManager') return manager
      if (name === 'ComposerFollowupQueueService') return { hasRunnableItemsForSession: mocks.followupsRunnable }
      if (name === 'DbService') return defaultServiceInstances.DbService
      if (name === 'AgentDelegationService') return { cancelOwnedBy: async () => {} }
      if (name === 'AgentImportService') return defaultServiceInstances.AgentImportService
      if (name === 'AgentSessionDeliveryService') return deliveryOwner
      if (name === 'JobManager')
        return {
          isOwnedScheduleRecoverySuspended: scheduleRecoverySuspended,
          waitForLocalExecution: async () => true,
          enqueueTx: vi.fn(),
          suspendQueue: () => ({ dispose: () => {} }),
          cancel: async () => ({ outcome: 'cancelled' }),
          syncJobScheduleTimerById: () => {}
        }
      if (name === 'ChannelManager')
        return {
          getAdapter: mocks.getAdapter,
          pause: () => ({ dispose() {} }),
          reconcileAgent() {},
          listActiveWork: () => [],
          drainInFlight: async () => ({ stragglerIds: [] })
        }
      throw new Error(`Unexpected application.get(${name})`)
    }
  }
}))

const { AgentSessionDeliveryService } = await import('../AgentSessionDeliveryService')
const { AgentLifecycleService } = await import('../../agents/AgentLifecycleService')
let deliveryOwner: InstanceType<typeof AgentSessionDeliveryService>
let lifecycleOwner: InstanceType<typeof AgentLifecycleService> | undefined

const now = new Date().toISOString()
const accepted = {
  id: 'delivery-1',
  sessionId: 'target',
  role: 'user',
  data: { parts: [{ type: 'text', text: 'work' }] },
  status: 'success',
  delivery: { status: 'accepted', turnRef: null, replyPolicy: 'none' },
  createdAt: now,
  updatedAt: now
} as any
const assistant = {
  id: 'assistant-1',
  sessionId: 'target',
  role: 'assistant',
  data: { parts: [] },
  status: 'pending',
  delivery: null,
  createdAt: now,
  updatedAt: now
} as any

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

const agentDeletionResult: ReturnType<typeof agentService.deleteAgentStateTx> = {
  deleted: true,
  deletedSessionIds: undefined,
  affectedSessionIds: [],
  affectedChannelIds: [],
  taskScheduleIds: [],
  changeKind: 'projection',
  deliveryResults: [],
  purgedSystemWorkspacePaths: []
}

describe('AgentSessionDeliveryService', () => {
  const dbh = setupTestDatabase()
  beforeEach(() => {
    BaseService.resetInstances()
    lifecycleOwner = undefined
    vi.clearAllMocks()
    mocks.terminalListeners.clear()
    mocks.idleListeners.clear()
    mocks.listAccepted.mockReturnValue([])
    mocks.listRecoverable.mockReturnValue([])
    mocks.listRuntimeResumeTokensBySession.mockReturnValue(new Map<string, Set<string>>())
    mocks.hasLiveStream.mockReturnValue(false)
    mocks.hasUnsettledTopicWork.mockReturnValue(false)
    mocks.withDispatchLock.mockImplementation((_topicId: string, fn: () => Promise<unknown>) => fn())
    mocks.hasTerminalPersistenceInFlight.mockReturnValue(false)
    mocks.whenTerminalDispatchSettled.mockResolvedValue(undefined)
    mocks.runtimeBusy.mockReturnValue(false)
    mocks.followupsRunnable.mockReturnValue(false)
    mocks.closeSession.mockResolvedValue(undefined)
    mocks.prepareBranch.mockReset().mockResolvedValue(undefined)
    mocks.getPath.mockReturnValue('/mock/feature.agents.system_workspaces')
    mocks.purgeSystemWorkspace.mockResolvedValue(undefined)
    mocks.listSystemWorkspaceSessions.mockReturnValue([])
    mocks.getMessage.mockReturnValue(accepted)
    mocks.markTerminalError.mockReset()
    mocks.validateDispatch.mockResolvedValue({
      sessionId: 'target',
      agentId: 'agent-1',
      agentUpdatedAt: now,
      agentType: 'claude-code',
      agentDefaultModel: 'provider::model',
      uniqueModelId: 'provider::model'
    })
    mocks.persistDispatchTx.mockReturnValue({
      assistantMessageId: assistant.id,
      savedMessages: [accepted, assistant]
    })
    mocks.claim.mockReturnValue({ ...accepted, delivery: { ...accepted.delivery, status: 'delivering' } })
    mocks.activateDispatch.mockReturnValue({
      topicId: 'agent-session:target',
      models: [{ modelId: 'provider::model', request: {} }],
      listeners: [],
      isMultiModel: false
    })
    mocks.send.mockReturnValue({ mode: 'started', executionIds: ['provider::model'] })
    mocks.fail.mockReturnValue(null)
    mocks.finalize.mockReturnValue(null)
    mocks.findByTurnRef.mockReturnValue(null)
    mocks.deleteByIds.mockReturnValue({
      deletedIds: [],
      taskScheduleIds: [],
      deliveryResults: [],
      purgedSystemWorkspacePaths: []
    })
    mocks.listActiveIdsByAgent.mockReturnValue([])
    mocks.restore.mockReturnValue({ id: 'restored-session' })
    mocks.isExpiredTrash.mockReturnValue(true)
    mocks.listExpiredTrashIds.mockReturnValue([])
    mocks.purgeExpiredByIdsTx.mockReturnValue([])
    mocks.abortAndDrain.mockResolvedValue(undefined)
    mocks.reuseOrCreate.mockReturnValue({
      session: { id: 'target' },
      created: false,
      deletedDuplicateSessionIds: [],
      deliveryResults: []
    })
    mocks.deleteAgent.mockReturnValue({
      ...agentDeletionResult,
      deletedSessionIds: []
    })
    mocks.deleteWorkspace.mockReturnValue({ deletedIds: [], taskScheduleIds: [], deliveryResults: [] })
  })

  afterEach(() => BaseService.resetInstances())

  it('lets Durable recover pending native input before delivering the next accepted message', async () => {
    const recovery = Promise.withResolvers<void>()
    runtime.whenStartupRecoverySettles.mockReturnValueOnce(recovery.promise)
    mocks.listRecoverable.mockReturnValue([accepted])
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [accepted] : []))
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    const ready = service._doAllReady()

    await flush()
    expect(mocks.claim).not.toHaveBeenCalled()

    mocks.runtimeBusy.mockReturnValue(true)
    recovery.resolve()
    await ready
    await service.drainSessionQueues(['target'])
    expect(mocks.claim).not.toHaveBeenCalled()

    mocks.runtimeBusy.mockReturnValue(false)
    for (const listener of mocks.idleListeners) listener({ sessionId: 'target' })
    await service.drainSessionQueues(['target'])
    expect(mocks.claim).toHaveBeenCalledTimes(1)
  })

  it('waits for the previous terminal dispatch to settle before checking liveness', async () => {
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    let release!: () => void
    mocks.whenTerminalDispatchSettled.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve
      })
    )
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])

    service.kick('target')
    await flush()
    expect(mocks.hasLiveStream).not.toHaveBeenCalled()
    expect(mocks.validateDispatch).not.toHaveBeenCalled()

    release()
    await service.drainInFlight({ timeoutMs: 100 })
    expect(mocks.hasLiveStream).toHaveBeenCalled()
    expect(mocks.send).toHaveBeenCalled()
  })

  it('rechecks admission after switching the captured delivery branch', async () => {
    const switching = Promise.withResolvers<void>()
    mocks.prepareBranch.mockReturnValue(switching.promise)
    const service = new AgentSessionDeliveryService()
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])
    service.kick('target')
    await vi.waitFor(() => expect(mocks.prepareBranch).toHaveBeenCalledWith('target', 'delivery-1'))
    const hold = service.pause('test')
    switching.resolve()
    await service.drainSessionQueues(['target'])
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
    hold.dispose()
    await service.drainSessionQueues(['target'])
  })

  it('keeps an accepted row durable while the target is busy, then starts it on idle', async () => {
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    mocks.runtimeBusy.mockReturnValue(true)
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [accepted] : []))

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })
    expect(mocks.validateDispatch).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()

    mocks.runtimeBusy.mockReturnValue(false)
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])
    for (const listener of mocks.idleListeners) listener({ sessionId: 'target' })
    await flush()
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.persistDispatchTx).toHaveBeenCalled()
    expect(mocks.persistDispatchTx).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.any(Function) }),
      expect.anything(),
      {
        id: 'agent-1',
        updatedAt: now,
        model: 'provider::model',
        type: 'claude-code'
      }
    )
    expect(mocks.validateDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ headless: true, agentDeliveryMessage: accepted })
    )
    expect(mocks.claim).toHaveBeenCalledWith(
      mocks.persistDispatchTx.mock.calls[0][0],
      'target',
      'delivery-1',
      'assistant-1'
    )
    expect(mocks.publishDispatchChanges).toHaveBeenCalledWith('target', [accepted, assistant])
    expect(mocks.send).toHaveBeenCalledOnce()
  })

  it('defers an accepted delivery while the composer follow-up queue still owns the next turn', async () => {
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    mocks.followupsRunnable.mockReturnValue(true)
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [accepted] : []))

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })
    expect(mocks.followupsRunnable).toHaveBeenCalledWith('target')
    expect(mocks.validateDispatch).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()

    mocks.followupsRunnable.mockReturnValue(false)
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])
    for (const listener of mocks.idleListeners) listener({ sessionId: 'target' })
    await flush()
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.validateDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ headless: true, agentDeliveryMessage: accepted })
    )
    expect(mocks.send).toHaveBeenCalledOnce()
  })

  // AC15: a run's report reaches the task's channels as the relay reply of the receiving Agent.
  it('streams the relay turn of a scheduled run report to the channels the task subscribes for its Agent', async () => {
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    const report = {
      ...accepted,
      delivery: {
        ...accepted.delivery,
        receiver: { agentId: 'agent-1', sessionId: 'target' },
        scheduledRun: { taskId: 'task-1', runId: 'run-1', firedAt: now }
      }
    }
    mocks.getMessage.mockReturnValue(report)
    mocks.listAccepted.mockReturnValueOnce([report]).mockReturnValue([])
    mocks.getSubscribedChannels.mockReturnValue([
      { id: 'ch-1', agentId: 'agent-1' },
      { id: 'ch-other-agent', agentId: 'agent-2' }
    ])
    mocks.getAdapter.mockImplementation((channelId: string) =>
      channelId === 'ch-1' ? { channelId, notifyChatIds: ['chat-1', 'chat-2'] } : undefined
    )

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.getSubscribedChannels).toHaveBeenCalledWith('task-1')
    expect(mocks.getAdapter).not.toHaveBeenCalledWith('ch-other-agent')
    const [{ listeners }] = mocks.send.mock.calls[0] as [{ listeners: Array<{ id: string }> }]
    expect(listeners.map((listener) => listener.id)).toEqual([
      'channel:ch-1:chat-1:unthreaded',
      'channel:ch-1:chat-2:unthreaded'
    ])
  })

  it('streams an ordinary delivery to no channel', async () => {
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.getSubscribedChannels).not.toHaveBeenCalled()
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ listeners: [] }))
  })

  it('starts a native CLI delivery without treating its runtime identity as a configured model', async () => {
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    mocks.validateDispatch.mockResolvedValue({
      sessionId: 'target',
      agentId: 'agent-1',
      agentUpdatedAt: now,
      agentDefaultModel: null,
      agentType: 'local',
      uniqueModelId: 'runtime:agent-1'
    })
    mocks.persistDispatchTx.mockImplementation((_tx, _validated, expected) => {
      if (expected.model !== null) throw DataApiErrorFactory.concurrentModification('Agent', 'agent-1')
      return { assistantMessageId: assistant.id, savedMessages: [accepted, assistant] }
    })
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])
    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })
    expect(mocks.send).toHaveBeenCalledOnce()
    expect(mocks.fail).not.toHaveBeenCalled()
  })

  it('reruns a coalesced kick that arrives before the blocked kick releases single-flight ownership', async () => {
    let firstBusyCheck = true
    mocks.runtimeBusy.mockImplementation(() => {
      if (!firstBusyCheck) return false
      firstBusyCheck = false
      for (const listener of mocks.idleListeners) listener({ sessionId: 'target' })
      return true
    })
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [accepted] : []))
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.send).toHaveBeenCalledOnce()
  })

  it('finalizes a terminal turn by durable turnRef instead of runtime queue state', async () => {
    const delivering = { ...accepted, delivery: { ...accepted.delivery, status: 'delivering', turnRef: assistant.id } }
    const result = { ...accepted, id: 'result-1', sessionId: 'sender' }
    mocks.findByTurnRef.mockReturnValue(delivering)
    mocks.finalize.mockReturnValue(result)
    mocks.runtimeBusy.mockReturnValue(true)
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    for (const listener of mocks.terminalListeners) {
      listener({ sessionId: 'target', assistantMessageId: assistant.id, status: 'success' })
    }
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.finalize).toHaveBeenCalledWith({
      requestSessionId: 'target',
      requestMessageId: 'delivery-1',
      assistantMessageId: 'assistant-1',
      outcome: 'success'
    })
  })

  it('reconciles a persisted terminal delivery when runtime closes before the terminal event', async () => {
    const delivering = { ...accepted, delivery: { ...accepted.delivery, status: 'delivering', turnRef: assistant.id } }
    const completedAssistant = { ...assistant, status: 'success' }
    mocks.getMessage.mockReturnValue(completedAssistant)
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    mocks.listRecoverable.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [delivering] : []))

    for (const listener of mocks.idleListeners) listener({ sessionId: 'target' })
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.finalize).toHaveBeenCalledWith({
      requestSessionId: 'target',
      requestMessageId: 'delivery-1',
      assistantMessageId: 'assistant-1',
      outcome: 'success'
    })
  })

  it('retries idle placeholder repair after a transient DB failure', async () => {
    const delivering = { ...accepted, delivery: { ...accepted.delivery, status: 'delivering', turnRef: assistant.id } }
    const failedAssistant = { ...assistant, status: 'error' }
    mocks.getMessage.mockReturnValueOnce(assistant).mockReturnValueOnce(assistant).mockReturnValueOnce(failedAssistant)
    mocks.markTerminalError.mockImplementationOnce(() => {
      throw new Error('database busy')
    })
    mocks.runtimeBusy.mockReturnValue(false)
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    mocks.listRecoverable.mockImplementation((sessionId?: string) =>
      sessionId === undefined || sessionId === 'target' ? [delivering] : []
    )

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })
    expect(mocks.finalize).not.toHaveBeenCalled()

    service.kick()
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.markTerminalError).toHaveBeenCalledTimes(2)
    expect(mocks.markTerminalError).toHaveBeenLastCalledWith('target', 'assistant-1')
    expect(mocks.finalize).toHaveBeenCalledWith({
      requestSessionId: 'target',
      requestMessageId: 'delivery-1',
      assistantMessageId: 'assistant-1',
      outcome: 'failed'
    })
  })

  it('does not repair a pending placeholder while terminal persistence is in flight', async () => {
    const delivering = { ...accepted, delivery: { ...accepted.delivery, status: 'delivering', turnRef: assistant.id } }
    mocks.listRecoverable.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [delivering] : []))
    mocks.getMessage.mockReturnValue(assistant)
    mocks.runtimeBusy.mockReturnValue(false)
    mocks.hasLiveStream.mockReturnValue(false)
    mocks.hasTerminalPersistenceInFlight.mockReturnValue(true)
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    for (const listener of mocks.idleListeners) listener({ sessionId: 'target' })
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.markTerminalError).not.toHaveBeenCalled()
    expect(mocks.finalize).not.toHaveBeenCalled()

    mocks.hasTerminalPersistenceInFlight.mockReturnValue(false)
    mocks.getMessage.mockReturnValue({ ...assistant, status: 'success' })
    for (const listener of mocks.idleListeners) listener({ sessionId: 'target' })
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.markTerminalError).not.toHaveBeenCalled()
    expect(mocks.finalize).toHaveBeenCalledWith({
      requestSessionId: 'target',
      requestMessageId: 'delivery-1',
      assistantMessageId: 'assistant-1',
      outcome: 'success'
    })
  })

  it('ignores row-roll terminal events', async () => {
    mocks.findByTurnRef.mockReturnValue(accepted)
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    for (const listener of mocks.terminalListeners) {
      listener({ sessionId: 'target', assistantMessageId: 'assistant-1', status: 'success', boundary: 'row-roll' })
    }
    await flush()

    expect(mocks.findByTurnRef).not.toHaveBeenCalled()
    expect(mocks.finalize).not.toHaveBeenCalled()
  })

  it('keeps a delivery owned when send throws after installing a live stream', async () => {
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])
    mocks.send.mockImplementation(() => {
      mocks.hasLiveStream.mockReturnValue(true)
      throw new Error('post-handoff lifecycle failure')
    })
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.fail).not.toHaveBeenCalled()
    expect(mocks.finalize).not.toHaveBeenCalled()
    expect(mocks.closeSession).not.toHaveBeenCalled()
  })

  it('fails a recovered delivery whose assistant placeholder was deleted without replaying it', async () => {
    const delivering = { ...accepted, delivery: { ...accepted.delivery, status: 'delivering', turnRef: 'missing' } }
    mocks.listRecoverable.mockReturnValue([delivering])
    mocks.getMessage.mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Message', 'missing')
    })
    const service = new AgentSessionDeliveryService()

    await service._doInit()

    expect(mocks.fail).toHaveBeenCalledWith(delivering, {
      code: 'DELIVERY_TURN_DELETED',
      message: 'The delivery turn was deleted before it could be recovered'
    })
    expect(mocks.validateDispatch).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('suppresses kicks while paused and compensates after the final hold releases', async () => {
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [accepted] : []))
    const service = new AgentSessionDeliveryService()
    await service._doInit()
    const hold = service.pause('backup')

    service.kick('target')
    await flush()
    expect(mocks.validateDispatch).not.toHaveBeenCalled()

    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])
    hold.dispose()
    await flush()
    await service.drainInFlight({ timeoutMs: 100 })
    expect(mocks.send).toHaveBeenCalledOnce()
  })

  it('rechecks write admission after asynchronous target validation', async () => {
    let finishValidation!: (value: {
      sessionId: string
      agentId: string
      agentUpdatedAt: string
      agentType: string
      uniqueModelId: string
    }) => void
    mocks.validateDispatch.mockReturnValue(
      new Promise((resolve) => {
        finishValidation = resolve
      })
    )
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [accepted] : []))
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    service.kick('target')
    await flush()
    const hold = service.pause('backup')
    finishValidation({
      sessionId: 'target',
      agentId: 'agent-1',
      agentUpdatedAt: now,
      agentType: 'claude-code',
      uniqueModelId: 'provider::model'
    })
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.persistDispatchTx).not.toHaveBeenCalled()
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
    mocks.listAccepted.mockReturnValue([])
    hold.dispose()
  })

  it('rechecks target ownership after asynchronous validation', async () => {
    let finishValidation!: (value: {
      sessionId: string
      agentId: string
      agentUpdatedAt: string
      agentType: string
      uniqueModelId: string
    }) => void
    mocks.validateDispatch.mockReturnValue(
      new Promise((resolve) => {
        finishValidation = resolve
      })
    )
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [accepted] : []))
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    service.kick('target')
    await flush()
    mocks.runtimeBusy.mockReturnValue(true)
    finishValidation({
      sessionId: 'target',
      agentId: 'agent-1',
      agentUpdatedAt: now,
      agentType: 'claude-code',
      uniqueModelId: 'provider::model'
    })
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.persistDispatchTx).not.toHaveBeenCalled()
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('fails permanently when the Session loses its validated Agent before the claim transaction', async () => {
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValue([])
    mocks.persistDispatchTx.mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Session', 'target')
    })
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.fail).toHaveBeenCalledWith(accepted, {
      code: 'TARGET_UNAVAILABLE',
      message: "Session with id 'target' not found"
    })
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('revalidates instead of dispatching an Agent snapshot changed before the claim transaction', async () => {
    const persisted = {
      assistantMessageId: assistant.id,
      savedMessages: [accepted, assistant]
    }
    mocks.listAccepted.mockReturnValueOnce([accepted]).mockReturnValueOnce([accepted]).mockReturnValue([])
    mocks.persistDispatchTx
      .mockImplementationOnce(() => {
        throw DataApiErrorFactory.concurrentModification('Agent', 'agent-1')
      })
      .mockReturnValue(persisted)
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.validateDispatch).toHaveBeenCalledTimes(2)
    expect(mocks.claim).toHaveBeenCalledOnce()
    expect(mocks.send).toHaveBeenCalledOnce()
  })

  it('bounds repeated concurrent-modification revalidation instead of spinning on one durable row', async () => {
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'target' ? [accepted] : []))
    mocks.persistDispatchTx.mockImplementation(() => {
      throw DataApiErrorFactory.concurrentModification('Agent', 'agent-1')
    })
    const service = new AgentSessionDeliveryService()
    await service._doInit()

    service.kick('target')
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.validateDispatch).toHaveBeenCalledTimes(2)
    expect(mocks.send).not.toHaveBeenCalled()
    expect(service.listActiveWork()).toEqual([])
  })

  describe('scheduled handoff recovery', () => {
    beforeEach(async () => {
      vi.useFakeTimers()
      deliveryOwner = new AgentSessionDeliveryService()
      await deliveryOwner._doInit()
      await deliveryOwner._doAllReady()
    })

    afterEach(async () => {
      scheduleRecoverySuspended = false
      manager.isWriteQuiesced = false
      await deliveryOwner._doStop()
      vi.useRealTimers()
    })

    function seedLostSettlement(status: 'failed' | 'cancelled', mismatched = false) {
      const taskId = 'plan-' + status
      const id = 'job-' + status
      const scheduledAt = Date.now()
      dbh.db
        .insert(jobScheduleTable)
        .values({
          id: taskId,
          type: 'agent.task',
          name: taskId,
          trigger: { kind: 'interval', ms: 60_000 },
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' }
        })
        .run()
      dbh.db
        .insert(jobTable)
        .values({
          id,
          scheduleId: taskId,
          type: 'agent.task',
          queue: 'pa-plan:' + taskId,
          status,
          input: { paPlanId: mismatched ? 'other-plan' : taskId },
          scheduledAt,
          finishedAt: scheduledAt
        })
        .run()
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id,
          jobId: id,
          taskId,
          agentId: 'agent-1',
          trigger: 'schedule',
          status: 'queued',
          planRevision: 1,
          targetSessionId: 'target',
          scheduledAt
        })
        .run()
    }

    function runs() {
      return dbh.db.select().from(agentTaskRunTable).orderBy(agentTaskRunTable.id).all()
    }

    it('repairs lost failure and cancellation callbacks on the global retry, never on session idle', async () => {
      seedLostSettlement('failed')
      seedLostSettlement('cancelled')
      for (const listener of mocks.idleListeners) listener({ sessionId: 'target' })
      await deliveryOwner.drainSessionQueues(['target'])
      expect(runs()).toMatchObject([{ status: 'queued' }, { status: 'queued' }])

      await vi.advanceTimersByTimeAsync(60_000)
      expect(runs()).toMatchObject([
        { id: 'job-cancelled', status: 'cancelled', reasonCode: 'handoff-cancelled', handoffAt: null },
        { id: 'job-failed', status: 'failed', reasonCode: 'handoff-failed', handoffAt: null }
      ])
      expect(mocks.send).not.toHaveBeenCalled()
    })

    it('leaves mismatched jobs queued without opening a write transaction', async () => {
      seedLostSettlement('failed', true)
      const writes = vi.spyOn(defaultServiceInstances.DbService, 'withWriteTx')
      try {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(runs()).toMatchObject([{ status: 'queued' }])
        expect(writes).not.toHaveBeenCalled()
      } finally {
        writes.mockRestore()
      }
    })

    it('defers handoff repair while delivery, stream writes or schedule recovery are suspended', async () => {
      seedLostSettlement('cancelled')
      const hold = deliveryOwner.pause('backup')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runs()).toMatchObject([{ status: 'queued' }])
      hold.dispose()
      manager.isWriteQuiesced = true
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runs()).toMatchObject([{ status: 'queued' }])
      manager.isWriteQuiesced = false
      scheduleRecoverySuspended = true
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runs()).toMatchObject([{ status: 'queued' }])
      scheduleRecoverySuspended = false
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runs()).toMatchObject([{ status: 'cancelled' }])
    })

    it('continues ordinary delivery when the handoff write rolls back and retries the repair later', async () => {
      seedLostSettlement('failed')
      mocks.listRecoverable.mockReturnValue([accepted])
      mocks.listAccepted.mockReturnValue([accepted])
      dbh.sqlite.exec(`CREATE TEMP TRIGGER reject_repair BEFORE UPDATE OF status ON agent_task_run
        BEGIN SELECT RAISE(ABORT, 'write unavailable'); END`)
      try {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(runs()).toMatchObject([{ status: 'queued' }])
        expect(mocks.send).toHaveBeenCalledOnce()
      } finally {
        dbh.sqlite.exec('DROP TRIGGER reject_repair')
      }
      mocks.listRecoverable.mockReturnValue([])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runs()).toMatchObject([{ status: 'failed' }])
    })
  })

  it('retries an accepted delivery after its workspace becomes available without another event', async () => {
    vi.useFakeTimers()
    try {
      const workspaceError = Object.assign(new Error('workspace volume is unavailable'), {
        name: 'AgentSessionWorkspaceError',
        retryable: true
      })
      mocks.listAccepted.mockImplementation((sessionId?: string) =>
        sessionId === undefined || sessionId === 'target' ? [accepted] : []
      )
      mocks.listRecoverable.mockImplementation((sessionId?: string) =>
        sessionId === undefined || sessionId === 'target' ? [accepted] : []
      )
      mocks.validateDispatch.mockRejectedValue(workspaceError)
      const service = new AgentSessionDeliveryService()
      await service._doInit()
      await service._doAllReady()
      await service.drainInFlight({ timeoutMs: 100 })

      expect(mocks.fail).not.toHaveBeenCalled()
      expect(mocks.persistDispatchTx).not.toHaveBeenCalled()
      expect(mocks.send).not.toHaveBeenCalled()

      mocks.validateDispatch.mockResolvedValue({
        sessionId: 'target',
        agentId: 'agent-1',
        agentUpdatedAt: now,
        agentType: 'claude-code',
        uniqueModelId: 'provider::model'
      })
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await vi.advanceTimersByTimeAsync(60_001)
      vi.runAllTicks()
      await service.drainInFlight({ timeoutMs: 100 })

      expect(mocks.send).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects Session archive before the DB write while its turn is unsettled', async () => {
    mocks.hasUnsettledTopicWork.mockReturnValue(true)
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    await expect(service.archiveSessions(['target'])).rejects.toMatchObject({
      name: 'AgentSessionArchiveBusyError',
      sessionIds: ['target']
    })

    expect(mocks.deleteByIds).not.toHaveBeenCalled()
    expect(mocks.closeSession).not.toHaveBeenCalled()
  })

  it('holds Session dispatch admission until archive runtime teardown settles', async () => {
    const dispatchLocks = new KeyedMutex()
    let releaseRuntime!: () => void
    const runtimeClosed = new Promise<void>((resolve) => {
      releaseRuntime = resolve
    })
    mocks.withDispatchLock.mockImplementation((topicId: string, fn: () => Promise<unknown>) =>
      dispatchLocks.runExclusive(topicId, fn)
    )
    mocks.deleteByIds.mockReturnValue({
      deletedIds: ['target'],
      taskScheduleIds: [],
      deliveryResults: [],
      purgedSystemWorkspacePaths: []
    })
    mocks.closeSession.mockReturnValue(runtimeClosed)
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    const deleting = service.archiveSessions(['target'])
    await vi.waitFor(() => expect(mocks.closeSession).toHaveBeenCalledWith('target'))

    let competingAdmissionEntered = false
    const competingAdmission = dispatchLocks.runExclusive('agent-session:target', async () => {
      competingAdmissionEntered = true
    })
    await flush()
    expect(competingAdmissionEntered).toBe(false)

    releaseRuntime()

    await expect(deleting).resolves.toEqual({ deletedIds: ['target'] })
    await competingAdmission
    expect(competingAdmissionEntered).toBe(true)
  })

  it('removes purged system workspaces after closing their runtimes', async () => {
    const order: string[] = []
    const workspacePath = '/mock/feature.agents.system_workspaces/2026-09-16/target'
    mocks.listSystemWorkspaceSessions.mockReturnValue([{ id: 'target', path: workspacePath, deletedAt: 1 }])
    mocks.deleteByIds.mockReturnValue({
      deletedIds: ['target'],
      taskScheduleIds: [],
      deliveryResults: [],
      purgedSystemWorkspacePaths: [workspacePath]
    })
    mocks.closeSession.mockImplementation(async () => {
      order.push('runtime-closed')
    })
    runtime.cancelSessionForks.mockImplementationOnce(async () => {
      order.push('forks-cancelled')
    })
    mocks.purgeSystemWorkspace.mockImplementation(async () => {
      order.push('workspace-removed')
      return true
    })
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    await expect(service.purgeSessions(['target'])).resolves.toEqual({
      deletedIds: ['target']
    })

    expect(order).toEqual(expect.arrayContaining(['forks-cancelled', 'runtime-closed']))
    expect(order.at(-1)).toBe('workspace-removed')
    expect(order.indexOf('forks-cancelled')).toBeLessThan(order.indexOf('workspace-removed'))
    expect(order.indexOf('runtime-closed')).toBeLessThan(order.indexOf('workspace-removed'))
  })

  it('keeps a committed archive successful when fork cleanup fails', async () => {
    mocks.deleteByIds.mockReturnValue({
      deletedIds: ['target'],
      taskScheduleIds: [],
      deliveryResults: [],
      purgedSystemWorkspacePaths: []
    })
    runtime.recoverSessionForks.mockRejectedValueOnce(new Error('manifest unavailable'))
    deliveryOwner = new AgentSessionDeliveryService()
    await expect(new AgentLifecycleService().archiveSessions(['target'])).resolves.toEqual({
      deletedIds: ['target']
    })
    expect(mocks.closeSession).toHaveBeenCalledWith('target')
  })

  it('keeps a committed permanent deletion successful when workspace cleanup fails', async () => {
    const workspacePath = '/mock/feature.agents.system_workspaces/2026-09-16/target'
    const cleanupError = new Error('workspace busy')
    mocks.listSystemWorkspaceSessions.mockReturnValue([{ id: 'target', path: workspacePath, deletedAt: 1 }])
    mocks.deleteByIds.mockReturnValue({
      deletedIds: ['target'],
      taskScheduleIds: [],
      deliveryResults: [],
      purgedSystemWorkspacePaths: [workspacePath]
    })
    mocks.purgeSystemWorkspace.mockRejectedValue(cleanupError)
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    await expect(service.purgeSessions(['target'])).resolves.toEqual({ deletedIds: ['target'] })

    expect(mocks.logger.warn).toHaveBeenCalledWith('Failed to remove purged Agent Session workspace', {
      workspacePath,
      error: cleanupError
    })
  })

  it.each([true, false])(
    'rejects Agent archive when a Session is unsettled (archiveSessions=%s)',
    async (archiveSessions) => {
      mocks.listActiveIdsByAgent.mockReturnValue(['target'])
      mocks.hasUnsettledTopicWork.mockReturnValue(true)
      const delivery = new AgentSessionDeliveryService()
      deliveryOwner = delivery
      const service = new AgentLifecycleService()
      await delivery._doInit()

      await expect(service.archiveAgent('agent-1', { archiveSessions })).rejects.toMatchObject({
        name: 'AgentSessionArchiveBusyError',
        sessionIds: ['target']
      })

      expect(mocks.deleteAgent).not.toHaveBeenCalled()
    }
  )

  it("rejects clearing an Agent's Sessions when one is unsettled", async () => {
    mocks.listActiveIdsByAgent.mockReturnValue(['target'])
    mocks.hasUnsettledTopicWork.mockReturnValue(true)
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    await expect(service.archiveAgentSessions('agent-1')).rejects.toMatchObject({
      name: 'AgentSessionArchiveBusyError',
      sessionIds: ['target']
    })

    expect(mocks.deleteByIds).not.toHaveBeenCalled()
  })

  it('drains expired Session runtimes before hard-deleting their rows', async () => {
    let releaseRuntime!: () => void
    const runtimeDrained = new Promise<void>((resolve) => {
      releaseRuntime = resolve
    })
    mocks.listExpiredTrashIds.mockReturnValue(['expired-session'])
    mocks.abortAndDrain.mockReturnValue(runtimeDrained)
    mocks.purgeExpiredByIdsTx.mockReturnValue(['expired-session'])
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()

    const purge = service.purgeExpiredSessions(500, 10)
    await vi.waitFor(() =>
      expect(mocks.abortAndDrain).toHaveBeenCalledWith('agent-session:expired-session', 'agent-session-retention-purge')
    )
    expect(mocks.purgeExpiredByIdsTx).not.toHaveBeenCalled()

    releaseRuntime()

    await expect(purge).resolves.toEqual({ purgedIds: ['expired-session'], hasMore: false, deferredWorkspacePaths: [] })
    expect(mocks.purgeExpiredByIdsTx).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.any(Function) }),
      ['expired-session'],
      500,
      {
        purgedSystemWorkspacePaths: expect.any(Array)
      }
    )
    expect(delivery.isWriteQuiesced).toBe(false)
  })

  it('does not drain a Session restored before its retention purge acquires ownership', async () => {
    let markRestored!: () => void
    let restored = false
    const restoreGate = new Promise<{ id: string }>((resolve) => {
      markRestored = () => {
        restored = true
        resolve({ id: 'expired-session' })
      }
    })
    mocks.restore.mockReturnValue(restoreGate)
    mocks.isExpiredTrash.mockImplementation(() => !restored)
    mocks.listExpiredTrashIds.mockReturnValue(['expired-session'])
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()

    const restore = service.restoreSession('expired-session')
    await vi.waitFor(() => expect(mocks.restore).toHaveBeenCalledWith('expired-session'))
    const purge = service.purgeExpiredSessions(500, 10)

    await flush()
    expect(mocks.abortAndDrain).not.toHaveBeenCalled()
    markRestored()

    await expect(restore).resolves.toEqual({ id: 'expired-session' })
    await expect(purge).resolves.toEqual({ purgedIds: [], hasMore: false, deferredWorkspacePaths: [] })
    expect(mocks.isExpiredTrash).toHaveBeenCalledWith('expired-session', 500)
    expect(mocks.abortAndDrain).not.toHaveBeenCalled()
  })

  it('keeps restoration behind an in-progress retention purge', async () => {
    let releaseRuntime!: () => void
    const runtimeDrained = new Promise<void>((resolve) => {
      releaseRuntime = resolve
    })
    const order: string[] = []
    mocks.listExpiredTrashIds.mockReturnValue(['expired-session'])
    mocks.abortAndDrain.mockImplementation(async () => {
      order.push('drain')
      await runtimeDrained
    })
    mocks.purgeExpiredByIdsTx.mockImplementation(() => {
      order.push('purge')
      return ['expired-session']
    })
    mocks.restore.mockImplementation(() => {
      order.push('restore')
      throw DataApiErrorFactory.notFound('Session', 'expired-session')
    })
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()

    const purge = service.purgeExpiredSessions(500, 10)
    await vi.waitFor(() => expect(mocks.abortAndDrain).toHaveBeenCalledOnce())
    const restore = service.restoreSession('expired-session')
    await flush()
    expect(mocks.restore).not.toHaveBeenCalled()

    releaseRuntime()

    await expect(purge).resolves.toEqual({ purgedIds: ['expired-session'], hasMore: false, deferredWorkspacePaths: [] })
    await expect(restore).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(order).toEqual(['drain', 'purge', 'restore'])
  })

  it('waits for in-flight Session delivery admission before hard deletion', async () => {
    let releaseValidation!: () => void
    const validation = new Promise<Awaited<ReturnType<typeof mocks.validateDispatch>>>((resolve) => {
      releaseValidation = () =>
        resolve({
          sessionId: 'expired-session',
          agentId: 'agent-1',
          agentUpdatedAt: now,
          agentType: 'claude-code',
          uniqueModelId: 'provider::model'
        })
    })
    const request = { ...accepted, sessionId: 'expired-session' }
    mocks.listAccepted.mockImplementation((sessionId?: string) => (sessionId === 'expired-session' ? [request] : []))
    mocks.validateDispatch.mockReturnValue(validation)
    mocks.listExpiredTrashIds.mockReturnValue(['expired-session'])
    mocks.purgeExpiredByIdsTx.mockReturnValue(['expired-session'])
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()
    delivery.kick('expired-session')
    await vi.waitFor(() => expect(mocks.validateDispatch).toHaveBeenCalled())

    const purge = service.purgeExpiredSessions(500, 10)
    await vi.waitFor(() => expect(mocks.abortAndDrain).toHaveBeenCalled())
    expect(mocks.purgeExpiredByIdsTx).not.toHaveBeenCalled()

    releaseValidation()

    await expect(purge).resolves.toEqual({ purgedIds: ['expired-session'], hasMore: false, deferredWorkspacePaths: [] })
    expect(mocks.purgeExpiredByIdsTx).toHaveBeenCalledOnce()
  })

  it('keeps purge paused until every runtime drain settles and commits no partial batch', async () => {
    let releaseSlowDrain!: () => void
    const slowDrain = new Promise<void>((resolve) => {
      releaseSlowDrain = resolve
    })
    mocks.listExpiredTrashIds.mockReturnValue(['failed-session', 'slow-session'])
    mocks.abortAndDrain.mockImplementation((topicId: string) => {
      if (topicId === 'agent-session:failed-session') return Promise.reject(new Error('drain failed'))
      return slowDrain
    })
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()

    let settled = false
    const purge = service.purgeExpiredSessions(500, 10)
    void purge.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    await vi.waitFor(() => expect(mocks.abortAndDrain).toHaveBeenCalledTimes(2))
    await flush()

    expect(settled).toBe(false)
    expect(delivery.isWriteQuiesced).toBe(true)
    expect(mocks.purgeExpiredByIdsTx).not.toHaveBeenCalled()

    releaseSlowDrain()

    await expect(purge).rejects.toThrow('drain failed')
    expect(delivery.isWriteQuiesced).toBe(false)
    expect(mocks.purgeExpiredByIdsTx).not.toHaveBeenCalled()
  })

  it('uses the selected candidate count to report another purge page after a restored row is skipped', async () => {
    mocks.listExpiredTrashIds.mockReturnValue(['restored-session', 'expired-session'])
    mocks.isExpiredTrash.mockImplementation((sessionId: string) => sessionId === 'expired-session')
    mocks.purgeExpiredByIdsTx.mockReturnValue(['expired-session'])
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()

    await expect(service.purgeExpiredSessions(500, 2)).resolves.toEqual({
      purgedIds: ['expired-session'],
      hasMore: true,
      deferredWorkspacePaths: []
    })
    expect(mocks.abortAndDrain).toHaveBeenCalledOnce()
    expect(mocks.purgeExpiredByIdsTx).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.any(Function) }),
      ['expired-session'],
      500,
      {
        purgedSystemWorkspacePaths: expect.any(Array)
      }
    )
  })

  it('closes duplicate placeholder runtimes through the delivery owner', async () => {
    mocks.reuseOrCreate.mockReturnValue({
      session: { id: 'retained' },
      created: false,
      deletedDuplicateSessionIds: ['duplicate'],
      deliveryResults: []
    })
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    await expect(
      service.reuseOrCreateSession({ agentId: 'agent-1', workspace: { type: 'system' } })
    ).resolves.toMatchObject({
      session: { id: 'retained' },
      deletedDuplicateSessionIds: ['duplicate']
    })

    expect(mocks.closeSession).toHaveBeenCalledWith('duplicate')
  })

  it('keeps overlapping same-key deletions drain-visible until both settle', async () => {
    let releaseFirstClose!: () => void
    const firstClose = new Promise<void>((resolve) => {
      releaseFirstClose = resolve
    })
    mocks.deleteByIds
      .mockReturnValueOnce({
        deletedIds: ['target'],
        taskScheduleIds: [],
        deliveryResults: [],
        purgedSystemWorkspacePaths: []
      })
      .mockReturnValueOnce({ deletedIds: [], taskScheduleIds: [], deliveryResults: [], purgedSystemWorkspacePaths: [] })
    mocks.closeSession.mockReturnValueOnce(firstClose)
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    const first = service.archiveSessions(['target'])
    await vi.waitFor(() => expect(mocks.closeSession).toHaveBeenCalledWith('target'))
    const second = service.archiveSessions(['target'])

    let drained = false
    const drain = service.drainInFlight({ timeoutMs: 5_000 }).then((result) => {
      drained = true
      return result
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(drained).toBe(false)

    releaseFirstClose()
    await Promise.all([first, second])
    await expect(drain).resolves.toEqual({ stragglerIds: [] })
  })

  it('pauses every affected runtime before closing it when deleting an Agent with Sessions', async () => {
    mocks.deleteAgent.mockReturnValue({
      ...agentDeletionResult,
      deletedSessionIds: ['target'],
      affectedSessionIds: ['target'],
      deliveryResults: []
    })
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    await service.archiveAgent('agent-1', { archiveSessions: true })

    expect(mocks.pauseRuntimeTurn).toHaveBeenCalledWith('agent-session:target', 'target-agent-deleted')
    expect(mocks.closeSession).toHaveBeenCalledWith('target')
    expect(mocks.pauseRuntimeTurn.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.closeSession.mock.invocationCallOrder[0]
    )
  })

  it('pauses an active retained Session before closing it after Agent deletion', async () => {
    mocks.deleteAgent.mockReturnValue({
      ...agentDeletionResult,
      affectedSessionIds: ['target'],
      deliveryResults: [{ ...accepted, delivery: { ...accepted.delivery, status: 'failed' } }]
    })
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    await service.archiveAgent('agent-1', { archiveSessions: false })

    expect(mocks.pauseRuntimeTurn).toHaveBeenCalledWith('agent-session:target', 'target-agent-deleted')
    expect(mocks.pauseRuntimeTurn.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.closeSession.mock.invocationCallOrder[0]
    )
  })

  it('resolves committed Agent deletion and retries deliveries when runtime close fails', async () => {
    const closeError = new Error('close failed')
    mocks.deleteAgent.mockReturnValue({
      ...agentDeletionResult,
      affectedSessionIds: ['target'],
      deliveryResults: [{ ...accepted, sessionId: 'sender', delivery: { ...accepted.delivery, status: 'failed' } }]
    })
    mocks.closeSession.mockRejectedValue(closeError)
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()

    await expect(service.archiveAgent('agent-1', { archiveSessions: false })).resolves.toEqual({
      deleted: true
    })
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.listAccepted).toHaveBeenCalledWith('sender')
    expect(mocks.listAccepted).toHaveBeenCalledWith('target')
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: 'target', error: closeError })
    )
  })

  it('retries affected retained Sessions after permanent Agent deletion', async () => {
    mocks.deleteAgent.mockReturnValue({
      ...agentDeletionResult,
      affectedSessionIds: ['target'],
      deliveryResults: []
    })
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()

    await service.purgeAgent('agent-1')
    await service.drainInFlight({ timeoutMs: 100 })

    expect(mocks.listAccepted).toHaveBeenCalledWith('target')
  })

  it('clears ordinary conversations without closing a managed worker of the same Agent', async () => {
    const ordinary = ['session-1', 'session-not-loaded']
    mocks.listActiveIdsByAgent.mockImplementation((_agentId, options) =>
      options?.ordinaryOnly ? ordinary : [...ordinary, 'managed-worker']
    )
    mocks.deleteByIds.mockImplementation((ids) => ({
      deletedIds: [...ids],
      taskScheduleIds: [],
      deliveryResults: [],
      purgedSystemWorkspacePaths: []
    }))
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()

    await expect(service.archiveAgentSessions('agent-1')).resolves.toEqual({
      deletedIds: ['session-1', 'session-not-loaded']
    })

    expect(mocks.deleteByIds).toHaveBeenCalledWith(ordinary, {
      permanent: false,
      onArchivedSystemWorkspacesTx: expect.any(Function)
    })
    expect(mocks.closeSession).toHaveBeenCalledWith('session-1')
    expect(mocks.closeSession).toHaveBeenCalledWith('session-not-loaded')
    expect(mocks.closeSession).not.toHaveBeenCalledWith('managed-worker')
  })

  it.each(['commit', 'rollback'])('defers the next delivery during workspace deletion (%s)', async (outcome) => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({
        id: 'workspace',
        name: 'workspace',
        path: '/workspace',
        type: 'user',
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'target',
        name: 'target',
        workspaceId: 'workspace',
        orderKey: 'a0'
      })
      .run()
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const lifecycle = new AgentLifecycleService()
    lifecycleOwner = lifecycle
    await delivery._doInit()
    const locks = new KeyedMutex()
    mocks.withDispatchLock.mockImplementation((topic: string, fn: () => Promise<unknown>) =>
      locks.runExclusive(topic, fn)
    )
    const queued = { ...accepted, id: 'work-B' }
    const other = { ...accepted, id: 'other', sessionId: 'elsewhere' }
    const pending = new Map([
      ['target', queued],
      ['elsewhere', other]
    ])
    mocks.listAccepted.mockImplementation((id: string) => (pending.has(id) ? [pending.get(id)] : []))
    mocks.getMessage.mockImplementation((id: string) => pending.get(id))
    mocks.claim.mockImplementation((_tx, id: string) => {
      const item = pending.get(id)
      pending.delete(id)
      return item
    })
    mocks.abortAndDrain.mockImplementationOnce((topic: string) =>
      locks.runExclusive(topic, async () => {
        for (const listener of mocks.terminalListeners)
          listener({ sessionId: 'target', assistantMessageId: 'work-A', status: 'paused' })
        delivery.kick('elsewhere')
        await delivery.drainSessionQueues(['elsewhere'])
      })
    )
    const admissions: string[][] = []
    mocks.deleteWorkspace.mockImplementationOnce(() => {
      admissions.push(mocks.claim.mock.calls.map((call) => call[1]))
      if (outcome === 'rollback') throw new Error('workspace transaction failed')
      return { deletedIds: ['target'], taskScheduleIds: [], deliveryResults: [] }
    })
    const deletion = lifecycle.deleteWorkspace('workspace')
    if (outcome === 'rollback') await expect(deletion).rejects.toThrow('workspace transaction failed')
    else await expect(deletion).resolves.toEqual({ deletedIds: ['target'] })
    await delivery.drainSessionQueues(['target'])
    expect(admissions).toEqual([['elsewhere']])
    expect(mocks.claim.mock.calls.map((call) => call[1])).toEqual(
      outcome === 'rollback' ? ['elsewhere', 'target'] : ['elsewhere']
    )
  })

  it('closes deleted workspace runtimes through the delivery owner', async () => {
    mocks.deleteWorkspace.mockReturnValue({
      deletedIds: ['target'],
      taskScheduleIds: [],
      deliveryResults: []
    })
    const delivery = new AgentSessionDeliveryService()
    deliveryOwner = delivery
    const service = new AgentLifecycleService()
    await delivery._doInit()

    await service.deleteWorkspace('workspace-1')

    expect(mocks.closeSession).toHaveBeenCalledWith('target')
  })

  it('keeps lifecycle admission paused until every ingress hold is released', async () => {
    const service = new AgentLifecycleService()
    mocks.restore.mockReturnValue({ id: 'target' })
    const backup = service.pauseIngress('backup')
    const other = service.pauseIngress('other')
    await expect(service.restoreSession('target')).rejects.toThrow('paused')
    backup.dispose()
    backup.dispose()
    await expect(service.restoreSession('target')).rejects.toThrow('paused')
    other.dispose()
    await expect(service.restoreSession('target')).resolves.toEqual({ id: 'target' })
  })

  it('drains accepted lifecycle work during backup and shutdown without admitting new commands', async () => {
    let releaseClose!: () => void
    const closing = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    mocks.closeSession.mockReturnValue(closing)
    mocks.deleteByIds.mockReturnValue({
      deletedIds: ['target'],
      taskScheduleIds: [],
      deliveryResults: [],
      purgedSystemWorkspacePaths: []
    })
    deliveryOwner = new AgentSessionDeliveryService()
    const service = new AgentLifecycleService()
    const archive = service.archiveSessions(['target'])
    await vi.waitFor(() => expect(mocks.closeSession).toHaveBeenCalledWith('target'))
    const hold = service.pauseIngress('backup')
    const verdict = await service.drainIngress({ timeoutMs: 5 })
    expect(verdict.stragglerIds).toEqual(['archive-sessions:target'])
    let stopped = false
    const stop = service._doStop().then(() => {
      stopped = true
    })
    hold.dispose()
    await expect(service.restoreSession('target')).rejects.toThrow('paused')
    expect(stopped).toBe(false)
    releaseClose()
    await Promise.all([archive, stop])
    expect((await service.drainIngress({ timeoutMs: 100 })).stragglerIds).toEqual([])
  })
})
