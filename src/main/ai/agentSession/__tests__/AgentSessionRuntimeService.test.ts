import { randomUUID } from 'node:crypto'
import type * as FsPromises from 'node:fs/promises'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { defaultServiceInstances } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import type { SubmitResult } from '@cherrystudio/agent-runtime'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import type * as ForkDataModule from '@data/services/AgentSessionForkService'
import type * as SessionMessageModule from '@data/services/AgentSessionMessageService'
import type * as SessionModule from '@data/services/AgentSessionService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import type * as UsageRecordModule from '@data/services/AiUsageRecordService'
import { getAgentSessionRuntimeTurns } from '@main/ai/agentSession/agentSessionRuntimeState'
import type { AgentSessionForkResources } from '@main/ai/agentSession/fork/resources'
import {
  ACP_HOST_PERMISSION_MODE_ID,
  getAcpHostPermissionModeSelection,
  isAcpHostPermissionMode,
  type AcpHostPermissionMode
} from '@main/ai/runtime/acp/acpPermissionPolicy'
import { DurableForkCheckpointSchema } from '@main/ai/runtime/piDurable/forkCheckpoint'
import type {
  AgentRuntimeConnection,
  AgentRuntimeEvent,
  AgentRuntimeInput,
  RuntimeCatalogCommand
} from '@main/ai/runtime/types'
import type { StreamDoneResult, StreamErrorResult, StreamPausedResult } from '@main/ai/streamManager'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { MessageRuntimeTimingCollector } from '@main/ai/streamManager/MessageRuntimeTimingCollector'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { t } from '@main/i18n'
import { MessagePartBody } from '@main/utils/MessagePartBody'
import { AGENT_SESSION_API_RETRY_CACHE_KEY } from '@shared/ai/agentSessionApiRetry'
import {
  AGENT_SESSION_BUSY_REASONS,
  AGENT_SESSION_BUSY_SCOPES,
  AGENT_SESSION_READINESS_CACHE_KEY,
  type AgentSessionBusyReason,
  type AgentSessionBusyScope
} from '@shared/ai/agentSessionReadiness'
import { AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY } from '@shared/ai/agentSessionRuntimeControls'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { LocalAgentSelection, LocalAgentSessionView } from '@shared/ai/localAgent'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import { localLlmUniqueModelId } from '@shared/data/presets/localLlm'
import { CodeCli } from '@shared/types/codeCli'

import type { AgentRuntimeConnectInput, AgentRuntimeUserInput } from '../../runtime/types'
import type * as ForkResourcesModule from '../fork/resources'
import { RootMessageProjection } from '../RootMessageProjection'

vi.mock('../recoverSessionDeliveries', () => ({
  recoverSessionDeliveries: vi.fn(() => new Set<string>())
}))

const mocks = vi.hoisted(() => ({
  saveMessage: vi.fn(),
  replaceMessageParts: vi.fn(),
  getSessionMessage: vi.fn(),
  getStoredMessagePart: vi.fn(),
  getStoredMessageParts: vi.fn(),
  findStoredToolOwners: vi.fn(),
  hasSessionMessages: vi.fn<(_sessionId: string) => boolean>(),
  hasSessionMessage: vi.fn<(_sessionId: string, _messageId: string) => boolean>(() => true),
  stagedFollowups: vi.fn<(_sessionId: string) => Array<{ messageId: string; contextId: string | null }>>(() => []),
  applyToolApprovalDecision: vi.fn(),
  applyPendingToolApprovalDecision: vi.fn(),
  retireAbandonedApproval: vi.fn(),
  getLastRuntimeResumeToken: vi.fn(),
  captureHead: vi.fn<() => string>(() => 'branch-head'),
  relocateSystemWorkspaces: vi.fn<() => Promise<Set<string>>>(),
  sharesBranch: vi.fn(),
  findCrashOrphanedAssistantMessages: vi.fn(),
  resolveCrashOrphanedMessages: vi.fn(),
  transitionSessionDelivery: vi.fn(),
  finalizeSessionDelivery: vi.fn(),
  failSessionDelivery: vi.fn(),
  maybeRenameAgentSession: vi.fn(),
  applicationGet: vi.fn(),
  startRuntimeTurn: vi.fn(),
  getInteractionWindow: vi.fn(),
  getWindow: vi.fn(),
  abortStream: vi.fn(),
  suspendUnadmittedRuntimeTurn: vi.fn().mockResolvedValue(undefined),
  pauseRuntimeTurn: vi.fn(),
  broadcastTopicError: vi.fn(),
  broadcast: vi.fn(),
  resolveToolApproval: vi.fn(),
  retireToolApproval: vi.fn(),
  terminateHeldTopicStream: vi.fn(),
  cacheSetShared: vi.fn(),
  cacheGetShared: vi.fn(),
  cacheDeleteShared: vi.fn(),
  cachePersist: new Map<string, unknown>(),
  closeWarmQueries: vi.fn(),

  closeWarmSession: vi.fn().mockResolvedValue(undefined),
  getSessionById: vi.fn(),
  getAgent: vi.fn(),
  ensureTraceId: vi.fn(),
  recordUsage: vi.fn(),
  associateUsage: vi.fn(),
  trackTokenUsage: vi.fn()
}))

const forkRecoveryMocks = vi.hoisted(() => ({
  getPath: vi.fn<(key: string) => string>(),
  journals: vi.fn<() => AgentSessionForkResources[]>(() => []),
  hasPublishedSession: vi.fn(() => false),
  writeJournal: vi.fn<(journal: AgentSessionForkResources) => void>(),
  removeJournal: vi.fn<(operationId: string) => void>(),
  read: vi.fn()
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return { ...actual, rm: vi.fn(actual.rm) }
})

vi.mock('@data/services/AgentSessionForkService', async (importOriginal) => ({
  ...(await importOriginal<typeof ForkDataModule>()),
  agentSessionForkService: {
    hasPublishedSession: forkRecoveryMocks.hasPublishedSession,
    read: forkRecoveryMocks.read
  }
}))

vi.mock('../fork/resources', async (importOriginal) => ({
  ...(await importOriginal<typeof ForkResourcesModule>()),
  readForkResources: forkRecoveryMocks.journals,
  writeForkResources: forkRecoveryMocks.writeJournal,
  removeForkResources: forkRecoveryMocks.removeJournal
}))

vi.mock('../relocateSystemWorkspaces', () => ({
  relocateSystemWorkspaces: mocks.relocateSystemWorkspaces
}))

vi.mock('@data/services/AgentSessionService', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>()
  return {
    agentSessionService: Object.assign(Object.create(actual.agentSessionService), {
      getById: (id: string) => ({ workspace: { path: '/workspace' }, ...mocks.getSessionById(id) }),
      ensureTraceId: mocks.ensureTraceId
    })
  }
})

vi.mock('@data/services/AgentService', () => ({
  agentService: { getAgent: mocks.getAgent, onAgentUpdated: () => () => {} }
}))

vi.mock('@data/services/AgentSessionMessageService', async (importOriginal) => {
  const { agentSessionMessageService } = await importOriginal<typeof SessionMessageModule>()
  return {
    agentSessionMessageService: {
      onBranchSelected: () => () => {},
      saveMessage: mocks.saveMessage,
      lastTimelinePosition: () => 0,
      replaceMessageParts: mocks.replaceMessageParts,
      markAssistantMessageTerminalError: vi.fn(),
      getHistoryRevisionTimestamp: () => undefined,
      getSessionMessage: mocks.getSessionMessage,
      getStoredMessagePart: mocks.getStoredMessagePart,
      getStoredMessageParts: mocks.getStoredMessageParts,
      findStoredToolOwners: mocks.findStoredToolOwners,
      hasSessionMessages: mocks.hasSessionMessages,
      hasSessionMessage: mocks.hasSessionMessage,
      stagedFollowups: mocks.stagedFollowups,
      hasContextModelInput: agentSessionMessageService.hasContextModelInput.bind(agentSessionMessageService),
      applyToolApprovalDecision: mocks.applyToolApprovalDecision,
      applyPendingToolApprovalDecision: mocks.applyPendingToolApprovalDecision,
      retireAbandonedApproval: mocks.retireAbandonedApproval,
      getLastRuntimeResumeToken: mocks.getLastRuntimeResumeToken,
      getNativeSessionId: vi.fn(),
      captureHead: mocks.captureHead,
      branchTip: (_sessionId: string, messageId: string) => messageId,
      linkReply: vi.fn(),
      bindInputContextTx: agentSessionMessageService.bindInputContextTx.bind(agentSessionMessageService),
      releaseInputBindingTx: agentSessionMessageService.releaseInputBindingTx.bind(agentSessionMessageService),
      markUserMessageUnsent: agentSessionMessageService.markUserMessageUnsent.bind(agentSessionMessageService),
      sharesBranch: mocks.sharesBranch,
      findCrashOrphanedAssistantMessages: mocks.findCrashOrphanedAssistantMessages,
      resolveCrashOrphanedMessages: mocks.resolveCrashOrphanedMessages,
      transitionSessionDelivery: mocks.transitionSessionDelivery,
      finalizeSessionDelivery: mocks.finalizeSessionDelivery,
      failSessionDelivery: mocks.failSessionDelivery
    }
  }
})

vi.mock('@data/services/AiUsageRecordService', async (importOriginal) => {
  const actual = await importOriginal<typeof UsageRecordModule>()
  return {
    ...actual,
    aiUsageRecordService: Object.assign(Object.create(actual.aiUsageRecordService), {
      recordInvocation: mocks.recordUsage,
      associateInvocation: mocks.associateUsage
    })
  }
})

vi.mock('@main/ai/utils/usageCapture', () => ({
  createAiUsageCaptureContext: (input: unknown) => input
}))

vi.mock('@main/services/TopicNamingService', () => ({
  topicNamingService: { maybeRenameAgentSession: mocks.maybeRenameAgentSession }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const get = result.application.getContainer().get.bind(result.application.getContainer())
  result.application.get.mockImplementation((name: string) =>
    name === 'DbService' || name === 'RuntimeActivityService' ? get(name) : mocks.applicationGet(name)
  )
  result.application.getPath.mockImplementation(forkRecoveryMocks.getPath)
  return result
})

const realFs = await vi.importActual<typeof FsPromises>('node:fs/promises')
const { AgentSessionForkOperations } = await import('../fork')
const { AgentSessionRuntimeService } = await import('../AgentSessionRuntimeService')
const { ComposerFollowupQueueService } = await import('../../ComposerFollowupQueueService')
const { runtimeDriverRegistry } = await import('../../runtime/registry')
const { toolApprovalRegistry } = await import('../../toolApproval/ToolApprovalRegistry')
const busyScopes = AGENT_SESSION_BUSY_SCOPES
const followupQueue = defaultServiceInstances.ComposerFollowupQueueService.hasQueuedItemsForSession

function registerPendingApproval() {
  toolApprovalRegistry.register({
    approvalId: 'busy-approval',
    sessionId: 'session-1',
    toolCallId: 'busy-tool-call',
    toolName: 'Bash',
    originalInput: {},
    resolve: vi.fn()
  })
}

const baseTurnInput = {
  sessionId: 'session-1',
  topicId: 'agent-session:session-1',
  agentId: 'agent-1',
  agentType: 'test-runtime',
  modelId: 'claude-code::claude-sonnet-4-5' as any,
  assistantMessageId: 'assistant-1',
  // Container-level session trace id (cached on the entry, drives the connection traceparent).
  traceId: 'a'.repeat(32)
}
const switchedModelId = 'claude-code::claude-opus-4-5' as any

function userMessage(id: string, knowledgeBaseIds: string[] = []) {
  return {
    id,
    topicId: 'agent-session:session-1',
    parentId: null,
    role: 'user',
    data: {
      parts: [
        { type: 'text', text: 'hello' },
        ...(knowledgeBaseIds.length ? [{ type: 'data-knowledge-scope', data: { baseIds: knowledgeBaseIds } }] : [])
      ]
    },
    status: 'success',
    createdAt: '',
    updatedAt: ''
  } as any
}

const dbh = setupTestDatabase()
const { agentSessionMessageService: realMessages } = await vi.importActual<typeof SessionMessageModule>(
  '@data/services/AgentSessionMessageService'
)

function saveSteerInputs(...messages: ReturnType<typeof userMessage>[]): string {
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'workspace-1', name: 'Work', type: 'user', path: '/test/work', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'session-1', workspaceId: 'workspace-1', name: 'Session', orderKey: 'a0' })
    .run()
  const context = contexts.reserveBranchTx(dbh.db, {
    sessionId: 'session-1',
    runtimeKind: 'claude-code',
    runtimeMeta: { configDir: '/test/claude' },
    nativeThreadId: 'native-session',
    status: 'active'
  })
  for (const { id, data } of messages)
    realMessages.saveMessage({ sessionId: 'session-1', message: { id, data, role: 'user', status: 'success' } })
  return context.id
}

type Steer = NonNullable<AgentRuntimeInput['steer']>['submit']
function steering(
  submit: Steer = async ({ inputId }) => ({ status: 'acknowledged', inputId, facts: ['accepted', 'queued'] })
) {
  return { steer: { whenIdle: 'reject', submit } } satisfies AgentRuntimeInput
}
function refuseSteer(inputId: Parameters<Steer>[0]['inputId']): SubmitResult {
  return { status: 'rejected', inputId, error: { operation: 'steer', code: 'turn-ended', message: 'Turn ended' } }
}

function terminalListener(handle: { listeners: any[] }) {
  const listener = handle.listeners.find((item) => item.id === 'agent-runtime:session-1')
  if (!listener) throw new Error('terminal listener missing')
  return listener
}

function persistenceListener(handle: { listeners: any[] }) {
  const listener = handle.listeners.find((item) => String(item.id).startsWith('persistence:agents-db:'))
  if (!listener) throw new Error('persistence listener missing')
  return listener
}

function contextReading(tokens: number, model = 'native-model') {
  return {
    status: 'confirmed' as const,
    value: {
      model,
      revision: `r${tokens}`,
      contextWindow: 100,
      used: { tokens, precision: 'reported' as const },
      basis: 'current-context' as const
    }
  }
}

function getEntry(service: InstanceType<typeof AgentSessionRuntimeService>) {
  const entry = (service as any).entries.get('session-1')
  if (!entry || Object.hasOwn(entry, 'currentTurn')) return entry

  // Keep common turn/queue/connection projections readable while routing white-box access through
  // the converged runtime state. Production entries expose only `runtimeState`.
  Object.defineProperties(entry, {
    currentTurn: {
      configurable: true,
      get: () => {
        const execution = entry.runtimeState.execution
        if (execution.kind === 'turn') return execution.reply.turn
        if (execution.kind === 'run-handoff') return execution.reply.turn
        if (execution.kind === 'autonomous-turn') return execution.reply.turn
        return execution.lastTurn
      },
      set: (turn) => {
        entry.runtimeState.execution = turn
          ? { kind: 'turn', reply: { turn, delivery: { kind: 'attaching' }, admission: 'pending', buffer: [] } }
          : { kind: 'idle' }
      }
    },
    pendingTurns: {
      configurable: true,
      get: () => entry.runtimeState.queue,
      set: (queue) => {
        entry.runtimeState.queue = queue
      }
    },
    connection: {
      configurable: true,
      get: () => {
        const connection = entry.runtimeState.connection
        return connection.kind === 'connected' ? connection.connection : undefined
      },
      set: (connection) => {
        entry.contextUsageModel = entry.modelId
        if (connection?.threadInput) entry.connectionGeneration ??= 'test-generation'
        entry.runtimeState.connection = connection
          ? { kind: 'connected', connection, occupancy: {} }
          : { kind: 'disconnected' }
      }
    }
  })
  return entry
}

function markEntryTurnAdmitted(entry: any): void {
  if (entry.runtimeState.execution.kind !== 'turn') {
    throw new Error(`Expected a normal turn, received ${entry.runtimeState.execution.kind}`)
  }
  entry.runtimeState.execution.reply.admission = 'admitted'
}

function setRunHandoff(service: InstanceType<typeof AgentSessionRuntimeService>, entry: any): void {
  const input = { message: userMessage('steer-1'), systemReminder: true }
  entry.pendingInputs = new Map([[input.message.id, { input, generation: entry.connectionGeneration }]])
  ;(service as any).handleRuntimeEvent(entry, { type: 'run-started', inputIds: [input.message.id] })
}

function createAsyncQueue<T>(beforeClose?: () => unknown | Promise<unknown>) {
  let ended = false
  const items: T[] = []
  const waiters: Array<(value: IteratorResult<T>) => void> = []
  const end = () => {
    ended = true
    for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true })
  }
  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          const item = items.shift()
          if (item) return Promise.resolve({ value: item, done: false })
          if (ended) return Promise.resolve({ value: undefined, done: true })
          return new Promise<IteratorResult<T>>((resolve) => waiters.push(resolve))
        }
      }
    }
  }
  return {
    end,
    push(item: T) {
      const waiter = waiters.shift()
      if (waiter) waiter({ value: item, done: false })
      else items.push(item)
    },
    iterable,
    events: iterable,
    close: vi.fn(async () => {
      await beforeClose?.()
      end()
    })
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('AgentSessionForkOperations recovery', () => {
  const journals = new Map<string, AgentSessionForkResources>()
  let temporaryDirectory: string | undefined
  let forkRoot: string
  let workspaceRoot: string
  let registeredPaths: string[]
  let workspaceList: MockInstance<typeof agentWorkspaceService.list> | undefined

  function resetRecoveryMocks(): void {
    forkRecoveryMocks.getPath.mockReset()
    forkRecoveryMocks.journals.mockReset().mockReturnValue([])
    forkRecoveryMocks.hasPublishedSession.mockReset().mockReturnValue(false)
    forkRecoveryMocks.writeJournal.mockReset()
    forkRecoveryMocks.removeJournal.mockReset()
    forkRecoveryMocks.read.mockReset()
    vi.mocked(rm).mockReset().mockImplementation(realFs.rm)
  }

  beforeEach(async () => {
    resetRecoveryMocks()
    journals.clear()
    registeredPaths = []
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'agent-session-fork-recover-'))
    forkRoot = path.join(temporaryDirectory, 'forks')
    workspaceRoot = path.join(temporaryDirectory, 'system')
    forkRecoveryMocks.getPath.mockImplementation((key) => {
      if (key === 'feature.agents.forks') return forkRoot
      if (key === 'feature.agents.system_workspaces') return workspaceRoot
      throw new Error(`Unexpected recovery path: ${key}`)
    })
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    forkRecoveryMocks.journals.mockImplementation(() => [...journals.values()].map((value) => structuredClone(value)))
    forkRecoveryMocks.writeJournal.mockImplementation((journal) => {
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      journals.set(journal.operationId, structuredClone(journal))
    })
    forkRecoveryMocks.removeJournal.mockImplementation((operationId) => {
      journals.delete(operationId)
    })
    workspaceList = vi.spyOn(agentWorkspaceService, 'list').mockImplementation(() =>
      registeredPaths.map((workspace) => ({
        id: workspace,
        name: 'Registered workspace',
        path: workspace,
        type: 'user' as const,
        orderKey: 'a0',
        createdAt: '2026-09-15T00:00:00.000Z',
        updatedAt: '2026-09-15T00:00:00.000Z'
      }))
    )
  })

  afterEach(async () => {
    workspaceList?.mockRestore()
    workspaceList = undefined
    resetRecoveryMocks()
    journals.clear()
    const ownedDirectory = temporaryDirectory
    temporaryDirectory = undefined
    if (ownedDirectory) await realFs.rm(ownedDirectory, { recursive: true, force: true })
  })

  async function createOwnedFork() {
    const operationId = randomUUID()
    const targetSessionId = randomUUID()
    const createdAt = Date.UTC(2026, 8, 15)
    const artifactDirectory = path.join(forkRoot, operationId)
    const workspace = agentWorkspaceService.buildSystemWorkspacePath(workspaceRoot, targetSessionId, createdAt)
    await mkdir(artifactDirectory, { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(path.join(artifactDirectory, 'native.jsonl'), 'native fork artifact')
    await writeFile(path.join(workspace, 'owned.txt'), 'copied workspace content')
    const artifactInfo = await lstat(artifactDirectory, { bigint: true })
    const workspaceInfo = await lstat(workspace, { bigint: true })
    const journal: AgentSessionForkResources = {
      version: 1,
      operationId,
      targetSessionId,
      createdAt,
      artifactDirectory,
      artifactIdentity: `${artifactInfo.dev}:${artifactInfo.ino}`,
      workspace,
      workspaceIdentity: `${workspaceInfo.dev}:${workspaceInfo.ino}`,
      published: []
    }
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    journals.set(operationId, structuredClone(journal))
    return { journal, workspace, artifactDirectory }
  }

  async function detachedContent(artifactDirectory: string): Promise<string> {
    const files = await readdir(artifactDirectory, { recursive: true })
    const copiedFile = files.find((file) => path.basename(file) === 'owned.txt')
    if (!copiedFile) throw new Error('Copied workspace was not detached into its owned artifact directory')
    return readFile(path.join(artifactDirectory, copiedFile), 'utf8')
  }

  it('permanently retains an overlapping registered child even after it is unregistered', async () => {
    const { journal, workspace, artifactDirectory } = await createOwnedFork()
    const child = path.join(workspace, 'registered-child')
    await mkdir(child)
    await writeFile(path.join(child, 'user.txt'), 'adopted workspace content')
    registeredPaths = [child]
    vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error('cleanup interrupted'), { code: 'EBUSY' }))

    await new AgentSessionForkOperations().recover()
    expect(journals.get(journal.operationId)).toMatchObject({ workspaceDisposition: 'retained' })
    expect(await readFile(path.join(child, 'user.txt'), 'utf8')).toBe('adopted workspace content')

    registeredPaths = []
    await new AgentSessionForkOperations().recover()
    await new AgentSessionForkOperations().recover()

    expect(journals.has(journal.operationId)).toBe(false)
    await expect(lstat(artifactDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(path.join(child, 'user.txt'), 'utf8')).toBe('adopted workspace content')
    expect(await readFile(path.join(workspace, 'owned.txt'), 'utf8')).toBe('copied workspace content')
  })

  it('preserves a recreated and registered original path while detached files are being deleted', async () => {
    const { journal, workspace, artifactDirectory } = await createOwnedFork()
    const deleting = createDeferred<void>()
    const releaseDeletion = createDeferred<void>()
    vi.mocked(rm).mockImplementation(async (target, options) => {
      if (target === artifactDirectory) {
        deleting.resolve()
        await releaseDeletion.promise
      }
      return realFs.rm(target, options)
    })

    const recovery = new AgentSessionForkOperations().recover()
    try {
      await Promise.race([
        deleting.promise,
        recovery.then(() => {
          throw new Error('Recovery finished before deleting the detached workspace')
        })
      ])
      await expect(lstat(workspace)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await detachedContent(artifactDirectory)).toBe('copied workspace content')
      await mkdir(workspace)
      await writeFile(path.join(workspace, 'new.txt'), 'new owner content')
      registeredPaths = [workspace]
    } finally {
      releaseDeletion.resolve()
      await recovery
    }

    expect(await readFile(path.join(workspace, 'new.txt'), 'utf8')).toBe('new owner content')
    await expect(lstat(artifactDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(journals.has(journal.operationId)).toBe(false)
  })

  it('recovers an interrupted deletion using only the journal-owned disposal directory', async () => {
    const { journal, workspace, artifactDirectory } = await createOwnedFork()
    const unrelatedDirectory = path.join(forkRoot, randomUUID())
    await mkdir(unrelatedDirectory)
    await writeFile(path.join(unrelatedDirectory, 'keep.txt'), 'another operation owns this')
    vi.mocked(rm).mockImplementationOnce(async (target, options) => {
      if (target !== artifactDirectory) return realFs.rm(target, options)
      await realFs.rm(path.join(artifactDirectory, 'native.jsonl'))
      throw Object.assign(new Error('recursive deletion interrupted'), { code: 'EBUSY' })
    })

    await new AgentSessionForkOperations().recover()
    expect(journals.has(journal.operationId)).toBe(true)
    await expect(lstat(workspace)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await detachedContent(artifactDirectory)).toBe('copied workspace content')

    await new AgentSessionForkOperations().recover()
    await new AgentSessionForkOperations().recover()

    await expect(lstat(artifactDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(workspace)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(path.join(unrelatedDirectory, 'keep.txt'), 'utf8')).toBe('another operation owns this')
    expect(journals.has(journal.operationId)).toBe(false)
  })

  it('rejects a pending assistant message before creating fork artifacts', async () => {
    const messageId = randomUUID()
    mocks.getAgent.mockReturnValueOnce({ id: 'fork-agent', type: 'pi-durable' })
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      validateSession() {},
      isForkCheckpoint: (value) => DurableForkCheckpointSchema.safeParse(value).success,
      async connect() {
        throw new Error('History validation must not connect')
      },
      async fork() {
        throw new Error('Pending messages must not reach native preparation')
      }
    })
    forkRecoveryMocks.read.mockReturnValue({
      agent: { id: 'fork-agent' },
      messages: [{ id: messageId, role: 'assistant', status: 'pending', data: {} }]
    })

    await expect(new AgentSessionForkOperations().fork(randomUUID(), messageId)).rejects.toMatchObject({
      name: 'AgentSessionForkError',
      reason: 'not_turn_boundary'
    })
    await expect(lstat(forkRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(workspaceRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(journals.size).toBe(0)
  })
})

vi.mock('@data/services/ModelService', () => ({
  modelService: { getNamesByUniqueIdsTx: (_tx, ids) => new Map(ids.map((id) => [id, 'Override model'])) }
}))

describe('AgentSessionRuntimeService', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    toolApprovalRegistry.clear('test-reset')
    vi.clearAllMocks()
    mocks.cachePersist.clear()
    mocks.captureHead.mockReset().mockReturnValue('branch-head')
    mocks.hasSessionMessage.mockReset().mockReturnValue(true)
    mocks.startRuntimeTurn.mockReset()
    mocks.sharesBranch.mockReturnValue(true)
    mocks.saveMessage.mockImplementation(({ message }) => ({
      ...message,
      id: message.id ?? 'generated-message-id',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }))
    mocks.getSessionById.mockReturnValue({ updatedAt: '2026-01-01T00:00:01.000Z' })
    mocks.getSessionMessage.mockReturnValue({
      id: 'assistant-1',
      role: 'assistant',
      data: {
        parts: [
          {
            type: 'tool-Agent',
            toolCallId: 'task-root',
            state: 'input-available',
            input: { prompt: 'Audit the codebase' }
          }
        ]
      }
    })
    mocks.applyToolApprovalDecision.mockReturnValue(true)
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)
    mocks.relocateSystemWorkspaces.mockReset().mockResolvedValue(new Set())
    mocks.findCrashOrphanedAssistantMessages.mockReturnValue([])
    mocks.resolveCrashOrphanedMessages.mockReturnValue(undefined)
    mocks.ensureTraceId.mockReturnValue('b'.repeat(32))
    mocks.recordUsage.mockReturnValue(undefined)
    mocks.closeWarmQueries.mockResolvedValue(undefined)
    // A live agent with a model — the drain re-reads this to bail on a deleted model. Tests exercising
    // the deleted-model path override it with `{ model: null }`.
    mocks.getAgent.mockReturnValue({ id: 'agent-1', type: 'test-runtime', model: baseTurnInput.modelId })
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'AgentWorkspaceStorageService')
        return {
          acquireUsage: async () => crypto.randomUUID(),
          releaseUsage: async () => {},
          markUsageUnconfirmed() {}
        }
      if (name === 'AiStreamManager') {
        return {
          startRuntimeTurn: mocks.startRuntimeTurn,
          getInteractionWindow: mocks.getInteractionWindow,
          abort: mocks.abortStream,
          drainRuntimeReply: async () => {},
          suspendUnadmittedRuntimeTurn: mocks.suspendUnadmittedRuntimeTurn,
          pauseRuntimeTurn: mocks.pauseRuntimeTurn,
          broadcastTopicError: mocks.broadcastTopicError,
          resolveToolApproval: mocks.resolveToolApproval,
          retireToolApproval: mocks.retireToolApproval,
          terminateHeldTopicStream: mocks.terminateHeldTopicStream
        }
      }
      if (name === 'PreferenceService') return defaultServiceInstances.PreferenceService
      if (name === 'CacheService')
        return {
          setShared: mocks.cacheSetShared,
          getShared: mocks.cacheGetShared,
          deleteShared: mocks.cacheDeleteShared,
          subscribeSharedChange: vi.fn(() => () => {}),
          getPersist: vi.fn((key: string) => mocks.cachePersist.get(key) ?? {}),
          setPersist: vi.fn((key: string, value: unknown) => {
            mocks.cachePersist.set(key, value)
          })
        }
      if (name === 'ClaudeCodeBinaryService') return { getStatus: () => ({ phase: 'ready' }) }
      if (name === 'ClaudeCodeWarmQueryManager')
        return {
          closeAll: mocks.closeWarmQueries,

          close: mocks.closeWarmSession
        }
      if (name === 'AnalyticsService') return { trackTokenUsage: mocks.trackTokenUsage }
      if (name === 'AgentTaskNotificationService') return defaultServiceInstances.AgentTaskNotificationService
      if (name === 'PluginRegistryService') return defaultServiceInstances.PluginRegistryService
      if (name === 'WindowManager') return { ...defaultServiceInstances.WindowManager, getWindow: mocks.getWindow }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast, send: vi.fn(), broadcastToType: vi.fn() }
      if (name === 'ComposerFollowupQueueService') return defaultServiceInstances.ComposerFollowupQueueService
      if (name === 'JobManager') return { registerHandler: vi.fn(), enqueue: vi.fn() }
      throw new Error(`Unexpected application.get(${name})`)
    })
  })

  it.each(['run tests', '', 'first\nsecond', 'x'.repeat(121)])(
    'only publishes a valid prediction: %s',
    async (text) => {
      await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', true)
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, agentType: 'pi-durable' })
      getEntry(service).connection = { close: vi.fn(), send: vi.fn(), events: [], predictPrompt: async () => text }
      service.markTurnTerminal('session-1', 'success')
      expect(
        await service.predictPrompt({
          sessionId: 'session-1',
          replyId: 'assistant-1',
          modelId: baseTurnInput.modelId,
          requestId: crypto.randomUUID()
        })
      ).toEqual({ supported: true, text: text === 'run tests' ? text : '' })
      await service.closeSession('session-1')
    }
  )

  it.each(['disabled', 'headless', 'failure', 'plan', 'live-plan', 'unfocused'] as const)(
    'does not generate a prediction for %s turns',
    async (reason) => {
      await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', reason !== 'disabled')
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, agentType: 'pi-durable', headless: reason === 'headless' })
      const predictPrompt = vi.fn(async () => 'run tests')
      getEntry(service).connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        predictPrompt,
        ...(reason === 'live-plan' && { effectivePermissionMode: 'plan' as const })
      }
      if (reason === 'plan')
        mocks.getAgent.mockReturnValue({ id: 'agent-1', configuration: { permission_mode: 'plan' } })
      if (reason === 'unfocused') {
        getEntry(service).interactionWindowId = 1
        mocks.getWindow.mockReturnValue({ isFocused: () => false })
      }
      service.markTurnTerminal('session-1', reason === 'failure' ? 'error' : 'success')
      expect(
        await service.predictPrompt({
          sessionId: 'session-1',
          replyId: 'assistant-1',
          modelId: baseTurnInput.modelId,
          requestId: crypto.randomUUID()
        })
      ).toEqual({ supported: true, text: '' })
      expect(predictPrompt).not.toHaveBeenCalled()
      await service.closeSession('session-1')
    }
  )

  it.each(['claude-code', 'pi-durable'] as const)(
    'retains an in-flight %s prediction when the window loses focus',
    async (agentType) => {
      await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', true)
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, agentType })
      const entry = getEntry(service)
      let focused = true
      entry.interactionWindowId = 1
      mocks.getWindow.mockReturnValue({ isFocused: () => focused })
      let finish!: (text: string) => void
      entry.connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        predictPrompt: () => new Promise<string>((resolve) => (finish = resolve))
      }
      service.markTurnTerminal('session-1', 'success')
      const input = {
        sessionId: 'session-1',
        replyId: 'assistant-1',
        modelId: baseTurnInput.modelId,
        requestId: crypto.randomUUID()
      }
      const pending = service.predictPrompt(input)
      await Promise.resolve()
      focused = false
      finish('run tests')
      expect(await pending).toEqual({ supported: true, text: 'run tests' })
      focused = true
      expect(await service.predictPrompt(input)).toEqual({ supported: true, text: 'run tests' })
      await service.closeSession('session-1')
    }
  )

  it('rejects a pending local suggestion after the native session switches models', async () => {
    await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', true)
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, agentType: 'local', modelId: 'runtime:agent-1' })
    const entry = getEntry(service)
    const info = { activeModel: { id: 'native-a' }, models: [], images: false, resume: true }
    let finish!: (text: string) => void
    entry.connection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      localRuntime: { presetId: 'grok-build', enabled: true, args: [], env: {}, providerId: 'provider-1' },
      localSessionInfo: info,
      predictPrompt: () => new Promise<string>((resolve) => (finish = resolve))
    }
    service.markTurnTerminal('session-1', 'success')
    const input = {
      sessionId: 'session-1',
      replyId: 'assistant-1',
      localModelId: 'native-a',
      requestId: crypto.randomUUID()
    }
    const pending = service.predictPrompt(input)
    await Promise.resolve()
    info.activeModel = { id: 'native-b' }
    await service['handleRuntimeEvent'](entry, { type: 'local-session-info', info })
    info.activeModel = { id: 'native-a' }
    await service['handleRuntimeEvent'](entry, { type: 'local-session-info', info })
    finish('stale suggestion')
    expect(await pending).toEqual({ supported: true, text: '' })
    expect(await service.predictPrompt({ ...input, localModelId: 'native-b' })).toEqual({ supported: true, text: '' })
    await service.closeSession('session-1')
  })

  it.each(['claude', 'grok-build'] as const)(
    'runs prompt prediction for supported local preset %s',
    async (presetId) => {
      await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', true)
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, agentType: 'local', modelId: 'runtime:agent-1' })
      const predictPrompt = vi.fn(async () => 'run the tests')
      getEntry(service).connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        localRuntime: { presetId, enabled: true, args: [], env: {}, providerId: 'provider-1' },
        localSessionInfo: { activeModel: { id: 'native-a' }, models: [], images: false, resume: true },
        predictPrompt
      }
      service.markTurnTerminal('session-1', 'success')
      expect(
        await service.predictPrompt({
          sessionId: 'session-1',
          replyId: 'assistant-1',
          localModelId: 'native-a',
          requestId: crypto.randomUUID()
        })
      ).toEqual({ supported: true, text: 'run the tests' })
      expect(predictPrompt).toHaveBeenCalledTimes(1)
      await service.closeSession('session-1')
    }
  )

  it.each(['codex', undefined] as const)(
    'gates out prompt prediction for unsupported local preset %s',
    async (presetId) => {
      await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', true)
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, agentType: 'local', modelId: 'runtime:agent-1' })
      const predictPrompt = vi.fn(async () => 'should not run')
      getEntry(service).connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        localRuntime: { presetId, enabled: true, args: [], env: {}, providerId: 'provider-1' },
        localSessionInfo: { activeModel: { id: 'native-a' }, models: [], images: false, resume: true },
        predictPrompt
      }
      service.markTurnTerminal('session-1', 'success')
      expect(
        await service.predictPrompt({
          sessionId: 'session-1',
          replyId: 'assistant-1',
          localModelId: 'native-a',
          requestId: crypto.randomUUID()
        })
      ).toEqual({ supported: false, text: '' })
      expect(predictPrompt).not.toHaveBeenCalled()
      await service.closeSession('session-1')
    }
  )

  it('downgrades runtime controls and predictPrompt when a declared preset connection omits predictPrompt', async () => {
    await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', true)
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, agentType: 'local', modelId: 'runtime:agent-1' })
    const entry = getEntry(service)
    const connection: AgentRuntimeConnection = {
      close: vi.fn(),
      send: vi.fn(),
      reconcile: vi.fn(async () => 'current' as const),
      events: (async function* () {})(),
      localRuntime: { presetId: 'grok-build', enabled: true, args: [], env: {}, providerId: 'provider-1' },
      localSessionInfo: { activeModel: { id: 'native-a' }, models: [], images: false, resume: true }
    }
    entry.connection = connection
    entry.connectionGeneration = 'gen-1'
    service['publishRuntimeControls'](entry, connection)
    expect(mocks.cacheSetShared).toHaveBeenCalledWith(
      AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY('session-1'),
      expect.objectContaining({
        promptSuggestion: {
          source: 'unavailable',
          reason: 'Active session connection does not expose native prompt suggestions'
        }
      })
    )
    service.markTurnTerminal('session-1', 'success')
    expect(
      await service.predictPrompt({
        sessionId: 'session-1',
        replyId: 'assistant-1',
        localModelId: 'native-a',
        requestId: crypto.randomUUID()
      })
    ).toEqual({ supported: false, text: '' })
    await service.closeSession('session-1')
  })

  it('binds predictions to the completed reply and cancels them when a new turn starts', async () => {
    await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', true)
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, agentType: 'pi-durable' })
    const entry = getEntry(service)
    let finish!: (text: string) => void
    let signal!: AbortSignal
    const predictPrompt = vi.fn((value: AbortSignal) => {
      signal = value
      return new Promise<string>((resolve) => {
        finish = resolve
      })
    })
    entry.connection = { close: vi.fn(), send: vi.fn(), events: [], predictPrompt }
    service.markTurnTerminal('session-1', 'success')
    const input = {
      sessionId: 'session-1',
      replyId: 'assistant-1',
      modelId: baseTurnInput.modelId,
      requestId: crypto.randomUUID()
    }
    expect(await service.predictPrompt({ ...input, replyId: 'older-reply' })).toEqual({ supported: true, text: '' })
    expect(predictPrompt).toHaveBeenCalledTimes(1)
    const pending = service.predictPrompt(input)
    const secondReader = service.predictPrompt({ ...input, requestId: crypto.randomUUID() })
    expect(predictPrompt).toHaveBeenCalledTimes(1)
    service.beginTurn({ ...baseTurnInput, agentType: 'pi-durable', assistantMessageId: 'assistant-2' })
    expect(signal.aborted).toBe(true)
    finish('stale prediction')
    expect(await pending).toEqual({ supported: true, text: '' })
    expect(await secondReader).toEqual({ supported: true, text: '' })
    await service.closeSession('session-1')
  })

  describe('session busy state', () => {
    afterEach(() => followupQueue.mockReturnValue(false))

    it('reads cold and connected idle sessions without opening a connection or changing state or timers', async () => {
      vi.useFakeTimers()
      const service = new AgentSessionRuntimeService()
      const connect = vi.fn()
      runtimeDriverRegistry.register({ type: 'test-runtime', validateSession() {}, connect })
      try {
        for (const scope of busyScopes) {
          expect(service.getSessionBusyState('session-1', { scope })).toEqual({ busy: false })
        }
        expect(getEntry(service)).toBeUndefined()
        expect(vi.getTimerCount()).toBe(0)
        service.beginTurn(baseTurnInput)
        const entry = getEntry(service)
        const connection = { close: vi.fn(), events: [] }
        entry.connection = connection
        service.markTurnTerminal('session-1', 'success')
        const { idleTimer, runtimeState } = entry
        const timerCount = vi.getTimerCount()
        const cacheWrites = mocks.cacheSetShared.mock.calls.length
        expect(idleTimer).toBeDefined()
        for (const scope of busyScopes) {
          expect(service.getSessionBusyState('session-1', { scope })).toEqual({ busy: false })
        }
        expect(entry.runtimeState).toBe(runtimeState)
        expect(entry.connection).toBe(connection)
        expect(entry.idleTimer).toBe(idleTimer)
        expect(vi.getTimerCount()).toBe(timerCount)
        expect(mocks.cacheSetShared).toHaveBeenCalledTimes(cacheWrites)
        expect(connect).not.toHaveBeenCalled()
        expect(connection.close).not.toHaveBeenCalled()
      } finally {
        await service.closeSession('session-1')
        vi.useRealTimers()
      }
    })

    it.each(['turn', 'scheduled', 'running', 'queue', 'compaction', 'stopping'] as const)(
      'reports foreground occupancy from %s in every scope',
      async (activity) => {
        const service = new AgentSessionRuntimeService()
        service.beginTurn(baseTurnInput)
        const entry = getEntry(service)
        entry.connection = { close: vi.fn(), events: [] }
        if (activity !== 'turn') service.markTurnTerminal('session-1', 'success')
        if (activity === 'scheduled' || activity === 'running') {
          entry.runtimeState.launch = { kind: activity, target: { kind: 'queued-turn' } }
        } else if (activity === 'queue') {
          service.enqueueUserMessage('session-1', userMessage('user-2'))
        } else if (activity === 'compaction' || activity === 'stopping') {
          entry.runtimeState.connection.occupancy[activity] = true
        }
        try {
          followupQueue.mockClear()
          for (const scope of busyScopes) {
            expect(service.getSessionBusyState('session-1', { scope })).toEqual({
              busy: true,
              reason: 'foreground_busy'
            })
          }
          expect(followupQueue).not.toHaveBeenCalled()
        } finally {
          await service.closeSession('session-1')
        }
      }
    )

    it('keeps detached primary work out of the foreground scope', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.connection = { close: vi.fn(), events: [] }
      service.markTurnTerminal('session-1', 'success')
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
      try {
        expect(service.getSessionBusyState('session-1', { scope: 'foreground' })).toEqual({ busy: false })
        for (const scope of ['runtime', 'archive', 'idle'] as const) {
          expect(service.getSessionBusyState('session-1', { scope })).toEqual({ busy: true, reason: 'background_work' })
        }
        expect(service.isSessionBusy('session-1')).toBe(false)
        expect(service.isSessionBusyForArchive('session-1')).toBe(true)
        await expect(service.closeIdleSessions(['session-1'])).resolves.toBe(false)
        expect(entry.connection.close).not.toHaveBeenCalled()
      } finally {
        await service.closeSession('session-1')
      }
    })

    it('reports stopping and workspaceChanges in idle readiness without disturbing non-idle callers', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.connection = { close: vi.fn(), events: [] }
      service.markTurnTerminal('session-1', 'success')
      try {
        entry.stopping = { connection: entry.connection }
        expect(service.getSessionBusyState('session-1', { scope: 'foreground' })).toEqual({ busy: false })
        expect(service.getSessionBusyState('session-1', { scope: 'idle' })).toEqual({ busy: true, reason: 'stopping' })
        delete entry.stopping

        ;(service as any).workspaceChanges.add('session-1')
        expect(service.isSessionBusy('session-1')).toBe(true)
        expect(service.getSessionBusyState('session-1', { scope: 'idle' })).toEqual({
          busy: true,
          reason: 'workspace_change'
        })
      } finally {
        ;(service as any).workspaceChanges.delete('session-1')
        delete entry.stopping
        await service.closeSession('session-1')
      }
    })

    it('enforces the exhaustive reason x scope busy contract matrix', async () => {
      const matrix: Record<AgentSessionBusyReason, Record<AgentSessionBusyScope, boolean>> = {
        close_failed: { foreground: false, runtime: false, archive: false, idle: true, teardown: true },
        edit_in_progress: { foreground: true, runtime: true, archive: true, idle: true, teardown: true },
        workspace_change: { foreground: true, runtime: true, archive: false, idle: true, teardown: true },
        shutting_down: { foreground: false, runtime: false, archive: false, idle: true, teardown: true },
        write_quiesced: { foreground: false, runtime: false, archive: false, idle: true, teardown: true },
        closing: { foreground: true, runtime: true, archive: true, idle: true, teardown: true },
        stopping: { foreground: false, runtime: false, archive: false, idle: true, teardown: true },
        connecting: { foreground: false, runtime: false, archive: false, idle: true, teardown: true },
        fork_pending: { foreground: false, runtime: false, archive: false, idle: true, teardown: true },
        pending_approval: { foreground: false, runtime: false, archive: false, idle: true, teardown: true },
        slash_command_pending: { foreground: true, runtime: true, archive: true, idle: true, teardown: true },
        foreground_busy: { foreground: true, runtime: true, archive: true, idle: true, teardown: true },
        queued_followups: { foreground: false, runtime: false, archive: true, idle: true, teardown: true },
        background_work: { foreground: false, runtime: true, archive: true, idle: true, teardown: true }
      }

      const setupReason: Record<
        AgentSessionBusyReason,
        (service: InstanceType<typeof AgentSessionRuntimeService>) => () => void
      > = {
        close_failed: (service) => {
          ;(service as any).failedClosures.set('session-1', new Set([{}]))
          return () => (service as any).failedClosures.clear()
        },
        edit_in_progress: (service) => {
          ;(service as any).forks.edits.set('session-1', { operationId: 'op-1' })
          return () => (service as any).forks.edits.delete('session-1')
        },
        workspace_change: (service) => {
          ;(service as any).workspaceChanges.add('session-1')
          return () => (service as any).workspaceChanges.delete('session-1')
        },
        shutting_down: (service) => {
          ;(service as any).isShuttingDown = true
          return () => {
            ;(service as any).isShuttingDown = false
          }
        },
        write_quiesced: (service) => {
          const hold = service.pause('matrix')
          return () => hold.dispose()
        },
        closing: (service) => {
          const entry = getEntry(service)
          entry.closing = true
          return () => {
            delete entry.closing
          }
        },
        stopping: (service) => {
          const entry = getEntry(service)
          entry.stopping = { connection: entry.connection }
          return () => {
            delete entry.stopping
          }
        },
        connecting: (service) => {
          const entry = getEntry(service)
          ;(service as any).connectionAttempts.set(entry, { id: 'attempt-1', promise: Promise.resolve(true) })
          return () => (service as any).connectionAttempts.delete(entry)
        },
        fork_pending: (service) => {
          ;(service as any).forks.pending.set('fork-1', { sourceSessionId: 'session-1' })
          return () => (service as any).forks.pending.delete('fork-1')
        },
        pending_approval: () => {
          registerPendingApproval()
          return () => toolApprovalRegistry.clear('matrix')
        },
        slash_command_pending: (service) => {
          const entry = getEntry(service)
          entry.slashCommandRequestId = 'cmd-1'
          return () => {
            delete entry.slashCommandRequestId
          }
        },
        foreground_busy: (service) => {
          service.beginTurn(baseTurnInput)
          return () => service.markTurnTerminal('session-1', 'success')
        },
        queued_followups: () => {
          followupQueue.mockReturnValue(true)
          return () => followupQueue.mockReturnValue(false)
        },
        background_work: (service) => {
          const entry = getEntry(service)
          ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
          return () => (service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: false })
        }
      }

      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      getEntry(service).connection = { close: vi.fn(), events: [] }
      service.markTurnTerminal('session-1', 'success')
      try {
        for (const reason of AGENT_SESSION_BUSY_REASONS) {
          const teardown = setupReason[reason](service)
          try {
            for (const scope of AGENT_SESSION_BUSY_SCOPES) {
              const expected = matrix[reason][scope]
              const actual = service.getSessionBusyState('session-1', { scope })
              expect(actual, `${reason} x ${scope}`).toEqual(expected ? { busy: true, reason } : { busy: false })
            }
          } finally {
            teardown()
          }
        }
      } finally {
        await service.closeSession('session-1')
      }
    })

    it('broadcasts readiness snapshots for fresh turns, background work, workspace change, approvals, and queued follow-ups', async () => {
      const queueService = new ComposerFollowupQueueService()
      const previousGet = mocks.applicationGet.getMockImplementation()
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'ComposerFollowupQueueService' ? queueService : previousGet?.(name)
      )
      const service = new AgentSessionRuntimeService()
      await (service as any).onInit()
      const readinessKey = AGENT_SESSION_READINESS_CACHE_KEY('session-1')
      try {
        mocks.cacheSetShared.mockClear()
        mocks.cacheDeleteShared.mockClear()
        service.beginTurn(baseTurnInput)
        expect(mocks.cacheSetShared).toHaveBeenCalledWith(readinessKey, { busy: true, reason: 'foreground_busy' })

        const entry = getEntry(service)
        entry.connection = { close: vi.fn(), events: [] }
        service.markTurnTerminal('session-1', 'success')
        expect(mocks.cacheDeleteShared).toHaveBeenCalledWith(readinessKey)

        mocks.cacheSetShared.mockClear()
        mocks.cacheDeleteShared.mockClear()
        ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
        expect(mocks.cacheSetShared).toHaveBeenLastCalledWith(readinessKey, { busy: true, reason: 'background_work' })
        ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: false })
        expect(mocks.cacheDeleteShared).toHaveBeenLastCalledWith(readinessKey)

        mocks.cacheSetShared.mockClear()
        mocks.cacheDeleteShared.mockClear()
        registerPendingApproval()
        expect(mocks.cacheSetShared).toHaveBeenLastCalledWith(readinessKey, { busy: true, reason: 'pending_approval' })
        toolApprovalRegistry.clear('readiness-test')
        expect(mocks.cacheDeleteShared).toHaveBeenLastCalledWith(readinessKey)

        mocks.cacheSetShared.mockClear()
        mocks.cacheDeleteShared.mockClear()
        await service.changeWorkspace('session-1', async () => {
          expect(mocks.cacheSetShared).toHaveBeenLastCalledWith(readinessKey, {
            busy: true,
            reason: 'workspace_change'
          })
        })
        expect(mocks.cacheDeleteShared).toHaveBeenLastCalledWith(readinessKey)

        mocks.cacheSetShared.mockClear()
        mocks.cacheDeleteShared.mockClear()
        const topicId = buildAgentSessionTopicId('session-1')
        const queued = queueService.enqueue({
          topicId,
          draft: { text: 'follow up', tokens: [] },
          payload: { text: 'follow up', userMessageParts: [{ type: 'text', text: 'follow up' }] }
        })
        expect(mocks.cacheSetShared).toHaveBeenLastCalledWith(readinessKey, { busy: true, reason: 'queued_followups' })
        expect(queueService.remove(topicId, queued.id)).toBe(true)
        expect(mocks.cacheDeleteShared).toHaveBeenLastCalledWith(readinessKey)
      } finally {
        await service.closeSession('session-1')
        mocks.applicationGet.mockImplementation(previousGet!)
      }
    })

    it('does not re-broadcast readiness for retired sessions on pause and resume', async () => {
      const service = new AgentSessionRuntimeService()
      const readinessKey = AGENT_SESSION_READINESS_CACHE_KEY('session-1')
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.connection = { close: vi.fn(), events: [] }
      service.markTurnTerminal('session-1', 'success')
      await service.closeSession('session-1')

      mocks.cacheSetShared.mockClear()
      mocks.cacheDeleteShared.mockClear()
      const hold = service.pause('test-quiesce')
      hold.dispose()

      expect(mocks.cacheSetShared).not.toHaveBeenCalledWith(readinessKey, expect.anything())
      expect(mocks.cacheDeleteShared).not.toHaveBeenCalledWith(readinessKey)
    })

    it('closes idle primary and secondary entries only after checking archive busy state', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const secondary = getEntry(service)
      secondary.secondaryContextId = 'secondary-context'
      const secondaryClose = vi.fn()
      secondary.connection = { close: secondaryClose, events: [] }
      service['entries'].delete('session-1')
      service.beginTurn(baseTurnInput)
      const primary = getEntry(service)
      const primaryClose = vi.fn()
      primary.connection = { close: primaryClose, events: [] }
      service.markTurnTerminal('session-1', 'success')
      service['secondaryRoots'].set(secondary.secondaryContextId, secondary)
      try {
        for (const scope of ['foreground', 'runtime', 'idle'] as const) {
          expect(service.getSessionBusyState('session-1', { scope })).toEqual({ busy: false })
        }
        expect(service.getSessionBusyState('session-1', { scope: 'archive' })).toEqual({
          busy: true,
          reason: 'foreground_busy'
        })
        expect(service.getSessionBusyState('session-1', { scope: 'teardown' })).toEqual({
          busy: true,
          reason: 'foreground_busy'
        })
        await expect(service.closeIdleSessions(['session-1', 'unowned-session'])).resolves.toBe(false)
        expect(primaryClose).not.toHaveBeenCalled()
        expect(secondaryClose).not.toHaveBeenCalled()

        const secondaryTurn = getAgentSessionRuntimeTurns(secondary.runtimeState)[0] as { turnId: string }
        service.markTurnTerminal('session-1', 'success', secondaryTurn.turnId)
        await expect(service.closeIdleSessions(['session-1'])).resolves.toBe(true)
        expect(primaryClose).toHaveBeenCalledTimes(1)
        expect(secondaryClose).toHaveBeenCalledTimes(1)
        expect(service['secondaryRoots'].size).toBe(0)
        expect(service['entries'].has('session-1')).toBe(false)
      } finally {
        await service.closeSession('session-1')
      }
    })

    it('reports a standalone tool approval only for idle readiness', () => {
      const service = new AgentSessionRuntimeService()
      registerPendingApproval()
      expect(service.getSessionBusyState('session-1', { scope: 'foreground' })).toEqual({ busy: false })
      expect(service.getSessionBusyState('session-1', { scope: 'archive' })).toEqual({ busy: false })
      expect(service.getSessionBusyState('session-1')).toEqual({ busy: true, reason: 'pending_approval' })
    })

    it('gives a tool approval priority over an active turn for idle readiness', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      registerPendingApproval()
      try {
        for (const scope of ['foreground', 'archive'] as const) {
          expect(service.getSessionBusyState('session-1', { scope })).toEqual({ busy: true, reason: 'foreground_busy' })
        }
        expect(service.getSessionBusyState('session-1')).toEqual({ busy: true, reason: 'pending_approval' })
      } finally {
        await service.closeSession('session-1')
      }
    })

    it('checks composer follow-ups after foreground work for idle and archive readiness', async () => {
      const service = new AgentSessionRuntimeService()
      followupQueue.mockReturnValue(true)
      expect(service.getSessionBusyState('session-1')).toEqual({ busy: true, reason: 'queued_followups' })
      expect(service.getSessionBusyState('session-1', { scope: 'foreground' })).toEqual({ busy: false })
      expect(service.getSessionBusyState('session-1', { scope: 'archive' })).toEqual({
        busy: true,
        reason: 'queued_followups'
      })
      service.beginTurn(baseTurnInput)
      try {
        expect(service.getSessionBusyState('session-1')).toEqual({ busy: true, reason: 'foreground_busy' })
        expect(service.getSessionBusyState('session-1', { scope: 'archive' })).toEqual({
          busy: true,
          reason: 'foreground_busy'
        })
      } finally {
        await service.closeSession('session-1')
      }
    })

    it('emits onFollowupsChanged and atomically edits followups with cancel-edit cleanup', async () => {
      const service = new AgentSessionRuntimeService()
      const changed: string[] = []
      const sub = service.onFollowupsChanged((id) => changed.push(id))
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const calls: Array<{ type: string; token?: string; ownerLive?: boolean }> = []
      let failEdit = false
      let rejectBegin = false
      const changeFollowups = vi.fn(async (change: any, _activeRun?: any, editor?: any) => {
        calls.push({ type: change.type, token: change.token, ownerLive: editor?.isLive('desktop-window') })
        if (change.type === 'begin-edit') return !rejectBegin
        if (change.type === 'edit') {
          if (failEdit) throw new Error('edit failed')
          return true
        }
        return true
      })
      entry.connection = { close: vi.fn(), changeFollowups, events: [] }
      try {
        expect(service.getFollowupQueueRevision('session-1')).toBe(0)
        // Fire followup-queue update -> bumps revision and emits onFollowupsChanged.
        ;(service as any).handleRuntimeEvent(
          entry,
          {
            type: 'followup-queue',
            queue: [{ id: 'f1', revision: 0, parts: [{ type: 'text', text: 'initial' }] }],
            paused: false
          },
          entry.connection
        )
        expect(service.getFollowupQueueRevision('session-1')).toBe(1)
        expect(changed).toEqual(['session-1'])

        // Atomic headless edit succeeds via begin-edit -> edit without stealing desktop edit locks.
        await expect(
          service.editFollowupAtomic('session-1', 'f1', 0, [{ type: 'text', text: 'updated' }])
        ).resolves.toEqual({ ok: true })
        expect(calls.map((c) => c.type)).toEqual(['begin-edit', 'edit'])
        expect(calls[0].ownerLive).toBe(true)

        // Conflict when Desktop holds lock or revision drifted.
        calls.length = 0
        rejectBegin = true
        await expect(
          service.editFollowupAtomic('session-1', 'f1', 0, [{ type: 'text', text: 'conflict' }])
        ).resolves.toEqual({ ok: false, reason: 'conflict' })
        expect(calls.map((c) => c.type)).toEqual(['begin-edit'])

        // Failure during edit always invokes cancel-edit cleanup.
        calls.length = 0
        rejectBegin = false
        failEdit = true
        await expect(
          service.editFollowupAtomic('session-1', 'f1', 0, [{ type: 'text', text: 'boom' }])
        ).rejects.toThrow('edit failed')
        expect(calls.map((c) => c.type)).toEqual(['begin-edit', 'edit', 'cancel-edit'])
        expect(calls[0].token).toBe(calls[2].token)

        // Connection reset clears followups cache and emits onFollowupsChanged.
        ;(service as any).resetConnectionRuntimeState(entry, entry.connection)
        expect(service.getFollowupQueueRevision('session-1')).toBe(2)
        expect(changed).toEqual(['session-1', 'session-1'])
      } finally {
        sub.dispose()
        await service.closeSession('session-1')
      }
    })

    it('reports canSteerFollowups and getActiveSteerableTurnId only when the live connection exposes native steer', async () => {
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const turn = entry.currentTurn
      ;(service as any).applyRuntimeStateEvent(entry, { type: 'turn-stream-opened', turn })
      try {
        // Active turn without a steerable connection (e.g. Copilot ACP) reports false.
        entry.connection = { close: vi.fn(), contextId: 'ctx-1', events: [] }
        entry.connectionGeneration = 'gen-1'
        expect(service.canSteerFollowups('session-1')).toBe(false)
        expect(service.getActiveSteerableTurnId('session-1')).toBeUndefined()

        // Active turn with native threadInput.steer.submit reports true and returns turnId.
        entry.connection = {
          close: vi.fn(),
          contextId: 'ctx-1',
          events: [],
          threadInput: {
            steer: { whenIdle: 'reject', submit: vi.fn() }
          }
        }
        expect(service.canSteerFollowups('session-1')).toBe(true)
        expect(service.getActiveSteerableTurnId('session-1')).toBe(handle.turnId)

        // Once the turn ends, steering is no longer available.
        service.markTurnTerminal('session-1', 'success')
        expect(service.canSteerFollowups('session-1')).toBe(false)
        expect(service.getActiveSteerableTurnId('session-1')).toBeUndefined()
      } finally {
        await service.closeSession('session-1')
      }
    })

    it('blocks archive readiness when cold durable staged follow-ups exist without a live cache entry', () => {
      const service = new AgentSessionRuntimeService()
      mocks.stagedFollowups.mockReturnValueOnce([{ messageId: 'staged-1', contextId: 'ctx-1' }])
      expect(service.getSessionBusyState('session-1', { scope: 'archive' })).toEqual({
        busy: true,
        reason: 'queued_followups'
      })
      // An explicit empty live cache snapshot overrides cold fallback without querying SQLite.
      mocks.stagedFollowups.mockClear()
      mocks.cacheGetShared.mockReturnValueOnce({ items: [], paused: false })
      expect(service.getSessionBusyState('session-1', { scope: 'archive' })).toEqual({ busy: false })
      expect(mocks.stagedFollowups).not.toHaveBeenCalled()
    })

    it('validates steer config compatibility, mid-turn model drift, and durable steer execution fencing', async () => {
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({
        ...baseTurnInput,
        reasoningEffort: 'high',
        serviceTier: 'flex',
        fastMode: true,
        userMessage: userMessage('user-1')
      })
      const entry = getEntry(service)
      const turn = entry.currentTurn
      ;(service as any).applyRuntimeStateEvent(entry, { type: 'turn-stream-opened', turn })
      const changeFollowups = vi.fn(async () => true)
      entry.connection = {
        close: vi.fn(),
        contextId: 'ctx-1',
        events: [],
        changeFollowups,
        threadInput: { steer: { whenIdle: 'reject', submit: vi.fn() } }
      }
      entry.connectionGeneration = 'gen-1'
      try {
        expect(service.getActiveSteerableTurnConfig('session-1')).toEqual({
          turnId: handle.turnId,
          reasoningEffort: 'high',
          serviceTier: 'flex',
          fastMode: true
        })
        expect(
          service.canAcceptNativeSteer('session-1', {
            reasoningEffort: 'high',
            serviceTier: 'flex',
            fastMode: true
          })
        ).toBe(true)
        expect(
          service.canAcceptNativeSteer('session-1', {
            reasoningEffort: 'default',
            serviceTier: 'flex',
            fastMode: true
          })
        ).toBe(false)
        expect(
          service.canAcceptNativeSteer('session-1', {
            reasoningEffort: 'high',
            serviceTier: 'flex',
            fastMode: false
          })
        ).toBe(false)
        expect(
          service.canAcceptNativeSteer('session-1', {
            reasoningEffort: 'high',
            serviceTier: 'flex',
            fastMode: true,
            knowledgeBaseIds: ['kb-extra']
          })
        ).toBe(false)
        expect(
          service.canAcceptNativeSteer('session-1', {
            reasoningEffort: 'high',
            serviceTier: 'flex',
            fastMode: true,
            headless: true
          })
        ).toBe(false)

        // Durable steer respects expectedTurnId and verifyExecution fences inside changeFollowups.
        await expect(
          service.changeFollowups('agent-session:session-1', { type: 'steer', inputId: 'f1' }, undefined, {
            expectedTurnId: 'wrong-turn',
            verifyExecution: () => true
          })
        ).resolves.toBe(false)
        await expect(
          service.changeFollowups('agent-session:session-1', { type: 'steer', inputId: 'f1' }, undefined, {
            expectedTurnId: handle.turnId,
            verifyExecution: () => false
          })
        ).resolves.toBe(false)
        expect(changeFollowups).not.toHaveBeenCalled()

        await expect(
          service.changeFollowups('agent-session:session-1', { type: 'steer', inputId: 'f1' }, undefined, {
            expectedTurnId: handle.turnId,
            verifyExecution: () => true
          })
        ).resolves.toBe(true)
        expect(changeFollowups).toHaveBeenCalledTimes(1)

        // Mid-turn model override change invalidates native steer eligibility.
        mocks.getSessionById.mockReturnValueOnce({ id: 'session-1', model: 'openai:gpt-5' })
        mocks.getAgent.mockReturnValueOnce({ id: 'agent-1', type: 'pi-durable', model: 'openai:gpt-4o' })
        expect(service.canSteerFollowups('session-1')).toBe(false)
        mocks.getSessionById.mockReturnValueOnce({ id: 'session-1', model: 'openai:gpt-5' })
        mocks.getAgent.mockReturnValueOnce({ id: 'agent-1', type: 'pi-durable', model: 'openai:gpt-4o' })
        expect(service.getActiveSteerableTurnId('session-1')).toBeUndefined()
      } finally {
        await service.closeSession('session-1')
      }
    })

    it('excludes only the matching slash request and still checks other blockers', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      service.markTurnTerminal('session-1', 'success')
      const entry = getEntry(service)
      entry.slashCommandRequestId = 'req-a'
      try {
        const excluded = { scope: 'idle', excludeSlashCommandRequestId: 'req-a' } as const
        expect(service.getSessionBusyState('session-1')).toEqual({ busy: true, reason: 'slash_command_pending' })
        expect(service.getSessionBusyState('session-1', excluded)).toEqual({ busy: false })
        expect(
          service.getSessionBusyState('session-1', { ...excluded, excludeSlashCommandRequestId: 'req-b' })
        ).toEqual({
          busy: true,
          reason: 'slash_command_pending'
        })
        registerPendingApproval()
        expect(service.getSessionBusyState('session-1', excluded)).toEqual({ busy: true, reason: 'pending_approval' })
      } finally {
        await service.closeSession('session-1')
      }
    })

    it('preserves edit ownership and gives a failed close priority over the edit lock', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      service.markTurnTerminal('session-1', 'success')
      const entry = getEntry(service)
      entry.closing = true
      const edits = service['forks'].edits
      edits.set('session-1', { operationId: 'edit-1', controller: new AbortController(), promise: Promise.resolve() })
      try {
        expect(() => service.assertSessionEditable('session-1')).toThrow('busy')
        expect(() => service.assertSessionEditable('session-1', true)).not.toThrow()
        service['failedClosures'].set('session-1', new Set())
        expect(() => service.assertSessionEditable('session-1')).toThrow('close_failed')
        expect(() => service.assertSessionEditable('session-1', true)).toThrow('close_failed')
      } finally {
        service['failedClosures'].clear()
        edits.clear()
        delete entry.closing
        await service.closeSession('session-1')
      }
    })

    it('rejects standalone compaction while inputs from its connection generation remain pending', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const compact = vi.fn()
      entry.connection = { close: vi.fn(), compact, events: [] }
      entry.connectionGeneration = 'test-generation'
      service.markTurnTerminal('session-1', 'success')
      entry.pendingInputs = new Map([
        ['user-2', { input: { message: userMessage('user-2') }, generation: 'test-generation' }]
      ])
      try {
        expect(service.getSessionBusyState('session-1')).toEqual({ busy: false })
        await expect(service.compactSession('session-1', 'test-generation')).resolves.toBe(false)
        expect(compact).not.toHaveBeenCalled()
      } finally {
        await service.closeSession('session-1')
      }
    })
  })

  it('blocks edits only on the source session until its fork settles', async () => {
    const service = new AgentSessionRuntimeService()
    const gate = Promise.withResolvers<string>()
    const run = vi.spyOn(service['forks'] as any, 'run').mockReturnValue(gate.promise)
    try {
      const fork = service.forkSession('session-1', 'assistant-1')
      expect(service.getSessionBusyState('session-1')).toEqual({ busy: true, reason: 'fork_pending' })
      expect(service.getSessionBusyState('session-2')).toEqual({ busy: false })
      expect(service.getSessionBusyState('session-1', { scope: 'foreground' })).toEqual({ busy: false })
      expect(service.getSessionBusyState('session-1', { scope: 'archive' })).toEqual({ busy: false })
      expect(() => service.assertSessionEditable('session-1')).toThrow('busy')
      expect(() => service.assertSessionEditable('session-2')).not.toThrow()
      gate.resolve('forked-session')
      await fork
      expect(() => service.assertSessionEditable('session-1')).not.toThrow()
    } finally {
      run.mockRestore()
    }
  })

  describe('idle-required slash commands', () => {
    const clear = {
      name: 'clear',
      description: 'Clear context',
      argumentHint: '',
      builtin: true,
      requiresIdle: true
    } as const
    const goal = { name: 'goal', description: 'Set a goal', argumentHint: '<goal>', builtin: true }
    let service: InstanceType<typeof AgentSessionRuntimeService>
    let entry: ReturnType<typeof getEntry>
    let connection: {
      close: ReturnType<typeof vi.fn>
      executeCommand: ReturnType<typeof vi.fn<NonNullable<AgentRuntimeConnection['executeCommand']>>>
      getSupportedCommands: ReturnType<typeof vi.fn<() => Promise<RuntimeCatalogCommand[]>>>
    }

    beforeEach(() => {
      mocks.getSessionById.mockReturnValue({ agentId: 'agent-1', updatedAt: '2026-01-01T00:00:01.000Z' })
      mocks.getAgent.mockReturnValue({ id: 'agent-1', type: 'claude-code', model: baseTurnInput.modelId })
      service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, agentType: 'claude-code' })
      entry = getEntry(service)
      const runtimeConnection = {
        close: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current'),
        executeCommand: vi.fn<NonNullable<AgentRuntimeConnection['executeCommand']>>().mockResolvedValue(undefined),
        getSupportedCommands: vi.fn<() => Promise<RuntimeCatalogCommand[]>>().mockResolvedValue([clear, goal])
      }
      entry.connection = connection = runtimeConnection
      entry.connectionGeneration = 'test-generation'
      service.markTurnTerminal('session-1', 'success')
    })

    afterEach(async () => {
      followupQueue.mockReturnValue(false)
      toolApprovalRegistry.clear('test-cleanup')
      await service.closeSession('session-1')
    })

    function useLiveCatalog() {
      runtimeDriverRegistry.register({
        type: 'claude-code',
        validateSession() {},
        connect: vi.fn(),
        commands: () => ({ liveCatalog: 'query' })
      })
    }

    it('delegates /context to Claude before the model capacity is known', async () => {
      useLiveCatalog()
      connection.getSupportedCommands.mockResolvedValue([{ ...goal, name: 'context' }])
      Object.assign(connection, {
        getContextUsage: vi.fn().mockResolvedValue({
          status: 'confirmed',
          value: {
            model: 'model',
            revision: 'r',
            basis: 'current-context',
            used: { tokens: 123, precision: 'estimated' }
          }
        })
      })
      const notice = { severity: 'info', title: 'Native context' } as const
      connection.executeCommand.mockResolvedValue(notice)
      expect(await service.runSlashCommand('session-1', '/context')).toMatchObject({ accepted: true, notice })
      expect(connection.executeCommand).toHaveBeenCalledOnce()
    })

    it('serializes /context with a hover and publishes only the current reading', async () => {
      useLiveCatalog()
      connection.getSupportedCommands.mockResolvedValue([{ ...goal, name: 'context' }])
      const gate = Promise.withResolvers<void>()
      const result = {
        status: 'confirmed',
        value: {
          model: 'model',
          revision: 'new',
          basis: 'current-context',
          contextWindow: 262144,
          used: { tokens: 96000, precision: 'estimated' }
        }
      }
      let reads = 0
      const getContextUsage = vi.fn(async () => {
        const read = ++reads
        await gate.promise
        return reads === read ? result : { status: 'unknown', error: { code: 'context-changed' } }
      })
      Object.assign(connection, { getContextUsage })
      const command = service.runSlashCommand('session-1', '/context')
      await vi.waitFor(() => expect(getContextUsage).toHaveBeenCalledOnce())
      service.refreshContextUsageOnDemand('session-1')
      expect.soft(reads).toBe(1)
      gate.resolve()
      expect((await command).notice?.description).toMatch(/96000.*262144.*37%/)
      expect(mocks.cacheSetShared).toHaveBeenCalledWith(
        'agent.session.context_usage.session-1',
        expect.objectContaining({ result })
      )
      expect(mocks.cacheSetShared).not.toHaveBeenCalledWith(
        'agent.session.context_usage.session-1',
        expect.objectContaining({ result: expect.objectContaining({ status: 'unknown' }) })
      )
    })

    it('answers Claude /context from the same full-window reading it publishes', async () => {
      useLiveCatalog()
      connection.getSupportedCommands.mockResolvedValue([{ ...goal, name: 'context' }])
      const result = {
        status: 'confirmed',
        value: {
          model: 'model',
          revision: 'r',
          basis: 'current-context',
          contextWindow: 262144,
          used: { tokens: 96000, precision: 'estimated' },
          outputReservation: { tokens: 32000, precision: 'reported' },
          reserved: { tokens: 33000, precision: 'estimated' },
          free: { tokens: 101144, precision: 'estimated' }
        }
      }
      Object.assign(connection, { getContextUsage: vi.fn().mockResolvedValue(result) })
      const response = await service.runSlashCommand('session-1', '/context')
      expect(connection.executeCommand).not.toHaveBeenCalled()
      expect(response.accepted).toBe(true)
      expect(response.notice?.description).toMatch(/96000.*262144.*37%.*32000.*33000.*101144/s)
      expect(mocks.cacheSetShared).toHaveBeenCalledWith(
        'agent.session.context_usage.session-1',
        expect.objectContaining({ result })
      )
    })

    function startTurn() {
      service.beginTurn({ ...baseTurnInput, agentType: 'claude-code', assistantMessageId: 'assistant-2' })
    }

    it.each(['builtin', 'live catalog'])(
      'runs idle /clear from the %s and excludes its own request in the callback',
      async (catalog) => {
        if (catalog === 'live catalog') useLiveCatalog()
        connection.executeCommand.mockImplementation(async ({ requestId }) => {
          expect(service.getSessionBusyState('session-1')).toEqual({ busy: true, reason: 'slash_command_pending' })
          expect(
            service.getSessionBusyState('session-1', { scope: 'idle', excludeSlashCommandRequestId: requestId })
          ).toEqual({
            busy: false
          })
        })
        await expect(service.runSlashCommand('session-1', '/clear')).resolves.toMatchObject({ accepted: true })
        expect(connection.executeCommand).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            command: expect.objectContaining({ name: 'clear', requiresIdle: true })
          })
        )
        expect(connection.getSupportedCommands).toHaveBeenCalledTimes(catalog === 'live catalog' ? 1 : 0)
        expect(entry.slashCommandRequestId).toBeUndefined()
      }
    )

    it('accepts idle /clear after a failed delivery terminalizes instead of rejecting busy (#28140)', async () => {
      startTurn()
      const turn = entry.currentTurn
      const apply = (
        service as unknown as { applyRuntimeStateEvent(entry: unknown, event: unknown): void }
      ).applyRuntimeStateEvent.bind(service)
      apply(entry, { type: 'turn-admitted', turn })
      apply(entry, {
        type: 'reply-delivery-failed',
        turn,
        error: { name: 'Error', message: 'terminal write rejected', stack: null }
      })
      expect(service.isSessionBusy('session-1')).toBe(true)

      service.markTurnTerminal('session-1', 'error', turn.turnId)

      expect(service.isSessionBusy('session-1')).toBe(false)
      await expect(service.runSlashCommand('session-1', '/clear')).resolves.toMatchObject({ accepted: true })
      expect(connection.executeCommand).toHaveBeenCalledWith(
        expect.objectContaining({ command: expect.objectContaining({ name: 'clear' }) })
      )
    })

    it.each([
      ['foreground', 'common.agent_command_busy_foreground'],
      ['background', 'common.agent_command_busy_background'],
      ['approval', 'common.agent_command_busy_approval'],
      ['fork', 'common.agent_command_busy_fork'],
      ['followups', 'common.agent_command_busy_followups'],
      ['command', 'common.agent_command_busy_command']
    ] as const)('refuses /clear while blocked by %s', async (blocker, key) => {
      const gate = createDeferred<string>()
      let fork: Promise<string> | undefined
      let run: MockInstance | undefined
      switch (blocker) {
        case 'foreground':
          startTurn()
          break
        case 'background':
          ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
          break
        case 'approval':
          registerPendingApproval()
          break
        case 'fork':
          run = vi.spyOn(service['forks'] as any, 'run').mockReturnValue(gate.promise)
          fork = service.forkSession('session-1', 'assistant-1')
          break
        case 'followups':
          followupQueue.mockReturnValue(true)
          break
        case 'command':
          entry.slashCommandRequestId = 'another-command'
          break
      }
      const priorRequest = entry.slashCommandRequestId
      try {
        await expect(
          service.runSlashCommand('session-1', '/clear', undefined, 'request-window')
        ).resolves.toMatchObject({
          accepted: false,
          commandName: 'clear',
          generation: 'test-generation',
          notice: { severity: 'error', title: t(key) }
        })
        expect(connection.executeCommand).not.toHaveBeenCalled()
        expect(entry.slashCommandRequestId).toBe(priorRequest)
        expect(entry.interactionWindowId).toBeUndefined()
      } finally {
        gate.resolve('forked-session')
        await fork
        run?.mockRestore()
      }
    })

    it('reports the pending approval when a branch change blocks /clear and preserves the /usage error', async () => {
      entry.branchHead = 'msg-a'
      registerPendingApproval()
      mocks.sharesBranch.mockReturnValueOnce(false)
      await expect(service.runSlashCommand('session-1', '/clear')).resolves.toEqual({
        accepted: false,
        notice: { severity: 'error', title: t('common.agent_command_busy_approval') }
      })
      mocks.sharesBranch.mockReturnValueOnce(false)
      await expect(service.runSlashCommand('session-1', '/usage')).rejects.toMatchObject({ reason: 'busy' })
      mocks.sharesBranch.mockReturnValueOnce(false)
      await expect(service.runSlashCommand('session-1', '/clear', 'old-generation')).rejects.toMatchObject({
        reason: 'busy'
      })
      expect(connection.close).not.toHaveBeenCalled()
      expect(connection.executeCommand).not.toHaveBeenCalled()
    })

    it.each(['claude-code', 'local'] as const)(
      'keeps /clear idle gating across a busy branch mismatch after %s pushes a refreshed catalog',
      async (agentType) => {
        const cache = new Map<string, unknown>()
        mocks.cacheSetShared.mockImplementation((key: string, value: unknown) => cache.set(key, value))
        mocks.cacheGetShared.mockImplementation((key: string) => cache.get(key))
        try {
          mocks.getAgent.mockReturnValue({ id: 'agent-1', type: agentType, model: baseTurnInput.modelId })
          entry.agentType = agentType
          runtimeDriverRegistry.register({
            type: agentType,
            validateSession() {},
            connect: vi.fn(),
            commands: () => ({ liveCatalog: 'query' })
          })
          ;(service as any).handleRuntimeEvent(entry, { type: 'supported-commands', commands: [clear, goal] })

          entry.branchHead = 'msg-a'
          registerPendingApproval()
          mocks.sharesBranch.mockReturnValueOnce(false)
          await expect(service.runSlashCommand('session-1', '/clear')).resolves.toEqual({
            accepted: false,
            notice: { severity: 'error', title: t('common.agent_command_busy_approval') }
          })

          // Same-name non-builtin skill replaces builtin /clear and must not inherit requiresIdle.
          ;(service as any).handleRuntimeEvent(entry, {
            type: 'supported-commands',
            commands: [{ name: 'clear', description: 'Project skill', argumentHint: '', builtin: false, skill: true }]
          })
          mocks.sharesBranch.mockReturnValueOnce(false)
          await expect(service.runSlashCommand('session-1', '/clear')).rejects.toMatchObject({ reason: 'busy' })

          expect(connection.close).not.toHaveBeenCalled()
          expect(connection.executeCommand).not.toHaveBeenCalled()
        } finally {
          mocks.cacheSetShared.mockReset()
          mocks.cacheGetShared.mockReset()
        }
      }
    )

    it.each(['approval', 'closing', 'stopping', 'stale generation'] as const)(
      'rechecks /clear after waiting on the live catalog when %s changes',
      async (change) => {
        useLiveCatalog()
        const lookupStarted = createDeferred<void>()
        const catalog = createDeferred<RuntimeCatalogCommand[]>()
        connection.getSupportedCommands.mockImplementationOnce(() => {
          lookupStarted.resolve()
          return catalog.promise
        })
        const command = service.runSlashCommand('session-1', '/clear')
        await Promise.race([lookupStarted.promise, command])
        if (change === 'approval' || change === 'stale generation') registerPendingApproval()
        if (change === 'stale generation') entry.connectionGeneration = 'replacement'
        if (change === 'closing') entry.closing = true
        if (change === 'stopping') {
          entry.stopping = { connection }
          entry.runtimeState.connection.occupancy.stopping = true
        }
        catalog.resolve([clear])
        try {
          if (change === 'stale generation') {
            await expect(command).resolves.toEqual({ accepted: false })
          } else {
            const key = {
              approval: 'common.agent_command_busy_approval',
              closing: 'agent.session.run_status.busy',
              stopping: 'common.agent_command_busy_foreground'
            }[change]
            await expect(command).resolves.toMatchObject({
              accepted: false,
              commandName: 'clear',
              generation: 'test-generation',
              notice: { severity: 'error', title: t(key) }
            })
          }
          expect(connection.executeCommand).not.toHaveBeenCalled()
          expect(entry.slashCommandRequestId).toBeUndefined()
        } finally {
          delete entry.closing
          delete entry.stopping
        }
      }
    )

    it.each(['/clear', '/goal'] as const)(
      'refuses %s when the session disappears during live catalog lookup',
      async (text) => {
        useLiveCatalog()
        const lookupStarted = createDeferred<void>()
        const catalog = createDeferred<RuntimeCatalogCommand[]>()
        connection.getSupportedCommands.mockImplementationOnce(() => {
          lookupStarted.resolve()
          return catalog.promise
        })
        const command = service.runSlashCommand('session-1', text)
        await lookupStarted.promise
        entry.closing = true
        mocks.captureHead.mockImplementationOnce(() => {
          throw DataApiErrorFactory.notFound('Session', 'session-1')
        })
        catalog.resolve([clear, goal])
        try {
          await expect(command).resolves.toEqual({ accepted: false })
          expect(connection.executeCommand).not.toHaveBeenCalled()
          expect(entry.slashCommandRequestId).toBeUndefined()
          if (text === '/goal') {
            expect(mocks.captureHead).toHaveBeenCalledTimes(2)
          } else {
            expect(mocks.captureHead).toHaveBeenCalledTimes(3)
          }
        } finally {
          delete entry.closing
        }
      }
    )

    it('dispatches /goal during a turn, routes a same-name skill to chat, and ignores a stale selection', async () => {
      useLiveCatalog()
      startTurn()
      await expect(service.runSlashCommand('session-1', '/goal Ship the change')).resolves.toMatchObject({
        accepted: true
      })
      expect(connection.executeCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: goal }))
      connection.getSupportedCommands.mockResolvedValueOnce([{ ...clear, builtin: false, skill: true }])
      await expect(service.runSlashCommand('session-1', '/clear')).resolves.toEqual({
        accepted: false,
        submitAsMessage: true
      })
      await expect(service.runSlashCommand('session-1', '/clear', 'old-generation')).resolves.toEqual({
        accepted: false
      })
      expect(connection.executeCommand).toHaveBeenCalledTimes(1)
    })
  })

  it('publishes null local capabilities when the owning connection is detached', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, agentType: 'local' })
    const entry = getEntry(service)
    entry.connection = { close: vi.fn(), send: vi.fn(), events: [] }
    mocks.broadcast.mockClear()
    await service.closeSession('session-1')
    expect(mocks.broadcast).toHaveBeenCalledWith('ai.local_agents.session_updated', {
      sessionId: 'session-1',
      info: null
    })
  })

  describe('runtime activity for detached work', () => {
    const activities = new Set<symbol>()
    let registration: MockInstance

    beforeEach(() => {
      activities.clear()
      registration = vi.spyOn(defaultServiceInstances.RuntimeActivityService, 'begin').mockImplementation(() => {
        const token = Symbol()
        activities.add(token)
        return {
          dispose: () => {
            activities.delete(token)
          }
        }
      })
    })

    afterEach(() => registration.mockRestore())

    it.each(['success', 'failure', 'cancellation'] as const)(
      'holds activity until an idle-source fork settles with %s',
      async (outcome) => {
        const service = new AgentSessionRuntimeService()
        const gate = createDeferred<string>()
        const run = vi.spyOn(service['forks'] as any, 'run').mockReturnValue(gate.promise)
        try {
          const fork = service.forkSession('session-1', 'assistant-1')
          const settled = fork.catch(() => undefined)
          expect(service.isSessionBusy('session-1')).toBe(false)
          expect(activities.size).toBe(1)
          await Promise.resolve()
          const cancellation = outcome === 'cancellation' ? service.cancelSessionForks('session-1') : undefined
          expect(activities.size).toBe(1)
          if (outcome === 'success') gate.resolve('forked-session')
          else gate.reject(new Error(outcome))
          await settled
          await cancellation
          expect(activities.size).toBe(0)
        } finally {
          run.mockRestore()
        }
      }
    )

    it('keeps the hold until concurrent forks have all settled', async () => {
      const service = new AgentSessionRuntimeService()
      const first = createDeferred<string>()
      const second = createDeferred<string>()
      const run = vi
        .spyOn(service['forks'] as any, 'run')
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
      try {
        const a = service.forkSession('session-1', 'assistant-1')
        const b = service.forkSession('session-2', 'assistant-2')
        expect(activities.size).toBe(1)
        first.resolve('fork-a')
        await a
        expect(activities.size).toBe(1)
        second.resolve('fork-b')
        await b
        expect(activities.size).toBe(0)
      } finally {
        run.mockRestore()
      }
    })

    it('keeps detached background work active without making the session busy, then releases on completion', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.connection = { close: vi.fn(), send: vi.fn(), events: [] }
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
      service.markTurnTerminal('session-1', 'success')
      expect(service.isSessionBusy('session-1')).toBe(false)
      expect(activities.size).toBe(1)
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: false })
      await vi.waitFor(() => expect(activities.size).toBe(0))
      await service.closeSession('session-1')
      expect(activities.size).toBe(0)
    })

    it('retains detached activity through session teardown until the connection closes', async () => {
      const service = new AgentSessionRuntimeService()
      const gate = createDeferred<void>()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.connection = { close: () => gate.promise, send: vi.fn(), events: [] }
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
      service.markTurnTerminal('session-1', 'success')
      expect(activities.size).toBe(1)
      const closing = service.closeSession('session-1')
      expect(activities.size).toBe(1)
      gate.resolve()
      await closing
      expect(activities.size).toBe(0)
    })
  })

  describe('respondToolApproval', () => {
    it.each([
      { local: true, reason: undefined, expected: 'stop' },
      { local: true, reason: '  ', expected: 'stop' },
      { local: true, reason: 'Explain the change without writing.', expected: 'text-only' },
      { local: false, reason: undefined, expected: undefined }
    ])(
      'limits an explicit refusal to the current local reply (local: $local, reason: $reason)',
      async ({ local, reason, expected }) => {
        await defaultServiceInstances.PreferenceService.set('agent.input.suggestions.enabled', true)
        const service = new AgentSessionRuntimeService()
        const input = {
          ...baseTurnInput,
          agentType: 'pi-durable',
          modelId: local ? localLlmUniqueModelId('qwen3.5-9b-q4_0') : baseTurnInput.modelId
        }
        service.beginTurn(input)
        const predictPrompt = vi.fn(async () => 'run tests')
        getEntry(service).connection = { close: vi.fn(), send: vi.fn(), events: [], predictPrompt }
        toolApprovalRegistry.register({
          approvalId: 'decline-write',
          sessionId: input.sessionId,
          toolCallId: 'tool-write',
          toolName: 'write',
          originalInput: { path: 'result.txt', content: '13' },
          resolve: vi.fn()
        })
        expect(service.respondToolApproval('decline-write', { approved: false, reason })).toEqual({ ok: true })
        expect(service.getInteractionState(input.sessionId).localToolRefusal).toBe(expected)
        service.markTurnTerminal(input.sessionId, 'success')
        const prediction = (replyId: string) =>
          service.predictPrompt({
            sessionId: input.sessionId,
            replyId,
            modelId: input.modelId,
            requestId: crypto.randomUUID()
          })
        expect(await prediction(input.assistantMessageId)).toEqual({ supported: true, text: local ? '' : 'run tests' })
        expect(predictPrompt).toHaveBeenCalledTimes(local ? 0 : 1)
        service.beginTurn({ ...input, assistantMessageId: 'next-reply' })
        expect(service.getInteractionState(input.sessionId).localToolRefusal).toBeUndefined()
        service.markTurnTerminal(input.sessionId, 'success')
        expect(await prediction('next-reply')).toEqual({ supported: true, text: 'run tests' })
        await service.closeSession(input.sessionId)
      }
    )

    it('clears the live awaiting-approval anchor as soon as the decision is dispatched', () => {
      const resolve = vi.fn()
      toolApprovalRegistry.register({
        approvalId: 'approval-1',
        sessionId: 'session-1',
        toolCallId: 'tool-call-1',
        toolName: 'Bash',
        originalInput: { command: 'sleep 10' },
        resolve
      })

      const service = new AgentSessionRuntimeService()
      expect(service.respondToolApproval('approval-1', { approved: true })).toEqual({ ok: true })
      expect(resolve).toHaveBeenCalledWith({ approved: true })
      expect(mocks.resolveToolApproval).toHaveBeenCalledWith(
        'agent-session:session-1',
        'tool-call-1',
        'approval-1',
        true
      )
    })

    it('settles a persisted background interaction before resolving the requesting agent', () => {
      const resolve = vi.fn()
      toolApprovalRegistry.register({
        approvalId: 'approval-bg',
        sessionId: 'session-1',
        toolCallId: 'tool-call-bg',
        toolName: 'AskUserQuestion',
        originalInput: { questions: [] },
        presentation: 'message',
        resolve
      })
      const updatedInput = { questions: [], answers: { Choice: 'SQLite' } }

      const service = new AgentSessionRuntimeService()
      expect(
        service.respondToolApproval('approval-bg', { approved: true, updatedInput }, 'approval-message-1')
      ).toEqual({ ok: true })

      expect(mocks.applyToolApprovalDecision).toHaveBeenCalledWith(
        'session-1',
        'approval-message-1',
        {
          approvalId: 'approval-bg',
          approved: true,
          updatedInput
        },
        'live'
      )
      expect(resolve).toHaveBeenCalledWith({ approved: true, updatedInput })
      expect(mocks.resolveToolApproval).not.toHaveBeenCalled()
    })

    it('keeps the background agent waiting when its persisted interaction cannot be settled', () => {
      const resolve = vi.fn()
      mocks.applyToolApprovalDecision.mockReturnValue(false)
      toolApprovalRegistry.register({
        approvalId: 'approval-bg',
        sessionId: 'session-1',
        toolCallId: 'tool-call-bg',
        toolName: 'AskUserQuestion',
        originalInput: { questions: [] },
        presentation: 'message',
        resolve
      })

      const service = new AgentSessionRuntimeService()
      expect(service.respondToolApproval('approval-bg', { approved: true }, 'wrong-message')).toEqual({
        ok: false,
        reason: 'rejected'
      })
      expect(resolve).not.toHaveBeenCalled()
      expect(toolApprovalRegistry.peek('approval-bg')).toBeDefined()
    })

    it('leaves stream status untouched for an unknown approval', () => {
      const service = new AgentSessionRuntimeService()
      expect(service.respondToolApproval('missing', { approved: true })).toEqual({ ok: false, reason: 'rejected' })
      expect(mocks.resolveToolApproval).not.toHaveBeenCalled()
    })

    it('records the user decision on a card the runtime can no longer answer', () => {
      const updatedInput = { questions: [], answers: { Choice: 'SQLite' } }
      const service = new AgentSessionRuntimeService()

      expect(
        service.respondToolApproval(
          'approval-gone',
          { approved: true, updatedInput },
          'approval-message-1',
          'agent-session:session-1'
        )
      ).toEqual({ ok: false, reason: 'undelivered' })

      expect(mocks.applyToolApprovalDecision).toHaveBeenCalledWith(
        'session-1',
        'approval-message-1',
        {
          approvalId: 'approval-gone',
          approved: true,
          updatedInput
        },
        'undelivered'
      )
    })
    it('does not offer a second replay after another window settled the card', () => {
      mocks.applyToolApprovalDecision.mockReturnValueOnce(true).mockReturnValueOnce(false)
      const service = new AgentSessionRuntimeService()
      const respond = () =>
        service.respondToolApproval(
          'approval-gone',
          { approved: true, updatedInput: { answers: { Choice: 'SQLite' } } },
          'approval-message-1',
          'agent-session:session-1'
        )
      expect(respond()).toEqual({ ok: false, reason: 'undelivered' })
      expect(respond()).toEqual({ ok: false, reason: 'rejected' })
    })
  })

  describe('aborted approvals', () => {
    it('retires the persisted card whose live request the runtime aborted', async () => {
      const resolve = vi.fn()
      toolApprovalRegistry.register({
        approvalId: 'approval-bg',
        sessionId: 'session-1',
        toolCallId: 'tool-call-bg',
        toolName: 'AskUserQuestion',
        originalInput: { questions: [] },
        presentation: 'message',
        resolve
      })
      const service = new AgentSessionRuntimeService()
      await (service as any).onInit()

      toolApprovalRegistry.abort('session-1', 'stream-ended')

      expect(resolve).toHaveBeenCalledWith({ approved: false, reason: 'stream-ended' })
      expect(mocks.retireAbandonedApproval).toHaveBeenCalledWith('session-1', 'approval-bg', expect.any(String))
    })

    it('leaves streamed approvals to the turn stream, which owns their card', async () => {
      const resolve = vi.fn()
      toolApprovalRegistry.register({
        approvalId: 'approval-stream',
        sessionId: 'session-1',
        toolCallId: 'tool-call-stream',
        toolName: 'Bash',
        originalInput: { command: 'ls' },
        resolve
      })
      const service = new AgentSessionRuntimeService()
      await (service as any).onInit()

      toolApprovalRegistry.abort('session-1', 'stream-ended')

      expect(resolve).toHaveBeenCalledWith({ approved: false, reason: 'stream-ended' })
      expect(mocks.retireAbandonedApproval).not.toHaveBeenCalled()
    })
  })

  describe('auto-resolved approvals on mode switch', () => {
    it('settles a live stream approval and skips stale presentation if auto-resolved beforehand', async () => {
      const resolveLive = vi.fn()
      const resolveEarly = vi.fn()
      toolApprovalRegistry.register({
        approvalId: 'approval-live-mode',
        sessionId: 'session-1',
        toolCallId: 'tool-call-live',
        toolName: 'write',
        originalInput: { path: 'a.txt', content: 'hi' },
        presentation: 'stream',
        reevaluate: async () => ({ approved: true, reevaluated: true }),
        resolve: resolveLive
      })
      toolApprovalRegistry.register({
        approvalId: 'approval-early-mode',
        sessionId: 'session-1',
        toolCallId: 'tool-call-early',
        toolName: 'write',
        originalInput: { path: 'b.txt', content: 'hi' },
        presentation: 'stream',
        reevaluate: async () => ({ approved: true, reevaluated: true }),
        resolve: resolveEarly
      })
      const events = createAsyncQueue<AgentRuntimeEvent>()
      const connection: AgentRuntimeConnection = {
        events: events.iterable,
        send: vi.fn(),
        close: vi.fn(async () => {
          events.end()
        }),
        reconcile: async () => 'current'
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: vi.fn().mockResolvedValue(connection),
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      await (service as any).onInit()
      try {
        const handle = service.beginTurn(baseTurnInput)
        const reader = openChunkStream(service, {
          sessionId: 'session-1',
          turnId: handle.turnId,
          signal: new AbortController().signal
        }).getReader()
        await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
        await vi.waitFor(() => expect(connection.send).toHaveBeenCalled())

        events.push({
          type: 'tool-approval-request',
          request: {
            approvalId: 'approval-live-mode',
            toolCallId: 'tool-call-live',
            toolName: 'write',
            input: { path: 'a.txt', content: 'hi' },
            presentation: 'stream'
          }
        })
        await expect(reader.read()).resolves.toMatchObject({
          value: { type: 'tool-input-available', toolCallId: 'tool-call-live' }
        })
        await expect(reader.read()).resolves.toMatchObject({
          value: { type: 'tool-approval-request', approvalId: 'approval-live-mode' }
        })

        await expect(toolApprovalRegistry.reevaluate('session-1')).resolves.toBe(2)

        expect(resolveLive).toHaveBeenCalledWith({ approved: true, reevaluated: true })
        expect(resolveEarly).toHaveBeenCalledWith({ approved: true, reevaluated: true })
        expect(mocks.resolveToolApproval).toHaveBeenCalledWith(
          'agent-session:session-1',
          'tool-call-live',
          'approval-live-mode',
          true
        )
        expect(mocks.resolveToolApproval).toHaveBeenCalledWith(
          'agent-session:session-1',
          'tool-call-early',
          'approval-early-mode',
          true
        )
        const callsBeforeLateEvent = mocks.resolveToolApproval.mock.calls.length

        // Late presentation of an already auto-resolved approval must not emit another approval card or replay resolve.
        events.push({
          type: 'tool-approval-request',
          request: {
            approvalId: 'approval-early-mode',
            toolCallId: 'tool-call-early',
            toolName: 'write',
            input: { path: 'b.txt', content: 'hi' },
            presentation: 'stream'
          }
        })
        events.push({ type: 'turn-complete' })
        await vi.waitFor(() => expect(mocks.resolveToolApproval).toHaveBeenCalledTimes(callsBeforeLateEvent))

        const trailingChunks: unknown[] = []
        while (true) {
          const next = await reader.read()
          if (next.done) break
          trailingChunks.push(next.value)
        }
        expect(trailingChunks).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'tool-approval-request', approvalId: 'approval-early-mode' })
          ])
        )
      } finally {
        await (service as any).onDestroy()
      }
    })

    it('settles a parked message-presentation approval card when auto-resolved', async () => {
      const resolve = vi.fn()
      toolApprovalRegistry.register({
        approvalId: 'approval-msg-mode',
        sessionId: 'session-1',
        toolCallId: 'tool-call-msg',
        toolName: 'write',
        originalInput: { path: 'c.txt', content: 'hi' },
        presentation: 'message',
        reevaluate: async () => ({ approved: true, reevaluated: true }),
        resolve
      })
      const service = new AgentSessionRuntimeService()
      await (service as any).onInit()
      try {
        await expect(toolApprovalRegistry.reevaluate('session-1')).resolves.toBe(1)

        expect(resolve).toHaveBeenCalledWith({ approved: true, reevaluated: true })
        expect(mocks.applyPendingToolApprovalDecision).toHaveBeenCalledWith('session-1', {
          approvalId: 'approval-msg-mode',
          approved: true
        })
      } finally {
        await (service as any).onDestroy()
      }
    })
  })

  it('exposes the current output identity without retaining a completed turn identity', () => {
    const service = new AgentSessionRuntimeService()
    expect(service.getLiveAssistantMessageId('session-1')).toBeUndefined()
    service.beginTurn(baseTurnInput)
    expect(service.getLiveAssistantMessageId('session-1')).toBe('assistant-1')
    service.markTurnTerminal('session-1', 'success')
    expect(service.getLiveAssistantMessageId('session-1')).toBeUndefined()
    service.beginTurn({ ...baseTurnInput, assistantMessageId: 'assistant-2' })
    expect(service.getLiveAssistantMessageId('session-1')).toBe('assistant-2')
  })

  it('aborts live streams before shutdown clears their pending approvals', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })

    await (service as unknown as { onStop(): Promise<void> }).onStop()

    expect(mocks.abortStream).toHaveBeenCalledWith('agent-session:session-1', 'agent-session-runtime-stop')
  })

  describe('isSessionBusy — inter-turn drain window (issue ①)', () => {
    it('is false with no entry and true while a turn is live', () => {
      const service = new AgentSessionRuntimeService()
      expect(service.isSessionBusy('session-1')).toBe(false)
      expect(service.hasBusySessions()).toBe(false)
      service.beginTurn(baseTurnInput)
      expect(service.isSessionBusy('session-1')).toBe(true)
      expect(service.hasBusySessions()).toBe(true)
    })

    it('is false once a turn settles with no queued follow-ups', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      service.markTurnTerminal('session-1', 'success')
      expect(service.isSessionBusy('session-1')).toBe(false)
      expect(service.hasBusySessions()).toBe(false)
    })

    it('releases busy when a failed delivery terminalizes so stop and delete are accepted (#28140)', async () => {
      const service = new AgentSessionRuntimeService()
      const listener = vi.fn()
      service.onTurnTerminal(listener)
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const turn = entry.currentTurn
      // Terminal persistence failed after admission (the delivery-failure path
      // behind the reported permanent "busy" wedge).
      const apply = (
        service as unknown as { applyRuntimeStateEvent(entry: unknown, event: unknown): void }
      ).applyRuntimeStateEvent.bind(service)
      apply(entry, { type: 'turn-admitted', turn })
      apply(entry, {
        type: 'reply-delivery-failed',
        turn,
        error: { name: 'Error', message: 'terminal write rejected', stack: null }
      })
      expect(service.isSessionBusy('session-1')).toBe(true)
      expect(service.isSessionBusyForArchive('session-1')).toBe(true)

      service.markTurnTerminal('session-1', 'error', turn.turnId)

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1', assistantMessageId: turn.runId, status: 'error' })
      )
      expect(service.isSessionBusy('session-1')).toBe(false)
      expect(service.isSessionBusyForArchive('session-1')).toBe(false)
      expect(service.getSessionBusyState('session-1')).toEqual({ busy: false })
      expect(() => service.assertSessionWritable('session-1')).not.toThrow()
      // The failed reply is retained so an explicit close can retry its final
      // persistence with the same reply ID instead of dropping it.
      expect(entry.retainedFailedTurns?.has(turn.turnId)).toBe(true)

      await expect(service.stopSession('session-1', 'user-requested')).resolves.toBeUndefined()
      expect(mocks.saveMessage.mock.calls[0]?.[0]).toMatchObject({
        sessionId: 'session-1',
        message: { id: turn.runId, role: 'assistant', status: 'error' }
      })
    })

    it('preserves the terminal-error marker already stored for a retained failed turn on close', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const turn = entry.currentTurn
      const deliveryError = { name: 'Error', message: 'terminal write rejected', stack: null }
      const storedPart = {
        type: 'data-error',
        data: {
          name: 'TurnTerminalError',
          message: 'The response could not be saved.',
          i18nKey: 'turn.persist_failed',
          errorSource: 'local'
        }
      }
      // The turn produced no output, so it never built a projection; the
      // persistence-failure fallback already stored this marker on the reply.
      mocks.getSessionMessage.mockReturnValue({
        id: 'assistant-1',
        role: 'assistant',
        data: { parts: [storedPart] }
      })
      const apply = (
        service as unknown as { applyRuntimeStateEvent(entry: unknown, event: unknown): void }
      ).applyRuntimeStateEvent.bind(service)
      apply(entry, { type: 'turn-admitted', turn })
      apply(entry, { type: 'reply-delivery-failed', turn, error: deliveryError })
      service.markTurnTerminal('session-1', 'error', turn.turnId)

      expect([...entry.retainedFailedTurns.values()]).toEqual([expect.objectContaining({ deliveryError })])

      await expect(service.stopSession('session-1', 'user-requested')).resolves.toBeUndefined()
      const saveCall = mocks.saveMessage.mock.calls.find(
        (call) => (call[0] as { message: { id?: string } }).message.id === turn.runId
      )
      expect(saveCall).toBeDefined()
      expect([...(saveCall![0].partBody as MessagePartBody).parts()]).toEqual([storedPart])
    })

    it('attaches the retained delivery error when a failed turn stored no parts', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const turn = entry.currentTurn
      const deliveryError = { name: 'Error', message: 'terminal write rejected', stack: null }
      mocks.getSessionMessage.mockReturnValue({ id: 'assistant-1', role: 'assistant', data: { parts: [] } })
      const apply = (
        service as unknown as { applyRuntimeStateEvent(entry: unknown, event: unknown): void }
      ).applyRuntimeStateEvent.bind(service)
      apply(entry, { type: 'turn-admitted', turn })
      apply(entry, { type: 'reply-delivery-failed', turn, error: deliveryError })
      service.markTurnTerminal('session-1', 'error', turn.turnId)

      await expect(service.stopSession('session-1', 'user-requested')).resolves.toBeUndefined()
      const saveCall = mocks.saveMessage.mock.calls.find(
        (call) => (call[0] as { message: { id?: string } }).message.id === turn.runId
      )
      expect(saveCall).toBeDefined()
      expect([...(saveCall![0].partBody as MessagePartBody).parts()]).toEqual([
        { type: 'data-error', data: deliveryError }
      ])
    })

    it('reports a retained failed turn to drainInFlight and listActiveWork after settling idle', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const turn = entry.currentTurn
      const apply = (
        service as unknown as { applyRuntimeStateEvent(entry: unknown, event: unknown): void }
      ).applyRuntimeStateEvent.bind(service)
      apply(entry, { type: 'turn-admitted', turn })
      apply(entry, {
        type: 'reply-delivery-failed',
        turn,
        error: { name: 'Error', message: 'terminal write rejected', stack: null }
      })
      service.markTurnTerminal('session-1', 'error', turn.turnId)
      expect(service.isSessionBusy('session-1')).toBe(false)

      // The turn left the runtime state, but its reply is still unpersisted:
      // backup drain verdicts and the restore pre-flight must keep seeing it.
      await expect(service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: ['session-1'] })
      expect(service.listActiveWork()).toContainEqual(
        expect.objectContaining({ id: 'session-1', summary: expect.stringContaining('retainedFailed=true') })
      )
    })

    it('reports a secondary-root retained failed turn to drainInFlight after settling idle', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const turn = entry.currentTurn
      const apply = (
        service as unknown as { applyRuntimeStateEvent(entry: unknown, event: unknown): void }
      ).applyRuntimeStateEvent.bind(service)
      apply(entry, { type: 'turn-admitted', turn })
      apply(entry, {
        type: 'reply-delivery-failed',
        turn,
        error: { name: 'Error', message: 'terminal write rejected', stack: null }
      })
      // A Pi Durable secondary root owns the failed turn; there is no primary
      // entry for the session, so a drain scanning only `entries` would miss it.
      entry.secondaryContextId = 'secondary-context'
      service['entries'].delete('session-1')
      service['secondaryRoots'].set('secondary-context', entry)
      service.markTurnTerminal('session-1', 'error', turn.turnId)
      expect(entry.retainedFailedTurns?.has(turn.turnId)).toBe(true)

      await expect(service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: ['session-1'] })
      expect(service.listActiveWork()).toContainEqual(
        expect.objectContaining({ id: 'session-1', summary: expect.stringContaining('retainedFailed=true') })
      )
    })

    it('retries retained persistence on a user Stop that keeps an idle connection', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const turn = entry.currentTurn
      const apply = (
        service as unknown as { applyRuntimeStateEvent(entry: unknown, event: unknown): void }
      ).applyRuntimeStateEvent.bind(service)
      apply(entry, { type: 'turn-admitted', turn })
      apply(entry, {
        type: 'reply-delivery-failed',
        turn,
        error: { name: 'Error', message: 'terminal write rejected', stack: null }
      })
      service.markTurnTerminal('session-1', 'error', turn.turnId)
      const connection = {
        contextId: 'ctx-1',
        close: vi.fn(async () => {}),
        send: vi.fn(async () => {}),
        events: [],
        retainOnStop: false,
        isIdleForStop: () => true
      }
      entry.runtimeState.connection = { kind: 'connected', connection: connection as never, occupancy: {} }
      mocks.getSessionMessage.mockReturnValue({ id: 'assistant-1', role: 'assistant', data: { parts: [] } })

      await expect(service.stopSession('session-1', 'user-requested')).resolves.toBeUndefined()

      // Stop kept the connection (no close), yet still retried the retained
      // write instead of finishing with the reply unpersisted.
      expect(connection.close).not.toHaveBeenCalled()
      expect(getEntry(service)).toBe(entry)
      expect(
        mocks.saveMessage.mock.calls.some((call) => (call[0] as { message: { id?: string } }).message.id === turn.runId)
      ).toBe(true)
      expect(entry.retainedFailedTurns?.size ?? 0).toBe(0)
    })

    it('drops retained failed replies and finishes close when the session was already deleted', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const turn = entry.currentTurn
      const apply = (
        service as unknown as { applyRuntimeStateEvent(entry: unknown, event: unknown): void }
      ).applyRuntimeStateEvent.bind(service)
      apply(entry, { type: 'turn-admitted', turn })
      apply(entry, {
        type: 'reply-delivery-failed',
        turn,
        error: { name: 'Error', message: 'terminal write rejected', stack: null }
      })
      service.markTurnTerminal('session-1', 'error', turn.turnId)
      expect(entry.retainedFailedTurns?.has(turn.turnId)).toBe(true)

      // Deletion commits before the runtime close runs (AgentLifecycleService),
      // so the retained reply can never persist. The flush must drop it and let
      // teardown finish instead of stranding the runtime entry forever.
      mocks.saveMessage.mockImplementation(() => {
        throw new Error('Session not found')
      })
      mocks.getSessionMessage.mockReturnValue({ id: 'assistant-1', role: 'assistant', data: { parts: [] } })
      mocks.getSessionById.mockImplementation(() => {
        throw DataApiErrorFactory.notFound('Session', 'session-1')
      })

      await expect(service.closeSession('session-1')).resolves.toBeUndefined()

      expect(getEntry(service)).toBeUndefined()
      expect(entry.retainedFailedTurns?.size ?? 0).toBe(0)
      expect(entry.closing).toBeFalsy()
    })

    it('retargets the branch anchor from a deleted busy-rejected reply to its replacement', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const connection = { close: vi.fn(), send: vi.fn(), events: [] }
      entry.connection = connection
      service.markTurnTerminal('session-1', 'success')
      // Real branch semantics: only identical ids (or ancestry) share a branch;
      // the deleted reply id is no longer reachable from the replacement.
      mocks.sharesBranch.mockImplementation((_sessionId: string, left: string, right: string) => left === right)

      service.retargetBranchHead('session-1', 'assistant-1', 'assistant-2')

      expect(entry.branchHead).toBe('assistant-2')
      service.beginTurn({ ...baseTurnInput, assistantMessageId: 'assistant-2' })
      expect(getEntry(service)).toBe(entry)
      expect(entry.connection).toBe(connection)
      expect(connection.close).not.toHaveBeenCalled()
    })

    it('emits a generic terminal event without owning delivery persistence', () => {
      const service = new AgentSessionRuntimeService()
      const listener = vi.fn()
      service.onTurnTerminal(listener)
      service.beginTurn(baseTurnInput)

      service.markTurnTerminal('session-1', 'success')
      expect(listener).toHaveBeenCalledWith({
        sessionId: 'session-1',
        assistantMessageId: 'assistant-1',
        status: 'success',
        boundary: 'turn'
      })
      expect(mocks.finalizeSessionDelivery).not.toHaveBeenCalled()
    })

    it('stays busy throughout the next-turn drain, closing the clobber window', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      service.enqueueUserMessage('session-1', userMessage('user-2'))

      service.markTurnTerminal('session-1', 'success') // current turn → terminal, schedules the drain

      const entry = getEntry(service)
      // The bug window: the current turn is terminal and the follow-up drain is scheduled but has
      // not yet swapped in the fresh turn — pre-fix nothing reported the session busy here.
      expect(entry.pendingTurns.length).toBe(1)
      expect(entry.runtimeState.lastTerminal).toBe('success')
      expect(entry.runtimeState.launch).toEqual({ kind: 'scheduled', target: { kind: 'queued-turn' } })
      expect(service.isSessionBusy('session-1')).toBe(true)

      await new Promise((resolve) => setTimeout(resolve, 0)) // drain completes → fresh live turn
      expect(service.isSessionBusy('session-1')).toBe(true)
      expect(getEntry(service).runtimeState.launch).toEqual({ kind: 'idle' })
    })

    it('waits for stream persistence before scheduling a queued turn after runtime completion', () => {
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const sourceTurn = entry.currentTurn
      sourceTurn.controller = { close: vi.fn() }
      entry.runtimeState.execution = {
        ...entry.runtimeState.execution,
        reply: { ...entry.runtimeState.execution.reply, delivery: { kind: 'open' }, admission: 'admitted' }
      }
      service.enqueueUserMessage('session-1', userMessage('user-2'))

      ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })

      expect(sourceTurn.controller).toBeUndefined()
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'turn',
        reply: { turn: sourceTurn, delivery: { kind: 'awaiting-persistence' } }
      })
      expect(entry.runtimeState.launch).toEqual({ kind: 'idle' })

      void terminalListener(handle).onDone({ status: 'success', isTopicDone: false })

      expect(entry.runtimeState.execution).toMatchObject({ kind: 'idle', lastTurn: sourceTurn })
      expect(entry.runtimeState.launch).toEqual({ kind: 'scheduled', target: { kind: 'queued-turn' } })
    })

    it('keeps a follow-up queued while the completed turn is awaiting persistence', async () => {
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const sourceTurn = entry.currentTurn
      entry.runtimeState.execution = {
        ...entry.runtimeState.execution,
        reply: { ...entry.runtimeState.execution.reply, delivery: { kind: 'open' }, admission: 'admitted' }
      }
      ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'turn',
        reply: { turn: sourceTurn, delivery: { kind: 'awaiting-persistence' } }
      })
      mocks.saveMessage.mockClear()
      mocks.startRuntimeTurn.mockClear()

      service.enqueueUserMessage('session-1', userMessage('user-2'))
      expect(entry.runtimeState.launch).toEqual({ kind: 'idle' })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(entry.runtimeState.queue.map((pendingTurn: any) => pendingTurn.message.id)).toEqual(['user-2'])
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'turn',
        reply: { turn: sourceTurn, delivery: { kind: 'awaiting-persistence' } }
      })
      expect(entry.runtimeState.launch).toEqual({ kind: 'idle' })
      expect(mocks.saveMessage).not.toHaveBeenCalled()
      expect(mocks.startRuntimeTurn).not.toHaveBeenCalled()

      void terminalListener(handle).onDone({ status: 'success', isTopicDone: false })
      await vi.waitFor(() => {
        expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1)
        expect(entry.runtimeState.launch).toEqual({ kind: 'idle' })
      })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(mocks.saveMessage).toHaveBeenCalledTimes(1)
      expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1)
      expect(entry.runtimeState.queue).toEqual([])
      void service.closeSession('session-1')
    })
  })

  it('keeps the active usage source frozen when the agent is edited or deleted mid-turn', () => {
    const messageSnapshot = {
      id: 'agent-1',
      name: 'Original Agent',
      emoji: '🧠',
      model: { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', provider: 'claude-code' }
    }
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, messageSnapshot })

    messageSnapshot.name = 'Renamed Agent'
    messageSnapshot.emoji = '🆕'
    mocks.getAgent.mockReturnValue(undefined)

    expect(service.getActiveUsageContext('session-1')).toMatchObject({
      agentSessionId: 'session-1',
      assistantMessageId: 'assistant-1',
      source: {
        type: 'agent',
        id: 'agent-1',
        name: 'Original Agent',
        icon: '🧠'
      }
    })
  })

  it('records runtime model usage against the exact turn and frozen source', async () => {
    const events = createAsyncQueue<AgentRuntimeEvent>()
    const connection = {
      events: events.iterable,
      usageCapture: {
        owner: 'agent-sdk',
        credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'key-***' },
        providerId: 'claude-code',
        providerName: 'Claude Code',
        source: {
          type: 'agent',
          id: 'agent-1',
          name: 'Connection Agent',
          icon: '🔒'
        },
        frozenModels: [
          {
            modelId: 'configured-sonnet',
            apiModelId: 'claude-sonnet-4-5',
            modelName: 'Claude Sonnet',
            pricingSnapshot: null,
            aliases: ['configured-sonnet', 'claude-sonnet-4-5']
          }
        ]
      },
      send: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      })
    }
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect: vi.fn().mockResolvedValue(connection),
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({
      ...baseTurnInput,
      messageSnapshot: {
        id: 'agent-1',
        name: 'Original Agent',
        emoji: '🧠',
        model: { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', provider: 'claude-code' }
      }
    })
    const reader = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    }).getReader()
    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalled())

    events.push({
      type: 'usage',
      invocation: {
        requestId: 'claude-agent:sdk-request-1',
        responseId: 'sdk-request-1',
        model: 'claude-sonnet-4-5',
        messageAssociation: 'current-turn',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          noCacheTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        },
        metrics: { timeFirstTokenMs: 120, timeCompletionMs: 480, timeThinkingMs: 75 }
      }
    })

    await vi.waitFor(() =>
      expect(mocks.recordUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'claude-agent:sdk-request-1',
          context: {
            providerId: 'claude-code',
            providerName: 'Claude Code',
            modelId: 'configured-sonnet',
            modelName: 'Claude Sonnet',
            pricingSnapshot: null,
            credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'key-***' },
            source: {
              type: 'agent',
              id: 'agent-1',
              name: 'Original Agent',
              icon: '🧠'
            },
            messageRef: null
          },
          modality: 'language',
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            noCacheTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0
          },
          metrics: { timeFirstTokenMs: 120, timeCompletionMs: 480, timeThinkingMs: 75 },
          completedAt: expect.any(Number)
        })
      )
    )
    events.push({ type: 'response-start', responseId: 'sdk-request-1' })
    await vi.waitFor(() =>
      expect(mocks.associateUsage).toHaveBeenCalledWith('claude-agent:sdk-request-1', 'assistant-1')
    )
    expect(mocks.recordUsage).toHaveBeenCalledTimes(1)
    expect(mocks.trackTokenUsage).toHaveBeenCalledWith({
      provider: 'claude-code',
      model: 'claude-sonnet-4-5',
      input_tokens: 10,
      output_tokens: 5,
      source: 'agent'
    })

    events.push({ type: 'turn-complete' })
    await expect(reader.read()).resolves.toMatchObject({ done: true })

    events.push({
      type: 'usage',
      invocation: {
        requestId: 'claude-agent:background-request',
        responseId: 'background-request',
        model: 'claude-sonnet-4-5',
        messageAssociation: 'stateless',
        usage: {
          inputTokens: 4,
          outputTokens: 2,
          totalTokens: 6,
          noCacheTokens: 4,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        }
      }
    })
    await vi.waitFor(() =>
      expect(mocks.recordUsage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          requestId: 'claude-agent:background-request',
          context: expect.objectContaining({
            source: {
              type: 'agent',
              id: 'agent-1',
              name: 'Connection Agent',
              icon: '🔒'
            },
            messageRef: null
          })
        })
      )
    )
    expect(mocks.trackTokenUsage).toHaveBeenLastCalledWith({
      provider: 'claude-code',
      model: 'claude-sonnet-4-5',
      input_tokens: 4,
      output_tokens: 2,
      source: 'agent'
    })
    void service.closeSession('session-1')
  })

  it('ignores SDK usage when provider-call middleware owns the gateway route', () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    entry.usageCapture = { owner: 'provider-calls' }

    ;(service as any).recordRuntimeUsage(entry, {
      requestId: 'gateway-duplicate',
      responseId: 'gateway-response',
      model: 'claude-sonnet-4-5',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
    })

    expect(mocks.recordUsage).not.toHaveBeenCalled()
    expect(mocks.trackTokenUsage).not.toHaveBeenCalled()
  })

  describe('api_retry ephemeral status', () => {
    const RETRY_KEY = AGENT_SESSION_API_RETRY_CACHE_KEY('session-1')
    const retryEvent = {
      type: 'api-retry' as const,
      retry: { attempt: 7, maxRetries: 10, retryDelayMs: 36_000, errorStatus: 500, errorCategory: 'server_error' }
    }

    it('writes retrying status to shared cache on an api-retry event', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)

      ;(service as any).handleRuntimeEvent(entry, retryEvent)

      expect(mocks.cacheSetShared).toHaveBeenCalledWith(RETRY_KEY, {
        status: 'retrying',
        startedAt: expect.any(String),
        attempt: 7,
        maxRetries: 10,
        retryDelayMs: 36_000,
        errorStatus: 500,
        errorCategory: 'server_error'
      })
    })

    it('clears the status when the turn completes', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      ;(service as any).handleRuntimeEvent(entry, retryEvent)
      mocks.cacheGetShared.mockImplementation((key: string) => (key === RETRY_KEY ? { status: 'retrying' } : undefined))
      mocks.cacheSetShared.mockClear()

      ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })

      expect(mocks.cacheSetShared).toHaveBeenCalledWith(RETRY_KEY, { status: 'idle' })
    })
  })

  // Gates the out-of-turn approval denial in `canUseTool`: a detached background agent can call a
  // tool after its turn's result, and the approval chunk would be dropped by the `chunk` event branch.
  describe('interaction state — out-of-turn approval gate', () => {
    it('is false with no entry, true while a turn streams, false once it settles', () => {
      const service = new AgentSessionRuntimeService()
      expect(service.getInteractionState('session-1').userResponse).not.toBe('stream')

      // The controller only exists once the consumer opens the stream — and `openTurnStream` assigns
      // it before `admitTurn` sends the message, so no tool call can fire ahead of it.
      const turn = service.beginTurn(baseTurnInput)
      expect(service.getInteractionState('session-1').userResponse).not.toBe('stream')

      openChunkStream(service, {
        sessionId: 'session-1',
        turnId: turn.turnId,
        signal: new AbortController().signal
      })
      expect(service.getInteractionState('session-1').userResponse).toBe('stream')

      service.markTurnTerminal('session-1', 'success')
      expect(service.getInteractionState('session-1').userResponse).not.toBe('stream')
    })

    it('keeps the approval stream available after steer placement', () => {
      const service = new AgentSessionRuntimeService()
      const turn = service.beginTurn(baseTurnInput)
      openChunkStream(service, {
        sessionId: 'session-1',
        turnId: turn.turnId,
        signal: new AbortController().signal
      })
      const entry = getEntry(service)
      entry.pendingInputs = new Map([
        ['user-2', { input: { message: userMessage('user-2') }, generation: entry.connectionGeneration }]
      ])
      ;(service as any).handleRuntimeEvent(entry, { type: 'steer-boundary', inputIds: ['user-2'] })
      expect(service.getInteractionState('session-1').userResponse).toBe('stream')
      expect(entry.idleTimer).toBeUndefined()
    })
  })

  describe('per-turn headless state', () => {
    it('opens a queued busy follow-up as headless when enqueueUserMessage is marked headless', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)

      service.enqueueUserMessage('session-1', userMessage('user-2'), { headless: true })
      expect(getEntry(service).pendingTurns[0]).toMatchObject({ headless: true })

      service.markTurnTerminal('session-1', 'success')
      await new Promise((resolve) => setTimeout(resolve, 0))

      const entry = getEntry(service)
      expect(entry.currentTurn.userMessage.id).toBe('user-2')
      expect(entry.currentTurn.headless).toBe(true)
      expect(entry.pendingTurns).toHaveLength(0)
      expect(service.getInteractionState('session-1').currentTurn).toBe('headless')
    })

    it('reports current-turn attachment paths for read-only approval roots', () => {
      const service = new AgentSessionRuntimeService()
      const attachment = path.join(tmpdir(), 'photo.jpg')
      const message = userMessage('user-attachment')
      message.data.parts.push({
        type: 'file',
        url: pathToFileURL(attachment).href,
        mediaType: 'image/jpeg',
        filename: 'photo.jpg'
      })

      service.beginTurn({
        ...baseTurnInput,
        headless: true,
        autoApproveHeadlessTools: true,
        userMessage: message
      })

      expect(service.getInteractionState('session-1')).toEqual({
        currentTurn: 'headless',
        userResponse: 'unavailable',
        autoApproveHeadlessTools: true,
        attachmentPaths: [attachment]
      })
      service.markTurnTerminal('session-1', 'success')
      expect(service.getInteractionState('session-1')).not.toHaveProperty('attachmentPaths')
      service.beginTurn(baseTurnInput)
      expect(service.getInteractionState('session-1')).not.toHaveProperty('attachmentPaths')
    })

    it('uses the session override for interactive and headless delivery enqueues', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const override = 'override-provider::override-model' as any
      mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1', model: override })
      try {
        service.enqueueUserMessage('session-1', userMessage('user-headless'), { headless: true })
        // Headless enqueues run on the agent default, so they must not rebind the entry's model to
        // the session override — a mid-turn rebind is observable by the live turn's error reporting.
        expect(entry.modelId).toBe(baseTurnInput.modelId)

        const delivered = userMessage('user-delivery')
        delivered.delivery = { status: 'accepted', senderSessionId: 'sender-session' }
        service.enqueueUserMessage('session-1', delivered, { headless: true })
        expect(entry.modelId).toBe(override)

        service.enqueueUserMessage('session-1', userMessage('user-interactive'))
        expect(entry.modelId).toBe(override)
      } finally {
        // The suite's shared beforeEach clears calls but keeps return values — hand the session
        // back so later tests are not seeded with this one's override.
        mocks.getSessionById.mockReturnValue(undefined)
      }
    })

    it('keeps an omitted recipient set distinct from an explicit empty set', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      expect(service.getTurnTrustedNotifyChannels('session-1')).toBeUndefined()

      service.markTurnTerminal('session-1', 'success')
      await new Promise((resolve) => setTimeout(resolve, 0))
      service.beginTurn({ ...baseTurnInput, trustedNotifyChannels: [] })
      expect(service.getTurnTrustedNotifyChannels('session-1')).toEqual([])
    })

    it('uses queued task recipients only for that task turn', async () => {
      const service = new AgentSessionRuntimeService()
      const recipients = [{ id: 'channel-task', type: 'telegram' as const }]
      service.beginTurn(baseTurnInput)
      service.enqueueUserMessage('session-1', userMessage('user-task'), {
        headless: true,
        autoApproveHeadlessTools: true,
        trustedNotifyChannels: recipients
      })
      service.markTurnTerminal('session-1', 'success')
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(service.getTurnTrustedNotifyChannels('session-1')).toEqual(recipients)
      expect(service.getInteractionState('session-1')).toEqual({
        currentTurn: 'headless',
        userResponse: 'unavailable',
        autoApproveHeadlessTools: true
      })
      expect(service.getInteractionState('session-1', 'stale')).toEqual({
        currentTurn: 'none',
        userResponse: 'unavailable'
      })
      expect((service as any).connectionTarget(getEntry(service))).not.toHaveProperty('autoApproveHeadlessTools')

      service.enqueueUserMessage('session-1', userMessage('user-ordinary'))
      service.markTurnTerminal('session-1', 'success')
      await new Promise((resolve) => setTimeout(resolve, 0))

      const entry = getEntry(service)
      expect(entry.currentTurn.userMessage.id).toBe('user-ordinary')
      expect(service.getInteractionState('session-1').currentTurn).toBe('interactive')
      expect(service.getInteractionState('session-1')).not.toHaveProperty('autoApproveHeadlessTools')
      expect(service.getTurnTrustedNotifyChannels('session-1')).toBeUndefined()
      expect((service as any).connectionTarget(entry).trustedNotifyChannels).toBeUndefined()
    })

    it('stamps a queued follow-up with its enqueue-time snapshot, not the prior turn snapshot', async () => {
      const service = new AgentSessionRuntimeService()
      const priorSnapshot = {
        id: 'agent-1',
        name: 'Old',
        model: { id: 'old', name: 'Old', provider: 'p' }
      } as any
      const followUpSnapshot = {
        id: 'agent-1',
        name: 'New',
        // Model matches the entry's running model — no mid-queue model switch here, so the drain-time
        // reconcile is a no-op and the frozen author (name 'New') is preserved verbatim.
        model: { id: 'claude-sonnet-4-5', name: 'New', provider: 'claude-code' }
      } as any

      // Turn 1 sets the entry snapshot; the follow-up queues with a fresh snapshot (agent renamed/model swapped).
      service.beginTurn({ ...baseTurnInput, messageSnapshot: priorSnapshot })
      service.enqueueUserMessage('session-1', userMessage('user-2'), { messageSnapshot: followUpSnapshot })
      service.markTurnTerminal('session-1', 'success')
      await new Promise((resolve) => setTimeout(resolve, 0))

      // The queued turn's assistant placeholder freezes the enqueue-time author, not the stale entry snapshot.
      const assistantSaves = mocks.saveMessage.mock.calls
        .map((call) => call[0].message)
        .filter((m: any) => m.role === 'assistant')
      expect(assistantSaves.at(-1)?.messageSnapshot).toEqual(followUpSnapshot)
      expect(getEntry(service).pendingTurns).toHaveLength(0)
    })

    it('keeps the run author, identity and trace when a steer carries a newer snapshot', () => {
      const service = new AgentSessionRuntimeService()
      const priorSnapshot = { id: 'agent-1', name: 'Original', model: { id: 'old', name: 'Old', provider: 'p' } }
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1'), messageSnapshot: priorSnapshot })
      const entry = getEntry(service)
      const run = entry.currentTurn
      const steer = userMessage(randomUUID())
      entry.connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        contextId: saveSteerInputs(steer),
        threadInput: steering()
      }
      entry.connectionGeneration = 'test-generation'
      entry.connectionModelId = baseTurnInput.modelId
      entry.runtimeState.execution.reply.delivery = { kind: 'open' }
      entry.runtimeState.execution.reply.admission = 'admitted'
      service.enqueueUserMessage('session-1', steer, {
        messageSnapshot: { ...priorSnapshot, name: 'Edited after execution began' }
      })
      ;(service as any).handleRuntimeEvent(entry, { type: 'steer-boundary', inputIds: [steer.id] })
      expect(entry.currentTurn).toBe(run)
      expect(run.taskIds).toEqual(['user-1', steer.id])
      expect(run.messageSnapshot).toEqual(priorSnapshot)
      expect(service.getActiveUsageContext('session-1')?.assistantMessageId).toBe('assistant-1')
      void service.closeSession('session-1')
    })

    it('requeues a refused steer with its enqueue-time snapshot', async () => {
      const service = new AgentSessionRuntimeService()
      const priorSnapshot = {
        id: 'agent-1',
        name: 'Old',
        model: { id: 'old', name: 'Old', provider: 'p' }
      } as any
      const followUpSnapshot = {
        id: 'agent-1',
        name: 'New',
        // Model matches the entry's running model — no mid-queue model switch here, so the drain-time
        // reconcile is a no-op and the frozen author (name 'New') is preserved verbatim.
        model: { id: 'claude-sonnet-4-5', name: 'New', provider: 'claude-code' }
      } as any

      service.beginTurn({ ...baseTurnInput, messageSnapshot: priorSnapshot })
      const entry = getEntry(service)
      const steer = userMessage(randomUUID())
      const connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        contextId: saveSteerInputs(steer),
        threadInput: steering(async ({ inputId }) => refuseSteer(inputId))
      }
      entry.connection = connection
      entry.connectionGeneration = 'test-generation'
      entry.connectionModelId = baseTurnInput.modelId
      entry.runtimeState.execution.reply.delivery = { kind: 'open' }
      entry.runtimeState.execution.reply.admission = 'admitted'

      service.enqueueUserMessage('session-1', steer, { messageSnapshot: followUpSnapshot })
      followUpSnapshot.name = 'Edited after enqueue'
      await vi.waitFor(() => expect(entry.pendingTurns).toHaveLength(1))
      expect(realMessages.inputBinding('session-1', steer.id)).toBeUndefined()
      service.markTurnTerminal('session-1', 'success')
      await new Promise((resolve) => setTimeout(resolve, 0))

      const assistantSaves = mocks.saveMessage.mock.calls
        .map((call) => call[0].message)
        .filter((m: any) => m.role === 'assistant')
      expect(assistantSaves.at(-1)?.messageSnapshot).toMatchObject({ name: 'New' })
    })

    it('sets current turn headless from beginTurn input', () => {
      const service = new AgentSessionRuntimeService()

      service.beginTurn({ ...baseTurnInput, headless: true })

      expect(getEntry(service).currentTurn.headless).toBe(true)
      expect(service.getInteractionState('session-1').currentTurn).toBe('headless')
    })

    it.each([false, true])(
      'keeps headless delivery=%s model policy across connection creation and reconcile',
      async (delivery) => {
        const events = createAsyncQueue<AgentRuntimeEvent>()
        const connection = {
          events: events.iterable,
          send: vi.fn(),
          close: vi.fn(async () => events.end()),
          reconcile: vi.fn().mockResolvedValue('current')
        }
        const connect = vi.fn().mockResolvedValue(connection)
        runtimeDriverRegistry.register({ type: 'test-runtime', connect, validateSession: vi.fn() })
        const service = new AgentSessionRuntimeService()
        const message = userMessage('user-1')
        if (delivery) message.delivery = { status: 'delivering', senderSessionId: 'sender-session' }
        service.beginTurn({ ...baseTurnInput, userMessage: message, headless: true })
        const entry = getEntry(service)
        const target = (service as any).connectionTarget(entry)
        expect(target).toMatchObject({ headless: true, useAgentDefaultModel: !delivery })
        expect(service.getInteractionState('session-1')).toMatchObject({
          currentTurn: 'headless',
          userResponse: 'unavailable'
        })
        expect((service as any).connectionTargetEquals(entry, target)).toBe(true)
        expect((service as any).connectionTargetEquals(entry, { ...target, useAgentDefaultModel: delivery })).toBe(
          false
        )
        await expect((service as any).ensureConnection(entry)).resolves.toBe(true)
        expect(connect).toHaveBeenCalledWith(
          expect.objectContaining({ headless: true, useAgentDefaultModel: !delivery })
        )
        await expect((service as any).ensureConnection(entry)).resolves.toBe(true)
        expect(connection.reconcile).toHaveBeenCalledWith(
          expect.objectContaining({ headless: true, useAgentDefaultModel: !delivery })
        )
        await service.closeSession('session-1')
      }
    )

    it.each([true, false])(
      'preserves the active run interaction mode across placed steer (headless: %s)',
      (headless) => {
        const service = new AgentSessionRuntimeService()
        service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1'), headless })
        const entry = getEntry(service)
        const run = entry.currentTurn
        entry.runtimeState.execution.reply.delivery = { kind: 'open' }
        entry.runtimeState.execution.reply.admission = 'admitted'
        entry.pendingInputs = new Map([['user-2', { input: { message: userMessage('user-2'), headless: !headless } }]])
        ;(service as any).handleRuntimeEvent(entry, { type: 'steer-boundary', inputIds: ['user-2'] })
        expect(entry.currentTurn).toBe(run)
        expect(service.getInteractionState('session-1').currentTurn).toBe(headless ? 'headless' : 'interactive')
        void service.closeSession('session-1')
      }
    )

    it('keeps the current turn when a boundary names no known input', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1', ['kb-1']) })
      const entry = getEntry(service)
      const turn = entry.currentTurn
      ;(service as any).handleRuntimeEvent(entry, { type: 'steer-boundary', inputIds: [] })
      expect(entry.currentTurn).toBe(turn)
      expect(entry.currentTurn.knowledgeBaseIds).toEqual(['kb-1'])
      expect(mocks.saveMessage).not.toHaveBeenCalled()
      void service.closeSession('session-1')
    })

    it('retains the executing run knowledge scope when a placed steer carries a different raw scope', async () => {
      // The fold gate only proved the two *effective* scopes equal under the binding at injection time
      // (`resolveKnowledgeBaseScope` collapses an out-of-scope selection onto the whole binding), and
      // A2 opens no connection — so the rolled turn's raw scope is the one the live query still serves.
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1', ['kb-1']) })
      const entry = getEntry(service)

      entry.runtimeState.execution.reply.delivery = { kind: 'open' }
      entry.runtimeState.execution.reply.admission = 'admitted'
      entry.pendingInputs = new Map([
        ['user-2', { input: { message: userMessage('user-2', ['kb-2']), systemReminder: true } }]
      ])
      const sourceTurnId = entry.currentTurn.turnId
      ;(service as any).handleRuntimeEvent(entry, {
        type: 'steer-boundary',
        inputIds: ['user-2']
      })
      expect(entry.currentTurn.turnId).toBe(sourceTurnId)

      expect(entry.currentTurn.userMessage.id).toBe('user-1')
      expect(entry.currentTurn.knowledgeBaseIds).toEqual(['kb-1'])

      void service.closeSession('session-1')
    })
  })

  describe('reconcileStalePendingMessages — boot crash recovery', () => {
    it.each([false, true])('recovers crashed sessions (relocation blocked: %s)', async (blocked) => {
      mocks.relocateSystemWorkspaces.mockResolvedValueOnce(new Set(blocked ? ['session-b'] : []))
      mocks.findCrashOrphanedAssistantMessages.mockReturnValue([
        {
          id: 'stale-1',
          sessionId: 'session-a',
          data: {
            parts: [
              { type: 'text', text: 'partial answer' },
              { type: 'tool-Bash', toolCallId: 'call-1', state: 'input-available', input: { command: 'ls' } }
            ]
          }
        },
        { id: 'stale-2', sessionId: 'session-a', data: { parts: [] } },
        { id: 'stale-3', sessionId: 'session-b', data: {} }
      ])
      const service = new AgentSessionRuntimeService()

      await (service as any).onInit()

      expect(mocks.resolveCrashOrphanedMessages).toHaveBeenCalledWith(
        [
          {
            id: 'stale-1',
            data: {
              parts: [
                { type: 'text', text: 'partial answer' },
                {
                  type: 'tool-Bash',
                  toolCallId: 'call-1',
                  state: 'output-error',
                  input: { command: 'ls' },
                  errorText: 'Stream errored before tool completed'
                }
              ]
            }
          },
          { id: 'stale-2', data: { parts: [] } },
          ...(blocked ? [] : [{ id: 'stale-3', data: { parts: [] } }])
        ],
        blocked ? ['session-a'] : ['session-a', 'session-b']
      )
    })

    it('logs and does not rethrow when the reconcile lookup throws, so boot is not blocked', async () => {
      const failure = new Error('db down')
      mocks.findCrashOrphanedAssistantMessages.mockImplementation(() => {
        throw failure
      })
      const service = new AgentSessionRuntimeService()

      await expect((service as any).onInit()).resolves.toBeUndefined()

      expect(mocks.resolveCrashOrphanedMessages).not.toHaveBeenCalled()
    })
  })

  it('creates an active runtime with a session-level pending queue', () => {
    const service = new AgentSessionRuntimeService()

    service.beginTurn(baseTurnInput)
    service.enqueueUserMessage('session-1', userMessage('user-2'))

    expect(service.inspect('session-1')).toMatchObject({
      sessionId: 'session-1',
      topicId: 'agent-session:session-1',
      assistantMessageId: 'assistant-1',
      status: 'active',
      pendingMessageCount: 1,
      lastTerminalStatus: undefined,
      activeToolCount: 0
    })
  })

  it('aborts the current turn controller before the stream starts', () => {
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn(baseTurnInput)

    expect(service.abortPendingTurn('session-1', 'user-requested')).toBe(true)
    expect(handle.abortController.signal.aborted).toBe(true)
    expect(handle.abortController.signal.reason).toBe('user-requested')
  })

  it('does not reuse an aborted controller for a later turn', () => {
    const service = new AgentSessionRuntimeService()
    const first = service.beginTurn(baseTurnInput)

    expect(service.abortPendingTurn('session-1', 'user-requested')).toBe(true)
    void terminalListener(first).onPaused({ status: 'paused', isTopicDone: true })

    const second = service.beginTurn({
      ...baseTurnInput,
      assistantMessageId: 'assistant-2',
      userMessage: userMessage('user-2')
    })

    expect(first.abortController.signal.aborted).toBe(true)
    expect(second.abortController.signal.aborted).toBe(false)
  })

  it('marks the runtime idle when the terminal listener observes done', () => {
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn(baseTurnInput)

    void terminalListener(handle).onDone({ status: 'success', isTopicDone: true })

    expect(service.inspect('session-1')).toMatchObject({
      status: 'idle',
      pendingMessageCount: 0,
      lastTerminalStatus: 'success'
    })
  })

  it('hands an idle session with a resume token to the driver onSessionIdle hook', () => {
    vi.useFakeTimers()
    try {
      const onSessionIdle = vi.fn()
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: vi.fn(),
        validateSession: vi.fn(),
        onSessionIdle
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn(baseTurnInput)
      getEntry(service).lastResumeToken = 'resume-1'

      void terminalListener(handle).onDone({ status: 'success', isTopicDone: true })
      vi.advanceTimersByTime(5 * 60 * 1000)

      expect(onSessionIdle).toHaveBeenCalledWith('session-1')
      expect(service.inspect('session-1')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not call onSessionIdle for an idle session without a resume token', () => {
    vi.useFakeTimers()
    try {
      const onSessionIdle = vi.fn()
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: vi.fn(),
        validateSession: vi.fn(),
        onSessionIdle
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn(baseTurnInput)

      void terminalListener(handle).onDone({ status: 'success', isTopicDone: true })
      vi.advanceTimersByTime(5 * 60 * 1000)

      expect(onSessionIdle).not.toHaveBeenCalled()
      expect(service.inspect('session-1')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses an idle runtime for the next fresh turn', () => {
    const service = new AgentSessionRuntimeService()
    const first = service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const connection = { close: vi.fn(), send: vi.fn(), events: [], reconcile: vi.fn().mockResolvedValue('current') }
    entry.lastResumeToken = 'resume-1'
    entry.connection = connection

    void terminalListener(first).onDone({ status: 'success', isTopicDone: true })
    const second = service.beginTurn({
      ...baseTurnInput,
      assistantMessageId: 'assistant-2',
      userMessage: userMessage('user-2')
    })

    expect(second).not.toBe(first)
    expect(getEntry(service).connection).toBe(connection)
    expect(getEntry(service).pendingTurns).toEqual([])
    expect(service.inspect('session-1')).toMatchObject({
      assistantMessageId: 'assistant-2',
      status: 'active',
      pendingMessageCount: 0,
      resumeToken: 'resume-1'
    })
  })

  it('reuses an idle connection for a headless run regardless of the mode it was built in', () => {
    // Per-turn headless enforcement lives in `canUseTool` / PreToolUse hooks (resolved by session id at
    // fire-time via `getInteractionState`), so the warm connection's baked settings no longer vary by
    // headless mode and never need a mismatch rebuild — an interactive-primed connection is safe to
    // reuse for a scheduled/channel run, which keeps the resume token and avoids a reconnect.
    const service = new AgentSessionRuntimeService()
    const first = service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const connection = { close: vi.fn(), send: vi.fn(), events: [], reconcile: vi.fn().mockResolvedValue('current') }
    entry.lastResumeToken = 'resume-1'
    entry.connection = connection

    void terminalListener(first).onDone({ status: 'success', isTopicDone: true })
    const second = service.beginTurn({
      ...baseTurnInput,
      assistantMessageId: 'assistant-2',
      userMessage: userMessage('user-2'),
      headless: true
    })

    expect(second).not.toBe(first)
    expect(connection.close).not.toHaveBeenCalled()
    expect(getEntry(service).connection).toBe(connection)
    expect(getEntry(service).currentTurn.headless).toBe(true)
  })

  it('reconnects an idle runtime when the agent model changes before the next turn', async () => {
    const firstEvents = createAsyncQueue<any>()
    const secondEvents = createAsyncQueue<any>()
    const firstClose = createDeferred<void>()
    const firstConnection = {
      events: firstEvents.iterable,
      send: vi.fn(),
      close: vi.fn(() => firstClose.promise),
      reconcile: vi.fn().mockResolvedValue('rebuild')
    }
    const secondConnection = {
      events: secondEvents.iterable,
      send: vi.fn(),
      close: vi.fn()
    }
    const connect = vi.fn().mockResolvedValueOnce(firstConnection).mockResolvedValueOnce(secondConnection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const first = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const firstStream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: first.turnId,
      signal: new AbortController().signal
    })
    const firstReader = firstStream.getReader()
    await expect(firstReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(firstConnection.send).toHaveBeenCalled())
    firstEvents.push({ type: 'resume-token', token: 'resume-with-tool-history' })
    firstEvents.push({
      type: 'tool-input-available',
      toolCallId: 'tool-1',
      toolName: 'Bash',
      input: { command: 'pwd' }
    })
    await vi.waitFor(() =>
      expect(service.inspect('session-1')).toMatchObject({
        resumeToken: 'resume-with-tool-history',
        activeToolCount: 1
      })
    )

    void terminalListener(first).onDone({ status: 'success', isTopicDone: true })
    await (service as any).handleAgentUpdated(
      'agent-1',
      { model: switchedModelId },
      { id: 'agent-1', model: switchedModelId }
    )
    expect(firstConnection.reconcile).toHaveBeenCalledWith(expect.objectContaining({ modelId: switchedModelId }))

    const second = service.beginTurn({
      ...baseTurnInput,
      modelId: switchedModelId,
      assistantMessageId: 'assistant-2',
      userMessage: userMessage('user-2')
    })
    const secondStream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: second.turnId,
      signal: new AbortController().signal
    })
    const secondReader = secondStream.getReader()

    await expect(secondReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connect).toHaveBeenCalledOnce()
    expect(secondConnection.send).not.toHaveBeenCalled()

    firstClose.resolve()

    await vi.waitFor(() =>
      expect(secondConnection.send).toHaveBeenCalledWith({ message: userMessage('user-2'), systemReminder: false })
    )

    expect(firstConnection.close).toHaveBeenCalled()
    expect(connect).toHaveBeenNthCalledWith(1, expect.objectContaining({ modelId: baseTurnInput.modelId }))
    expect(connect).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ modelId: switchedModelId, resumeToken: 'resume-with-tool-history' })
    )
    expect(firstConnection.send).toHaveBeenCalledTimes(1)

    await firstReader.cancel().catch(() => undefined)
    await secondReader.cancel().catch(() => undefined)
  })

  it('retries callers sharing an in-flight connect when a mid-flight model edit discards it', async () => {
    const firstConnection = {
      ...createAsyncQueue<any>(),
      send: vi.fn(),
      reconcile: vi.fn().mockResolvedValue('current')
    }
    const secondConnection = {
      ...createAsyncQueue<any>(),
      send: vi.fn(),
      reconcile: vi.fn().mockResolvedValue('current')
    }
    const firstConnect = createDeferred<any>()
    const connect = vi.fn().mockReturnValueOnce(firstConnect.promise).mockResolvedValueOnce(secondConnection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const entry = getEntry(service)
    // Turn-less entry (primed / idle-warm): a live turn would pin the target to its captured model.
    entry.currentTurn = undefined

    // Starter opens the first connect; a second caller latches onto the shared in-flight promise.
    const starter = (service as any).ensureConnection(entry) as Promise<boolean>
    const waiter = (service as any).ensureConnection(entry) as Promise<boolean>

    // Model edited while that connect is in flight → the first attempt self-discards and resolves
    // false. Both callers must retry, not surface false — a false with a current entry leaves
    // openTurnStream's turn hanging forever.
    await (service as any).handleAgentUpdated(
      'agent-1',
      { model: switchedModelId },
      { id: 'agent-1', model: switchedModelId }
    )
    firstConnect.resolve(firstConnection)

    await expect(starter).resolves.toBe(true)
    await expect(waiter).resolves.toBe(true)
    expect(firstConnection.close).toHaveBeenCalled()
    expect(secondConnection.close).not.toHaveBeenCalled()
    expect(connect).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenNthCalledWith(1, expect.objectContaining({ modelId: baseTurnInput.modelId }))
    expect(connect).toHaveBeenNthCalledWith(2, expect.objectContaining({ modelId: switchedModelId }))
    expect(getEntry(service).connection).toBe(secondConnection)
  })

  it('connects a turn created before a model edit with its captured model (edit-before-open-stream)', async () => {
    const connection = {
      ...createAsyncQueue<any>(),
      send: vi.fn(),
      reconcile: vi.fn().mockResolvedValue('current')
    }
    const connect = vi.fn().mockResolvedValue(connection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })

    // Model edited in the window between beginTurn (assistant row, turn.modelId, persistence and
    // trace already stamped with the old model) and the renderer opening the turn stream. The turn
    // must execute on the model it records — not silently connect with the edited one.
    await (service as any).handleAgentUpdated(
      'agent-1',
      { model: switchedModelId },
      { id: 'agent-1', model: switchedModelId }
    )

    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()
    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalled())

    expect(connect).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ modelId: baseTurnInput.modelId }))
    expect(connection.close).not.toHaveBeenCalled()
    // The next turn (idle entry, no live turn) targets the edited model again.
    const idleEntry = {
      ...getEntry(service),
      runtimeState: {
        ...getEntry(service).runtimeState,
        execution: { kind: 'idle' }
      }
    }
    expect((service as any).connectionTarget(idleEntry)).toEqual({
      modelId: switchedModelId,
      reasoningEffort: 'default',
      serviceTier: 'standard',
      knowledgeBaseIds: [],
      fastMode: false
    })

    await reader.cancel().catch(() => undefined)
  })

  it('invalidates an entry with an in-flight connect when the agent model is cleared', async () => {
    const connection = {
      ...createAsyncQueue<any>(),
      send: vi.fn(),
      reconcile: vi.fn().mockResolvedValue('current')
    }
    const pendingConnect = createDeferred<any>()
    const connect = vi.fn().mockReturnValue(pendingConnect.promise)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const entry = getEntry(service)
    // Turn-less entry (primed / idle-warm) with an in-flight old-model connect.
    entry.currentTurn = undefined
    const connecting = (service as any).ensureConnection(entry) as Promise<boolean>
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())

    // An agent update clears the model (explicit `PATCH { model: null }`). The entry must be invalidated
    // so the in-flight old-model connect can't install against a now-modelless agent. (Deleting the model
    // nulls agent.model via the FK but emits no agent update, so it does not reach this path.)
    await (service as any).handleAgentUpdated('agent-1', { model: null }, { id: 'agent-1', model: null })
    expect(service.inspect('session-1')).toBeUndefined()
    expect(mocks.pauseRuntimeTurn).not.toHaveBeenCalled()

    // The stale connect resolves after the invalidation: it must close the connection it opened and
    // resolve false (not install), leaving no entry behind.
    pendingConnect.resolve(connection)
    await expect(connecting).resolves.toBe(false)
    await vi.waitFor(() => expect(connection.close).toHaveBeenCalledOnce())
    expect(getEntry(service)).toBeUndefined()
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('pauses a live turn and tears the session down when the agent model is cleared', async () => {
    const connection = {
      ...createAsyncQueue<any>(),
      send: vi.fn(),
      reconcile: vi.fn().mockResolvedValue('current')
    }
    const connect = vi.fn().mockResolvedValue(connection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()
    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith({ message: userMessage('user-1'), systemReminder: false })
    )
    const turn = getEntry(service).currentTurn

    // An agent update clears the model mid-turn (explicit `PATCH { model: null }`). The live turn is
    // paused (the renderer learns it stopped) and the session is fully torn down. (Deleting the model
    // nulls agent.model via the FK but emits no agent update, so it does not reach this path.)
    await (service as any).handleAgentUpdated('agent-1', { model: null }, { id: 'agent-1', model: null })

    expect(mocks.pauseRuntimeTurn).toHaveBeenCalledWith('agent-session:session-1', 'agent-model-cleared')
    expect(turn.controller).toBeUndefined()
    await vi.waitFor(() => expect(connection.close).toHaveBeenCalledOnce())
    expect(service.inspect('session-1')).toBeUndefined()
    expect(connect).toHaveBeenCalledTimes(1)
    await reader.cancel().catch(() => undefined)
  })

  it('keeps the live connection across a steer roll when the agent model changes mid-roll', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const entry = getEntry(service)
    const connection = { close: vi.fn(), send: vi.fn(), events: [], reconcile: vi.fn().mockResolvedValue('current') }
    entry.connection = connection

    // A steer transition is in flight: A1a was finalised at the boundary while the same SDK query keeps
    // streaming the post-steer response into A2. A model edit landing in that gap must NOT close the live
    // connection — that would drop the continuation.
    setRunHandoff(service, entry)

    await (service as any).handleAgentUpdated(
      'agent-1',
      { model: switchedModelId },
      { id: 'agent-1', model: switchedModelId }
    )

    expect(connection.close).not.toHaveBeenCalled()
    expect(getEntry(service).connection).toBe(connection)
    // The new model is still recorded; the next fresh turn reconnects to it via ensureConnection.
    expect(getEntry(service).modelId).toBe(switchedModelId)
  })

  it('does not retarget/close the live connection when ensureConnection re-enters mid-roll after a model edit', async () => {
    const reconnected = {
      ...createAsyncQueue<any>(),
      send: vi.fn(),
      reconcile: vi.fn().mockResolvedValue('current')
    }
    const connect = vi.fn().mockResolvedValue(reconnected)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const entry = getEntry(service)
    const connection = { close: vi.fn(), send: vi.fn(), events: [], reconcile: vi.fn().mockResolvedValue('current') }
    entry.connection = connection

    // A steer transition is in flight: A1a finalised at the boundary and the model edit has already
    // advanced entry.modelId. applyAgentModelUpdate kept the connection because the transition still owns
    // the live SDK query. A re-prime (e.g. a second window) now re-enters ensureConnection.
    setRunHandoff(service, entry)
    entry.modelId = switchedModelId

    const connected = await (service as any).ensureConnection(entry)

    // The connection target is pinned to the transition's captured model, so ensureConnection keeps the
    // still-streaming connection instead of closing it and reconnecting on the edited model (dropping A2).
    expect(connected).toBe(true)
    expect(connect).not.toHaveBeenCalled()
    expect(connection.close).not.toHaveBeenCalled()
    expect(getEntry(service).connection).toBe(connection)
  })

  it('reconciles the connection on any agent update without closing a current one', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const connection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      reconcile: vi.fn().mockResolvedValue('patched')
    }
    entry.connection = connection

    await (service as any).handleAgentUpdated('agent-1', { disabledTools: ['Bash'] }, { id: 'agent-1' })

    // The host carries no per-field knowledge — the connection re-derives the desired config itself
    // (which is also what makes wholesale `configuration` replaces resync a cleared permission_mode:
    // the derive reads the post-update agent row, not the DTO's key presence).
    expect(connection.reconcile).toHaveBeenCalledWith({
      modelId: baseTurnInput.modelId,
      reasoningEffort: 'default',
      serviceTier: 'standard',
      knowledgeBaseIds: [],
      fastMode: false,
      headless: false,
      useAgentDefaultModel: false
    })
    expect(connection.close).not.toHaveBeenCalled()
  })

  it('pushes a reconcile for configuration-only updates', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const connection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      reconcile: vi.fn().mockResolvedValue('current')
    }
    entry.connection = connection

    await (service as any).handleAgentUpdated(
      'agent-1',
      { configuration: { permission_mode: 'plan' } },
      { id: 'agent-1', configuration: { permission_mode: 'plan' } }
    )

    expect(connection.reconcile).toHaveBeenCalledOnce()
    expect(connection.close).not.toHaveBeenCalled()
  })

  // Sibling sessions of one agent, both idle-warm. `reconcile` stands in for the driver's
  // rebuildSignature comparison — `reasoningEffort` is one of its facts.
  function seedIdleSiblings(service: any, baselineEffort: string) {
    const connections = new Map<string, { close: ReturnType<typeof vi.fn>; reconcile: ReturnType<typeof vi.fn> }>()
    for (const sessionId of ['session-1', 'session-2']) {
      service.beginTurn({
        ...baseTurnInput,
        sessionId,
        topicId: `agent-session:${sessionId}`,
        assistantMessageId: `assistant-${sessionId}`
      })
      const entry = service.entries.get(sessionId)
      entry.runtimeState.execution = { kind: 'idle' }
      const connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        reconcile: vi.fn(async (target: any) => (target.reasoningEffort === baselineEffort ? 'current' : 'rebuild'))
      }
      entry.runtimeState.connection = { kind: 'connected', connection, occupancy: {} }
      connections.set(sessionId, connection)
    }
    return connections
  }

  it('keeps idle sibling connections when an agent write changes nothing they serve', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'test-runtime',
      model: baseTurnInput.modelId,
      configuration: { reasoning_effort: 'high' }
    })
    const service: any = new AgentSessionRuntimeService()
    const connections = seedIdleSiblings(service, 'high')

    // A rename feeds no rebuild fact and no live tool-policy fact, so no session may rebuild.
    await service.handleAgentUpdated(
      'agent-1',
      { name: 'Renamed' },
      { id: 'agent-1', name: 'Renamed', model: baseTurnInput.modelId, configuration: { reasoning_effort: 'high' } }
    )

    for (const [sessionId, connection] of connections) {
      expect(connection.close, sessionId).not.toHaveBeenCalled()
      expect(connection.reconcile, sessionId).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: 'high' }))
    }
  })

  it('reads the agent once per session on a push reconcile, not twice', async () => {
    // `agentService.getAgent` is four uncached queries. `handleAgentUpdated` already holds the
    // updated entity, so walking every session of that agent must not re-read it per session.
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'test-runtime',
      model: baseTurnInput.modelId,
      configuration: { reasoning_effort: 'high' }
    })
    const service: any = new AgentSessionRuntimeService()
    seedIdleSiblings(service, 'high')
    mocks.getAgent.mockClear()

    await service.handleAgentUpdated(
      'agent-1',
      { name: 'Renamed' },
      { id: 'agent-1', name: 'Renamed', model: baseTurnInput.modelId, configuration: { reasoning_effort: 'high' } }
    )

    // None: the target is built from the entity the caller passed in, and a `current` verdict
    // never reaches the knowledge-scope comparison.
    expect(mocks.getAgent).not.toHaveBeenCalled()
  })

  it('compares a target against one agent read, not one per field group', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'test-runtime',
      model: baseTurnInput.modelId,
      configuration: { reasoning_effort: 'high' }
    })
    const service: any = new AgentSessionRuntimeService()
    seedIdleSiblings(service, 'high')
    const entry = service.entries.get('session-1')
    const target = service.connectionTarget(entry)
    mocks.getAgent.mockClear()

    expect(service.connectionTargetEquals(entry, target)).toBe(true)

    // The target it builds to compare against and the knowledge scope it resolves come from the
    // same read.
    expect(mocks.getAgent).toHaveBeenCalledTimes(1)
  })

  it('rebuilds idle sibling connections when the agent reasoning effort actually changes', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'test-runtime',
      model: baseTurnInput.modelId,
      configuration: { reasoning_effort: 'low' }
    })
    const service: any = new AgentSessionRuntimeService()
    const connections = seedIdleSiblings(service, 'high')

    await service.handleAgentUpdated(
      'agent-1',
      { configuration: { reasoning_effort: 'low' } },
      { id: 'agent-1', model: baseTurnInput.modelId, configuration: { reasoning_effort: 'low' } }
    )

    for (const [sessionId, connection] of connections) {
      expect(connection.close, sessionId).toHaveBeenCalled()
      expect(connection.reconcile, sessionId).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: 'low' }))
    }
  })

  it('queues follow-ups instead of redirecting them into a stale-model live connection', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const connection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      contextId: 'test-context',
      threadInput: steering(vi.fn<Steer>(steering().steer.submit))
    }
    entry.connection = connection
    entry.runtimeState.execution.reply.delivery = { kind: 'open' }
    entry.runtimeState.execution.reply.admission = 'admitted'

    await (service as any).handleAgentUpdated(
      'agent-1',
      { model: switchedModelId },
      { id: 'agent-1', model: switchedModelId }
    )
    service.enqueueUserMessage('session-1', userMessage('user-2'))

    expect(connection.threadInput.steer.submit).not.toHaveBeenCalled()
    expect(entry.pendingTurns).toEqual([
      {
        message: userMessage('user-2'),
        reasoningEffort: 'default',
        serviceTier: 'standard',
        knowledgeBaseIds: [],
        fastMode: false,
        steer: true
      }
    ])
  })

  it('queues a follow-up when its Fast selection differs from the live turn', () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn({ ...baseTurnInput, fastMode: true })
    const entry = getEntry(service)
    const connection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      contextId: 'test-context',
      threadInput: steering(vi.fn<Steer>(steering().steer.submit))
    }
    entry.connection = connection
    entry.runtimeState.execution.reply.delivery = { kind: 'open' }
    entry.runtimeState.execution.reply.admission = 'admitted'

    service.enqueueUserMessage('session-1', userMessage('user-2'))

    expect(connection.threadInput.steer.submit).not.toHaveBeenCalled()
    expect(entry.pendingTurns).toEqual([
      {
        message: userMessage('user-2'),
        reasoningEffort: 'default',
        serviceTier: 'standard',
        knowledgeBaseIds: [],
        fastMode: false,
        steer: true
      }
    ])
  })

  it('fails closed and logs when a push reconcile throws', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const failure = new Error('policy update failed')
    const entry = getEntry(service)
    const connection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      reconcile: vi.fn().mockRejectedValue(failure)
    }
    entry.connection = connection

    await (service as any).handleAgentUpdated('agent-1', { disabledTools: ['Bash'] }, { id: 'agent-1' })

    expect(connection.close).toHaveBeenCalledOnce()
    expect(service.inspect('session-1')).toMatchObject({ sessionId: 'session-1', status: 'active' })
    expect(getEntry(service).connection).toBeUndefined()
  })

  it('pauses the active stream and preserves queued turns when a live reconcile fails', async () => {
    const events = createAsyncQueue<any>()
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      }),
      // 'failed' = a live patch (e.g. a permission tighten) could not be applied — the connection
      // may still be enforcing the OLD, looser policy and must not keep streaming.
      reconcile: vi.fn().mockResolvedValue('failed')
    }
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect: vi.fn().mockResolvedValue(connection),
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith(
        expect.objectContaining({ message: userMessage('user-1'), systemReminder: false })
      )
    )
    getEntry(service).pendingTurns.push({ message: userMessage('user-2'), reasoningEffort: 'default', fastMode: false })

    await (service as any).handleAgentUpdated('agent-1', { disabledTools: ['Bash'] }, { id: 'agent-1' })

    expect(mocks.pauseRuntimeTurn).toHaveBeenCalledWith('agent-session:session-1', 'agent-policy-update-failed')
    expect(connection.close).toHaveBeenCalledOnce()
    expect(service.inspect('session-1')).toMatchObject({
      sessionId: 'session-1',
      status: 'active',
      pendingMessageCount: 1
    })
    expect(getEntry(service).connection).toBeUndefined()

    await reader.cancel().catch(() => undefined)
  })

  it('does not close a replacement runtime when an old reconcile settles late', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const deferred = createDeferred<string>()
    const oldEntry = getEntry(service)
    const oldConnection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      reconcile: vi.fn(() => deferred.promise)
    }
    oldEntry.connection = oldConnection

    const updatePromise = (service as any).handleAgentUpdated('agent-1', { disabledTools: ['Bash'] }, { id: 'agent-1' })
    expect(oldConnection.reconcile).toHaveBeenCalledOnce()

    await service.closeSession('session-1')
    service.beginTurn(baseTurnInput)
    const newConnection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      reconcile: vi.fn().mockResolvedValue('current')
    }
    getEntry(service).connection = newConnection

    deferred.reject(new Error('late reconcile failure'))
    await updatePromise

    // closeSession already closed the old connection; the late failure must not double-close it or
    // touch the successor entry's connection.
    expect(oldConnection.close).toHaveBeenCalledOnce()
    expect(newConnection.close).not.toHaveBeenCalled()
    expect(service.inspect('session-1')).toMatchObject({ sessionId: 'session-1', status: 'active' })
  })

  it('rebuilds an idle connection eagerly when reconcile reports rebuild', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    service.markTurnTerminal('session-1', 'success')
    const closed = createDeferred<void>()
    const connection = {
      close: vi.fn(() => closed.promise),
      send: vi.fn(),
      events: [],
      reconcile: vi.fn().mockResolvedValue('rebuild')
    }
    entry.connection = connection

    await (service as any).handleAgentUpdated('agent-1', { instructions: 'be terse' }, { id: 'agent-1' })

    // Nothing is streaming — release the stale subprocess now instead of waiting for the next turn.
    expect(connection.close).toHaveBeenCalledOnce()
    expect(service.inspect('session-1')).toMatchObject({ sessionId: 'session-1' })
    expect(getEntry(service).connection).toBeUndefined()
    expect(() => service.assertSessionEditable('session-1')).toThrow('busy')
    closed.resolve()
    await vi.waitFor(() => expect(() => service.assertSessionEditable('session-1')).not.toThrow())
  })

  it('defers the rebuild while a turn is live and leaves the connection streaming', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const connection = {
      close: vi.fn(),
      send: vi.fn(),
      events: [],
      reconcile: vi.fn().mockResolvedValue('rebuild')
    }
    entry.connection = connection

    await (service as any).handleAgentUpdated('agent-1', { instructions: 'be terse' }, { id: 'agent-1' })

    // Safe live patches were already applied inside reconcile; the spawn-frozen part waits for the
    // next fresh turn's pull instead of dropping the in-flight stream.
    expect(connection.close).not.toHaveBeenCalled()
    expect(getEntry(service).connection).toBe(connection)
  })

  describe('connection reconcile — pull path (fresh-turn staleness check)', () => {
    it('fails the turn after three attempts when a restored connection keeps requesting rebuild', async () => {
      let attempts = 0
      const send = vi.fn()
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        validateSession: vi.fn(),
        connect: async () => {
          if (++attempts > 3) throw new Error('Unexpected fourth connection')
          return { ...createAsyncQueue<never>(), preparedFor: () => false, reconcile: async () => 'rebuild', send }
        }
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('new-input') })
      const reader = openChunkStream(service, {
        sessionId: baseTurnInput.sessionId,
        turnId: handle.turnId,
        signal: handle.abortController.signal
      }).getReader()
      try {
        await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' } })
        await expect(reader.read()).rejects.toThrow('Agent runtime connection failed to converge')
        expect(attempts).toBe(3)
        expect(send).not.toHaveBeenCalled()
      } finally {
        await service.closeSession(baseTurnInput.sessionId)
      }
    })

    it('allows a new model to connect when the previous target used all three attempts', async () => {
      const service = new AgentSessionRuntimeService()
      const models: string[] = []
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        validateSession: vi.fn(),
        connect: async ({ modelId }) => {
          models.push(modelId)
          if (models.length === 3) {
            await (service as any).handleAgentUpdated(
              'agent-1',
              { model: switchedModelId },
              { id: 'agent-1', model: switchedModelId }
            )
          }
          if (models.length > 4) throw new Error('Unexpected fifth connection')
          return {
            ...createAsyncQueue<never>(),
            preparedFor: () => modelId === switchedModelId,
            reconcile: async () => 'rebuild',
            send: vi.fn()
          }
        }
      })
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('warm') })
      const entry = getEntry(service)
      entry.currentTurn = undefined
      try {
        await expect((service as any).ensureConnection(entry)).resolves.toBe(true)
        expect(models).toEqual([baseTurnInput.modelId, baseTurnInput.modelId, baseTurnInput.modelId, switchedModelId])
      } finally {
        await service.closeSession(baseTurnInput.sessionId)
      }
    })

    it('admits the first input on its requested configuration after attaching a restored root', async () => {
      const sent: Array<{ inputId: string; modelId: string; knowledgeBaseIds?: readonly string[] }> = []
      let restored = true
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        validateSession: vi.fn(),
        connect: async (request) => {
          const frozen = restored ? { modelId: 'test::old', knowledgeBaseIds: ['old'] } : request
          restored = false
          return {
            ...createAsyncQueue<never>(),
            preparedFor: (next) => frozen === next,
            reconcile: async (target) => (target.modelId === frozen.modelId ? 'current' : 'rebuild'),
            send: ({ message }) => {
              sent.push({ inputId: message.id, modelId: frozen.modelId, knowledgeBaseIds: frozen.knowledgeBaseIds })
            }
          }
        }
      })
      const service = new AgentSessionRuntimeService()
      const message = userMessage('new-input')
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: message })
      const reader = openChunkStream(service, {
        sessionId: baseTurnInput.sessionId,
        turnId: handle.turnId,
        signal: handle.abortController.signal
      }).getReader()
      await vi.waitFor(() =>
        expect(sent).toEqual([{ inputId: message.id, modelId: baseTurnInput.modelId, knowledgeBaseIds: [] }])
      )
      await reader.cancel()
      await service.closeSession(baseTurnInput.sessionId)
    })

    it('sends a changed per-turn max override after an idle warm default without an Agent write', async () => {
      const sent: Array<{ effort: AgentRuntimeConnectInput['reasoningEffort']; messageId: string }> = []
      const connectionFor = (effort: AgentRuntimeConnectInput['reasoningEffort']) => ({
        ...createAsyncQueue<never>(),
        send: (input: AgentRuntimeUserInput) => {
          sent.push({ effort, messageId: input.message.id })
        },
        reconcile: async (target: { reasoningEffort?: AgentRuntimeConnectInput['reasoningEffort'] }) =>
          target.reasoningEffort === effort ? ('current' as const) : ('rebuild' as const)
      })
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: async (input) => connectionFor(input.reasoningEffort),
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      getEntry(service).connection = connectionFor('default')
      service.markTurnTerminal('session-1', 'success')
      const handle = service.beginTurn({ ...baseTurnInput, reasoningEffort: 'max', userMessage: userMessage('user-2') })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      await vi.waitFor(() => expect(sent).toEqual([{ effort: 'max', messageId: 'user-2' }]))
      expect(mocks.getAgent()).not.toHaveProperty('configuration')
      await reader.cancel()
    })

    it('queues low behind streaming max and sends the fresh follow-up at low without changing the running effort', async () => {
      const sent: Array<AgentRuntimeConnectInput['reasoningEffort']> = []
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: async (input) => ({
          ...createAsyncQueue<never>(),
          send: () => {
            sent.push(input.reasoningEffort)
          },
          contextId: 'test-context',
          threadInput: steering(),
          reconcile: async (target) => (target.reasoningEffort === input.reasoningEffort ? 'current' : 'rebuild')
        }),
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, reasoningEffort: 'max', userMessage: userMessage('user-1') })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      await vi.waitFor(() => expect(sent).toEqual(['max']))
      service.enqueueUserMessage('session-1', userMessage('user-2'), { reasoningEffort: 'low' })
      const entry = getEntry(service)
      expect(entry.pendingTurns).toMatchObject([{ reasoningEffort: 'low', message: { id: 'user-2' } }])
      expect(entry.currentTurn.reasoningEffort).toBe('max')
      expect(sent).toEqual(['max'])
      await terminalListener(handle).onDone({ status: 'success', isTopicDone: true })
      await vi.waitFor(() => expect(mocks.startRuntimeTurn.mock.lastCall?.[0].request.reasoningEffort).toBe('low'))
      const followUpReader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: entry.currentTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await followUpReader.read()
      await vi.waitFor(() => expect(sent).toEqual(['max', 'low']))
      await followUpReader.cancel()
      await reader.cancel()
    })

    it('rebuilds a stale warm connection before the next turn — no event required', async () => {
      const firstConnection = {
        ...createAsyncQueue<any>(),
        send: vi.fn(),
        reconcile: vi.fn().mockResolvedValue('rebuild')
      }
      const secondConnection = {
        ...createAsyncQueue<any>(),
        send: vi.fn(),
        reconcile: vi.fn().mockResolvedValue('current')
      }
      // The stale connection is hand-injected as the warm one; a reconnect builds the second.
      const connect = vi.fn().mockResolvedValue(secondConnection)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      entry.connection = firstConnection
      service.markTurnTerminal('session-1', 'success')

      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-2') })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })

      await vi.waitFor(() =>
        expect(secondConnection.send).toHaveBeenCalledWith(expect.objectContaining({ message: userMessage('user-2') }))
      )
      expect(firstConnection.reconcile).toHaveBeenCalledWith({
        modelId: baseTurnInput.modelId,
        reasoningEffort: 'default',
        serviceTier: 'standard',
        knowledgeBaseIds: [],
        fastMode: false,
        headless: false,
        useAgentDefaultModel: false
      })
      expect(firstConnection.close).toHaveBeenCalledOnce()
      expect(connect).toHaveBeenCalledTimes(1)

      await reader.cancel().catch(() => undefined)
    })

    it('waits for background work to release before rebuilding for a fresh turn', async () => {
      const firstConnection = {
        ...createAsyncQueue<any>(),
        send: vi.fn(),
        reconcile: vi.fn().mockResolvedValue('rebuild')
      }
      const secondConnection = {
        ...createAsyncQueue<any>(),
        send: vi.fn(),
        reconcile: vi.fn().mockResolvedValue('current')
      }
      const connect = vi.fn().mockResolvedValue(secondConnection)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      entry.connection = firstConnection
      service.markTurnTerminal('session-1', 'success')
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true }, firstConnection)

      const handle = service.beginTurn({
        ...baseTurnInput,
        modelId: switchedModelId,
        userMessage: userMessage('user-2')
      })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() =>
        expect(firstConnection.reconcile).toHaveBeenCalledWith({
          modelId: switchedModelId,
          reasoningEffort: 'default',
          serviceTier: 'standard',
          knowledgeBaseIds: [],
          fastMode: false,
          headless: false,
          useAgentDefaultModel: false
        })
      )

      // Connection A is still owned by background work. The fresh B turn must remain unadmitted
      // until that ownership is released; otherwise its input would execute with A's frozen config.
      expect(entry.runtimeState.execution).toMatchObject({ kind: 'turn', reply: { admission: 'pending' } })
      expect(firstConnection.send).not.toHaveBeenCalled()
      expect(firstConnection.close).not.toHaveBeenCalled()
      expect(connect).not.toHaveBeenCalled()
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: false }, firstConnection)

      await vi.waitFor(() =>
        expect(secondConnection.send).toHaveBeenCalledWith(expect.objectContaining({ message: userMessage('user-2') }))
      )
      expect(firstConnection.close).toHaveBeenCalledOnce()
      expect(connect).toHaveBeenCalledWith(expect.objectContaining({ modelId: switchedModelId }))

      await reader.cancel().catch(() => undefined)
    })

    it('never reconciles under an admitted streaming turn', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('rebuild')
      }
      entry.connection = connection
      markEntryTurnAdmitted(entry)

      // The steer continuation (A2) is pre-admitted before ensureConnection runs, so this
      // admitted-turn guard is the ONLY thing keeping the still-streaming SDK query alive —
      // closing here would drop the stream mid-flight.
      await expect((service as any).ensureConnection(entry)).resolves.toBe(true)

      expect(connection.reconcile).not.toHaveBeenCalled()
      expect(connection.close).not.toHaveBeenCalled()
    })

    it('does not close a replacement connection when a slow reconcile resolves after a racing rebuild (TOCTOU)', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const deferred = createDeferred<string>()
      const staleConnection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        reconcile: vi.fn(() => deferred.promise)
      }
      const replacement = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current')
      }
      entry.connection = staleConnection

      const ensuring = (service as any).ensureConnection(entry)
      await vi.waitFor(() => expect(staleConnection.reconcile).toHaveBeenCalledOnce())

      // While the check awaited, a racing caller replaced the connection and its turn was admitted.
      entry.connection = replacement
      markEntryTurnAdmitted(entry)
      deferred.resolve('rebuild')

      await expect(ensuring).resolves.toBe(true)
      // The stale verdict must not close the successor carrying a live stream.
      expect(replacement.close).not.toHaveBeenCalled()
      expect(replacement.reconcile).not.toHaveBeenCalled()
    })

    it('closes the session when reconcile reports the config is no longer derivable', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const connection = {
        close: vi.fn(),
        send: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('invalid')
      }
      entry.connection = connection

      await expect((service as any).ensureConnection(entry)).resolves.toBe(false)

      expect(connection.close).toHaveBeenCalledOnce()
      expect(service.inspect('session-1')).toBeUndefined()
    })
  })

  it('ignores per-execution terminal events until the topic is done', () => {
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn(baseTurnInput)

    void terminalListener(handle).onPaused({ status: 'paused', isTopicDone: false })

    expect(service.inspect('session-1')).toMatchObject({
      status: 'active',
      lastTerminalStatus: undefined
    })
  })

  // Background work outlives its turn, so drivers report a normalized session-scoped snapshot.
  describe('background tasks', () => {
    const BG_KEY = 'agent.session.background_tasks.session-1'
    const tasks = [{ id: 'bg-1', type: 'subagent', description: 'Audit the codebase' }]

    it('persists an out-of-turn interaction as an independent assistant message', () => {
      const service = new AgentSessionRuntimeService()
      const approvalRequestedEvents: unknown[] = []
      service.onApprovalRequested((event) => approvalRequestedEvents.push(event))
      service.beginTurn(baseTurnInput)
      service.markTurnTerminal('session-1', 'success')
      const entry = getEntry(service)
      const input = { questions: [{ question: 'Choose a database' }] }

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'tool-approval-request',
        request: {
          approvalId: 'approval-bg',
          toolCallId: 'tool-call-bg',
          toolName: 'AskUserQuestion',
          input,
          presentation: 'message',
          providerMetadata: { cherry: { transport: 'claude-agent' } }
        }
      })

      expect(mocks.saveMessage).toHaveBeenCalledWith(
        {
          sessionId: 'session-1',
          message: expect.objectContaining({
            role: 'assistant',
            status: 'success',
            data: {
              parts: [
                expect.objectContaining({
                  type: 'tool-AskUserQuestion',
                  toolCallId: 'tool-call-bg',
                  state: 'approval-requested',
                  input,
                  approval: { id: 'approval-bg' }
                })
              ]
            }
          })
        },
        { publishDataChange: true }
      )
      expect(approvalRequestedEvents).toEqual([
        {
          topicId: 'agent-session:session-1',
          approvalId: 'approval-bg',
          requestedAt: expect.any(Number)
        }
      ])
    })

    it('does not publish an out-of-turn approval when its interaction message cannot be persisted', () => {
      mocks.saveMessage.mockImplementationOnce(() => {
        throw new Error('disk full')
      })
      const service = new AgentSessionRuntimeService()
      const approvalRequestedEvents: unknown[] = []
      service.onApprovalRequested((event) => approvalRequestedEvents.push(event))
      service.beginTurn(baseTurnInput)
      service.markTurnTerminal('session-1', 'success')
      const entry = getEntry(service)

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'tool-approval-request',
        request: {
          approvalId: 'approval-bg',
          toolCallId: 'tool-call-bg',
          toolName: 'AskUserQuestion',
          input: { questions: [{ question: 'Choose a database' }] },
          presentation: 'message'
        }
      })

      expect(approvalRequestedEvents).toEqual([])
    })

    // Catches child approvals reaching the root stream without the tool input needed to render a prompt.
    it('includes an unprojected child tool in its in-turn approval stream', async () => {
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.runtimeState.execution.reply.admission = 'admitted'

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'tool-approval-request',
        request: {
          approvalId: 'approval-live',
          toolCallId: 'tool-call-live',
          toolName: 'Bash',
          input: { command: 'pwd' },
          presentation: 'stream'
        }
      })

      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' } })
      await expect(reader.read()).resolves.toMatchObject({
        value: {
          type: 'tool-input-available',
          toolName: 'Bash',
          toolCallId: 'tool-call-live',
          input: { command: 'pwd' }
        }
      })
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'tool-approval-request', approvalId: 'approval-live', toolCallId: 'tool-call-live' }
      })
      await service.closeSession('session-1')
    })

    // Catch the original streamed input hiding the effective command and policy evidence at approval.
    it('refreshes an already streamed tool input when command approval facts arrive', async () => {
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.runtimeState.execution.reply.admission = 'admitted'
      const metadata = { cherry: { commandPolicy: { cwd: '/work', revision: '1', reason: 'Risk', rules: [] } } }
      ;(service as any).handleRuntimeEvent(entry, {
        type: 'tool-input-available',
        toolName: 'bash',
        toolCallId: 'policy-call',
        input: { command: 'original' }
      })
      ;(service as any).handleRuntimeEvent(entry, {
        type: 'tool-approval-request',
        request: {
          approvalId: 'policy-approval',
          toolCallId: 'policy-call',
          toolName: 'bash',
          input: { command: 'effective' },
          presentation: 'stream',
          providerMetadata: metadata
        }
      })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' } })
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'tool-input-available', input: { command: 'original' } }
      })
      await expect(reader.read()).resolves.toMatchObject({
        value: {
          type: 'tool-input-available',
          input: { command: 'effective' },
          providerMetadata: metadata
        }
      })
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'tool-approval-request', approvalId: 'policy-approval' }
      })
      await service.closeSession('session-1')
    })

    it('remembers whether the turn that spawned background work had an interactive responder', async () => {
      const interactive = new AgentSessionRuntimeService()
      interactive.beginTurn(baseTurnInput)
      const interactiveEntry = getEntry(interactive)
      mocks.getInteractionWindow.mockReturnValue('window-1')
      mocks.getWindow.mockReturnValue({})
      interactiveEntry.connection = { close: vi.fn(), send: vi.fn(), events: [] }
      ;(interactive as any).handleRuntimeEvent(interactiveEntry, { type: 'background-work-state', active: true })
      interactive.markTurnTerminal('session-1', 'success')
      expect(interactive.getInteractionState('session-1').userResponse).not.toBe('unavailable')
      mocks.getInteractionWindow.mockReturnValue(undefined)
      expect(interactive.getMcpInteractionHost('session-1')).toMatchObject({ windowId: 'window-1' })

      await interactive.closeSession('session-1')
      interactive.beginTurn({ ...baseTurnInput, headless: true })
      const headlessEntry = getEntry(interactive)
      headlessEntry.connection = { close: vi.fn(), send: vi.fn(), events: [] }
      ;(interactive as any).handleRuntimeEvent(headlessEntry, { type: 'background-work-state', active: true })
      interactive.markTurnTerminal('session-1', 'success')
      expect(interactive.getInteractionState('session-1').userResponse).toBe('unavailable')
      expect(interactive.getMcpInteractionHost('session-1')).toBeUndefined()
    })

    it('republishes the membership snapshot as session-scoped status', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-tasks', tasks })

      expect(mocks.cacheSetShared).toHaveBeenCalledWith(BG_KEY, tasks)
    })

    it('replaces the set, so an emptied snapshot clears the last running task', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-tasks', tasks })
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-tasks', tasks: [] })

      expect(mocks.cacheSetShared).toHaveBeenLastCalledWith(BG_KEY, [])
    })

    it('releases background keepalive on a no-wake completion without touching autonomous ownership', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.connection = { close: vi.fn(), send: vi.fn(), events: [] }

      ;(service as any).handleRuntimeEvent(entry, { type: 'background-tasks', tasks })
      service.markTurnTerminal('session-1', 'success')
      expect(service.isSessionBusy('session-1')).toBe(false)

      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
      expect(service.isSessionBusy('session-1')).toBe(false)
      expect(service.isSessionBusyForArchive('session-1')).toBe(true)
      expect(service.inspect('session-1')).toBeDefined()
      expect(entry.runtimeState.execution.kind).not.toBe('autonomous-turn')

      // Presentation remains independent; the explicit keepalive level owns connection lifetime.
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-tasks', tasks: [] })
      expect(service.inspect('session-1')).toBeDefined()

      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: false })
      expect(service.isSessionBusy('session-1')).toBe(false)
      expect(service.isSessionBusyForArchive('session-1')).toBe(false)
      expect(entry.runtimeState.execution.kind).not.toBe('autonomous-turn')
      void service.closeSession('session-1')
      expect(service.inspect('session-1')).toBeUndefined()
    })

    it('stops one task through the connection without touching the turn', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const stopTask = vi.fn().mockResolvedValue(true)
      entry.connection = { stopTask, close: vi.fn(), send: vi.fn(), events: [] }

      await expect(service.stopBackgroundTask('session-1', 'bg-1')).resolves.toBe(true)

      expect(stopTask).toHaveBeenCalledWith('bg-1')
      // The turn is untouched — only the SDK's own task_notification settles the row.
      expect((service as any).liveTurn(entry)).toBe(entry.currentTurn)
    })

    it('reports failure when the session has no live connection', async () => {
      const service = new AgentSessionRuntimeService()
      await expect(service.stopBackgroundTask('session-unknown', 'bg-1')).resolves.toBe(false)
    })

    it('reports failure when the runtime cannot stop tasks', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      getEntry(service).connection = { close: vi.fn(), send: vi.fn(), events: [] }

      await expect(service.stopBackgroundTask('session-1', 'bg-1')).resolves.toBe(false)
    })

    // `task_type` and the row title exist only on `task_started` (SDK-verified); a completion event
    // replacing the cache entry wholesale would strip both, dropping a finished bash task into the
    // subagent bucket with no name.
    it('merges late task events per task instead of letting the completion displace the start', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const cacheStore: Record<string, any> = {}
      mocks.cacheSetShared.mockImplementation((key: string, value: unknown) => {
        cacheStore[key] = value
      })
      mocks.cacheGetShared.mockImplementation((key: string) => cacheStore[key])
      ;(service as any).handleRuntimeEvent(entry, {
        type: 'background-task-event',
        data: {
          event: 'started',
          taskId: 'bg-1',
          status: 'in_progress',
          title: 'Create worktree',
          taskType: 'local_bash'
        }
      })
      ;(service as any).handleRuntimeEvent(entry, {
        type: 'background-task-event',
        data: {
          event: 'notification',
          taskId: 'bg-1',
          status: 'completed',
          summary: 'long prose…',
          outputFile: '/tmp/o'
        }
      })

      const key = 'agent.session.task_events.session-1'
      expect(cacheStore[key]['bg-1']).toMatchObject({
        event: 'notification',
        status: 'completed',
        title: 'Create worktree',
        taskType: 'local_bash',
        summary: 'long prose…'
      })
    })

    describe('terminal task approval retirement', () => {
      it.each([
        ['completed', false],
        ['stopped', false],
        ['error', false],
        ['completed', true]
      ] as const)('retires merged %s evidence only for its owning reply (ambiguous: %s)', async (status, ambiguous) => {
        const { agentSessionMessageService: realMessages } = await vi.importActual<typeof SessionMessageModule>(
          '@data/services/AgentSessionMessageService'
        )
        mocks.replaceMessageParts.mockImplementation(realMessages.replaceMessageParts.bind(realMessages))
        mocks.getSessionMessage.mockImplementation(realMessages.getSessionMessage.bind(realMessages))
        mocks.getStoredMessagePart.mockImplementation(realMessages.getStoredMessagePart.bind(realMessages))
        mocks.getStoredMessageParts.mockImplementation(realMessages.getStoredMessageParts.bind(realMessages))
        mocks.findStoredToolOwners.mockImplementation(realMessages.findStoredToolOwners.bind(realMessages))
        mocks.hasSessionMessage.mockImplementation(realMessages.hasSessionMessage.bind(realMessages))
        dbh.db
          .insert(agentWorkspaceTable)
          .values({ id: 'workspace-1', name: 'Work', type: 'user', path: '/test/work', orderKey: 'a0' })
          .run()
        dbh.db
          .insert(agentSessionTable)
          .values({ id: 'session-1', workspaceId: 'workspace-1', name: 'Session', orderKey: 'a0' })
          .run()
        const context = contexts.reserveBranchTx(dbh.db, {
          sessionId: 'session-1',
          runtimeKind: 'claude-code',
          runtimeMeta: { configDir: '/test/claude' },
          nativeThreadId: 'native-session',
          status: 'active'
        })
        const messageId = realMessages.saveMessage({
          sessionId: 'session-1',
          message: {
            role: 'assistant',
            status: 'pending',
            data: { parts: [] }
          }
        }).id
        const projection = new RootMessageProjection(context.id, { lastPos: 0 })
        const service = new AgentSessionRuntimeService()
        service.beginTurn({ ...baseTurnInput, assistantMessageId: messageId })
        const entry = getEntry(service)
        const connection = { contextId: context.id, close: vi.fn(), send: vi.fn(), events: [] }
        entry.connection = connection
        entry.persistedMessageIds = new Set([messageId])
        entry.rootProjections = new Map([[context.id, projection]])
        projection.accept(
          {
            contextId: context.id,
            messages: [{ id: 'native', role: 'assistant', parts: [{ type: 'text', text: 'Running' }] }],
            live: ['native'],
            removed: [],
            replaces: {}
          },
          messageId
        )
        const manager = new AiStreamManager()
        const execution = {
          anchorMessageId: messageId,
          attemptId: 0,
          sequence: 0,
          buffer: [],
          droppedChunks: 0,
          pendingApprovalToolCallIds: new Set<string>(),
          runtimeTiming: new MessageRuntimeTimingCollector()
        }
        ;(manager as any).activeStreams.set(entry.topicId, {
          status: 'streaming',
          executions: new Map([['p::model', execution]]),
          listeners: new Map([
            [
              'test',
              {
                isAlive: () => true,
                onChunk: (chunk: Parameters<RootMessageProjection['control']>[1]) =>
                  projection.control(messageId, chunk)
              }
            ]
          ]),
          lifecycle: { onApprovalPendingChanged: () => {} }
        })
        for (const toolCallId of ['A', 'B']) {
          manager.onChunk(entry.topicId, 'p::model', {
            type: 'tool-input-available',
            toolCallId,
            toolName: 'Bash',
            input: {}
          })
          manager.onChunk(entry.topicId, 'p::model', {
            type: 'tool-approval-request',
            toolCallId,
            approvalId: toolCallId
          })
        }
        realMessages.replaceMessageParts('session-1', messageId, projection.parts(messageId))
        mocks.retireToolApproval.mockImplementation(((...args: unknown[]) => {
          const forward = (manager as unknown as { retireToolApproval?: (...a: unknown[]) => boolean })
            .retireToolApproval
          return forward ? forward.apply(manager, args) : undefined
        }) as never)
        const store: Record<string, any> = {}
        mocks.cacheSetShared.mockImplementation((key, value) => {
          store[key] = value
        })
        mocks.cacheGetShared.mockImplementation((key) => store[key])
        const send = (data: Record<string, unknown>) =>
          (service as any).handleRuntimeEvent(entry, {
            type: 'background-task-event',
            data: { event: 'notification', taskId: 'bg', ...data }
          })
        const unchanged = () => {
          expect(execution.pendingApprovalToolCallIds).toEqual(new Set(['A', 'B']))
          expect(projection.parts(messageId)).toContainEqual(
            expect.objectContaining({ toolCallId: 'A', state: 'approval-requested' })
          )
        }
        send({ toolUseId: 'A' })
        unchanged()
        send({ status: 'pending', toolUseId: 'A' })
        unchanged()
        send({ status: 'in_progress' })
        unchanged()
        send({ taskId: 'missing', status })
        unchanged()
        send({ status, toolUseId: 'unknown' })
        unchanged()
        ;(service as any).publishBackgroundTaskEvent(
          entry,
          { event: 'notification', taskId: 'bg', status, toolUseId: 'A' },
          { ...connection }
        )
        unchanged()
        send({ status: 'in_progress', toolUseId: 'A' })
        unchanged()
        if (ambiguous) {
          const otherContext = contexts.reserveBranchTx(dbh.db, {
            sessionId: 'session-1',
            runtimeKind: 'claude-code',
            runtimeMeta: { configDir: '/test/claude' }
          })
          const otherMessageId = realMessages.saveMessage({
            sessionId: 'session-1',
            message: {
              role: 'assistant',
              status: 'pending',
              data: { parts: [] }
            }
          }).id
          const other = new RootMessageProjection(otherContext.id, {
            lastPos: realMessages.lastTimelinePosition(otherContext.sessionId)
          })
          other.accept(
            {
              contextId: otherContext.id,
              messages: [{ id: 'other-native', role: 'assistant', parts: [{ type: 'text', text: 'Other' }] }],
              live: ['other-native'],
              removed: [],
              replaces: {}
            },
            otherMessageId
          )
          other.control(otherMessageId, {
            type: 'tool-input-available',
            toolCallId: 'A',
            toolName: 'Bash',
            input: {}
          })
          other.control(otherMessageId, {
            type: 'tool-approval-request',
            toolCallId: 'A',
            approvalId: 'other-A'
          })
          entry.rootProjections.set(otherContext.id, other)
          send({ status })
          unchanged()
          expect(other.parts(otherMessageId)).toContainEqual(
            expect.objectContaining({ toolCallId: 'A', state: 'approval-requested' })
          )
          expect(realMessages.getSessionMessage('session-1', messageId).data.parts).toContainEqual(
            expect.objectContaining({ toolCallId: 'A', state: 'approval-requested' })
          )
          return
        }
        send({ status })
        const persisted = realMessages.getSessionMessage('session-1', messageId).data.parts!
        const retired = persisted.find((part) => 'toolCallId' in part && part.toolCallId === 'A')
        expect(retired).toMatchObject({ state: 'input-available' })
        expect((retired as any).approval).toBeUndefined()
        expect(persisted).toContainEqual(
          expect.objectContaining({ toolCallId: 'B', state: 'approval-requested', approval: { id: 'B' } })
        )
        expect(execution.pendingApprovalToolCallIds).toEqual(new Set(['B']))
        expect(projection.parts(messageId)).toContainEqual(
          expect.objectContaining({ toolCallId: 'A', state: 'input-available' })
        )
        expect(projection.parts(messageId)).toContainEqual(
          expect.objectContaining({ toolCallId: 'B', state: 'approval-requested', approval: { id: 'B' } })
        )
        projection.control(messageId, {
          type: 'tool-approval-request',
          toolCallId: 'A',
          approvalId: 'A-new'
        })
        manager.onChunk(entry.topicId, 'p::model', {
          type: 'tool-approval-request',
          toolCallId: 'A',
          approvalId: 'A-new'
        })
        send({ status })
        expect(execution.pendingApprovalToolCallIds).toEqual(new Set(['B']))
        expect(realMessages.getSessionMessage('session-1', messageId).data.parts).toContainEqual(
          expect.objectContaining({ toolCallId: 'A', state: 'input-available' })
        )
        expect(
          (
            realMessages
              .getSessionMessage('session-1', messageId)
              .data.parts!.find((part) => 'toolCallId' in part && part.toolCallId === 'A') as any
          ).approval
        ).toBeUndefined()
        ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
        service.markTurnTerminal('session-1', 'success')
        projection.accept(
          {
            contextId: context.id,
            messages: [{ id: 'latest-native', role: 'assistant', parts: [{ type: 'text', text: 'Latest reply' }] }],
            live: ['latest-native'],
            removed: [],
            replaces: {}
          },
          'latest-reply'
        )
        expect(projection.lastMessageId).toBe('latest-reply')
        ;(service as any).handleRuntimeEvent(entry, {
          type: 'autonomous-turn-state',
          state: 'started',
          origin: { kind: 'background-work' },
          sourceToolCallIds: ['B']
        })
        expect(entry.currentTurn.runId).toBe(messageId)
      })
    })

    it('drops the level when the session closes, since it is scoped to the CLI process', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-tasks', tasks })

      await service.closeSession('session-1')

      expect(mocks.cacheDeleteShared).toHaveBeenCalledWith(BG_KEY)
    })

    it('ignores task-state resets from a stale connection', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const currentConnection = { close: vi.fn(), send: vi.fn(), events: [] }
      const staleConnection = { close: vi.fn(), send: vi.fn(), events: [] }
      entry.connection = currentConnection
      const contextTurn = entry.currentTurn
      entry.runtimeState.background = { kind: 'active', responder: 'interactive' }
      entry.runtimeState.execution = {
        kind: 'autonomous-turn',
        contextTurn,
        ownership: 'active',
        reply: { buffer: [], delivery: { kind: 'unopened' }, terminal: { status: 'success' } }
      }
      mocks.cacheSetShared.mockClear()

      ;(service as any).resetConnectionRuntimeState(entry, staleConnection)

      expect(entry.runtimeState.background).toEqual({ kind: 'active', responder: 'interactive' })
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        ownership: 'active',
        reply: { terminal: { status: 'success' } }
      })
      expect(mocks.cacheSetShared).not.toHaveBeenCalled()
    })
  })

  // A runtime may generate content without a host-admitted prompt. It still needs a transcript turn,
  // but nothing may be sent back to the runtime because the generation is already running.
  describe('receive-only turn', () => {
    it('queues a follow-up until an autonomous receive-only turn finishes and persists', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const submitSteer = vi.fn<Steer>(steering().steer.submit)
      entry.connection = {
        send: vi.fn(),
        close: vi.fn(),
        events: [],
        contextId: 'test-context',
        threadInput: steering(submitSteer),
        reconcile: vi.fn().mockResolvedValue('current'),
        refreshTraceContext: vi.fn()
      }
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
      service.markTurnTerminal('session-1', 'success')
      mocks.startRuntimeTurn.mockClear()

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'autonomous-turn-state',
        state: 'started',
        origin: { kind: 'goal-round', round: 1 }
      })
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1))

      const receiveOnlyTurn = entry.currentTurn
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: receiveOnlyTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        reply: { turn: receiveOnlyTurn, delivery: { kind: 'open' } }
      })

      service.enqueueUserMessage('session-1', userMessage('user-2'))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(submitSteer).not.toHaveBeenCalled()
      expect(entry.runtimeState.queue.map((pendingTurn: any) => pendingTurn.message.id)).toEqual(['user-2'])
      expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1)

      ;(service as any).handleRuntimeEvent(entry, { type: 'autonomous-turn-state', state: 'finished' })
      ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })
      await expect(reader.read()).resolves.toMatchObject({ done: true })
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        reply: { turn: receiveOnlyTurn, delivery: { kind: 'awaiting-persistence' } }
      })
      expect(entry.runtimeState.queue.map((pendingTurn: any) => pendingTurn.message.id)).toEqual(['user-2'])
      expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1)

      const receiveOnlyRuntimeInput = mocks.startRuntimeTurn.mock.calls[0][0]
      expect(receiveOnlyRuntimeInput.taskIds).toEqual([])
      void terminalListener(receiveOnlyRuntimeInput).onDone({ status: 'success', isTopicDone: true })
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(2))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(2)
      expect(entry.currentTurn.userMessage.id).toBe('user-2')
      expect(mocks.startRuntimeTurn.mock.calls[1][0].taskIds).toEqual(['user-2'])
      expect(entry.runtimeState.queue).toEqual([])
      void service.closeSession('session-1')
    })

    it('publishes the runtime’s origin for the receive-only assistant message', async () => {
      // The turn has no user message; the origin is the transcript's only explanation for it.
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      entry.connection = {
        send: vi.fn(),
        close: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current'),
        refreshTraceContext: vi.fn()
      }
      service.markTurnTerminal('session-1', 'success')
      mocks.cacheSetShared.mockClear()

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'autonomous-turn-state',
        state: 'started',
        origin: { kind: 'goal-round', round: 2 }
      })
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalled())

      expect(mocks.cacheSetShared).toHaveBeenCalledWith(
        `agent.session.turn_origin.session-1.${entry.currentTurn.runId}`,
        { kind: 'goal-round', round: 2 }
      )
      void service.closeSession('session-1')
    })

    it.each(['before-persistence', 'before-reopen', 'after-reopen'] as const)(
      'settles a deferred reply that finishes %s without re-sending',
      async (finished) => {
        // The runtime accepted the prompt, then started an autonomous turn first. The round must open its own
        // receive-only turn (not stream into the prompt's), and the prompt's reply — which can start
        // before the renderer reattaches — must reach the resumed host turn.
        const service = new AgentSessionRuntimeService()
        service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
        const entry = getEntry(service)
        const send = vi.fn()
        entry.connection = {
          send,
          close: vi.fn(),
          events: [],
          reconcile: vi.fn().mockResolvedValue('current'),
          refreshTraceContext: vi.fn()
        }
        const hostTurn = entry.currentTurn
        entry.runtimeState.execution.reply.delivery = { kind: 'open' }
        entry.runtimeState.execution.reply.admission = 'admitted'
        mocks.startRuntimeTurn.mockClear()

        ;(service as any).handleRuntimeEvent(entry, {
          type: 'autonomous-turn-state',
          state: 'started',
          origin: { kind: 'goal-round', round: 1 }
        })
        expect(entry.runtimeState.execution).toMatchObject({
          kind: 'autonomous-turn',
          deferred: { turn: hostTurn, admission: 'admitted' }
        })
        expect(mocks.suspendUnadmittedRuntimeTurn).toHaveBeenCalledWith('agent-session:session-1')
        await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1))
        const receiveOnlyTurn = entry.currentTurn
        expect(receiveOnlyTurn).not.toBe(hostTurn)
        const reader = openChunkStream(service, {
          sessionId: 'session-1',
          turnId: receiveOnlyTurn.turnId,
          signal: new AbortController().signal
        }).getReader()
        await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })

        ;(service as any).handleRuntimeEvent(entry, { type: 'autonomous-turn-state', state: 'finished' })
        ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })
        await expect(reader.read()).resolves.toMatchObject({ done: true })
        // The prompt's answer arrives while the round is still awaiting persistence.
        ;(service as any).handleRuntimeEvent(entry, turnUsage(3))
        if (finished === 'before-persistence') (service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })
        void terminalListener(mocks.startRuntimeTurn.mock.calls[0][0]).onDone({ status: 'success', isTopicDone: true })
        await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(2))

        expect(entry.runtimeState.execution).toMatchObject({
          kind: 'turn',
          reply: {
            turn: hostTurn,
            admission: 'admitted',
            buffer: [{ type: 'message-metadata', messageMetadata: { totalTokens: 3 } }]
          }
        })
        if (finished === 'before-reopen') (service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })
        const hostReader = openChunkStream(service, {
          sessionId: 'session-1',
          turnId: hostTurn.turnId,
          signal: new AbortController().signal
        }).getReader()
        await expect(hostReader.read()).resolves.toMatchObject({ value: { type: 'start' } })
        await expect(hostReader.read()).resolves.toMatchObject({
          value: { type: 'message-metadata', messageMetadata: { totalTokens: 3 } }
        })
        if (finished === 'after-reopen') (service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })
        expect(entry.runtimeState.execution).toMatchObject({ reply: { delivery: { kind: 'awaiting-persistence' } } })
        await expect(hostReader.read()).resolves.toMatchObject({ done: true })
        expect(send).not.toHaveBeenCalled()
        void service.closeSession('session-1')
      }
    )

    it('keeps an admitted turn approval pending until its stream reopens', async () => {
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      entry.runtimeState.execution.reply.admission = 'admitted'
      const send = vi.fn()
      entry.connection = { send, close: vi.fn(), events: [] }
      const decisions: unknown[] = []
      toolApprovalRegistry.register({
        approvalId: 'deferred-approval',
        sessionId: 'session-1',
        toolCallId: 'deferred-call',
        toolName: 'Bash',
        originalInput: { command: 'pwd' },
        presentation: 'stream',
        resolve: (decision) => decisions.push(decision)
      })
      ;(service as any).handleRuntimeEvent(entry, {
        type: 'tool-input-available',
        toolCallId: 'deferred-call',
        toolName: 'Bash',
        input: { command: 'pwd' }
      })
      ;(service as any).handleRuntimeEvent(entry, {
        type: 'tool-approval-request',
        request: {
          approvalId: 'deferred-approval',
          toolCallId: 'deferred-call',
          toolName: 'Bash',
          input: { command: 'pwd' },
          presentation: 'stream'
        }
      })
      expect(decisions).toEqual([])
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' } })
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'tool-input-available', toolCallId: 'deferred-call' }
      })
      await expect(reader.read()).resolves.toMatchObject({
        value: {
          type: 'tool-approval-request',
          approvalId: 'deferred-approval',
          toolCallId: 'deferred-call'
        }
      })
      toolApprovalRegistry.dispatch('deferred-approval', { approved: true })
      expect(decisions).toEqual([expect.objectContaining({ approved: true })])
      expect(send).not.toHaveBeenCalled()
      await service.closeSession('session-1')
    })

    it('keeps a receive-only wake interactive when the background work started from an interactive turn', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({
        ...baseTurnInput,
        userMessage: userMessage('user-1', ['kb-1']),
        messageSnapshot: {
          id: 'agent-1',
          name: 'Original Agent',
          emoji: '🧠',
          model: { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', provider: 'claude-code' }
        }
      })
      const entry = getEntry(service)
      const send = vi.fn()
      const refreshTraceContext = vi.fn()
      entry.connection = {
        send,
        close: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current'),
        refreshTraceContext
      }
      ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
      service.markTurnTerminal('session-1', 'success')
      mocks.startRuntimeTurn.mockClear()

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'autonomous-turn-state',
        state: 'started',
        origin: { kind: 'goal-round', round: 1 }
      })
      // Chunks stream while the wake turn's stream is not open yet — buffered, not dropped.
      ;(service as any).handleRuntimeEvent(entry, turnUsage(4))
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        reply: { buffer: [expect.anything()] }
      })

      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1)
      const wakeTurn = entry.currentTurn
      expect(wakeTurn).toMatchObject({ headless: false, knowledgeBaseIds: ['kb-1'] })
      entry.messageSnapshot.name = 'Renamed after wake'
      expect(service.getActiveUsageContext('session-1')).toMatchObject({
        agentSessionId: 'session-1',
        assistantMessageId: wakeTurn.runId,
        source: { type: 'agent', id: 'agent-1', name: 'Original Agent', icon: '🧠' }
      })
      expect(entry.runtimeState.execution).toMatchObject({ kind: 'autonomous-turn', reply: { turn: wakeTurn } })
      expect(refreshTraceContext).toHaveBeenCalledWith(
        expect.objectContaining({
          traceId: 'a'.repeat(32),
          sessionId: 'session-1',
          turnId: wakeTurn.turnId
        })
      )
      expect(refreshTraceContext.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.startRuntimeTurn.mock.invocationCallOrder[0]
      )

      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: wakeTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'message-metadata', messageMetadata: { totalTokens: 4 } },
        done: false
      })
      // Receive-only: the generation is the SDK's own, so nothing goes to the CLI.
      expect(send).not.toHaveBeenCalled()

      void service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it.each([undefined, true])(
      'keeps a receive-only wake headless without inheriting task authority (%s)',
      async (autoApproveHeadlessTools) => {
        const service = new AgentSessionRuntimeService()
        service.beginTurn({ ...baseTurnInput, headless: true, autoApproveHeadlessTools })
        const entry = getEntry(service)
        const active = {
          currentTurn: 'headless',
          userResponse: 'unavailable',
          ...(autoApproveHeadlessTools ? { autoApproveHeadlessTools } : {})
        }
        expect(service.getInteractionState('session-1')).toEqual(active)
        ;(service as any).handleRuntimeEvent(entry, { type: 'background-work-state', active: true })
        expect(service.getInteractionState('session-1')).toEqual(active)
        service.markTurnTerminal('session-1', 'success')
        expect(service.getInteractionState('session-1')).not.toHaveProperty('autoApproveHeadlessTools')
        ;(service as any).handleRuntimeEvent(entry, {
          type: 'autonomous-turn-state',
          state: 'started',
          origin: { kind: 'goal-round', round: 1 }
        })
        await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1))
        expect(service.getInteractionState('session-1')).toEqual({
          currentTurn: 'headless',
          userResponse: 'unavailable'
        })
        expect(entry.currentTurn).toMatchObject({ headless: true })
        expect(entry.runtimeState.execution).toMatchObject({
          kind: 'autonomous-turn',
          reply: { turn: entry.currentTurn }
        })
        void service.closeSession('session-1')
      }
    )

    it('replays an autonomous terminal that arrives before the receive-only turn is created', async () => {
      const service = new AgentSessionRuntimeService()
      const deferredTurn = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const suspended = createDeferred<void>()
      entry.connection = {
        send: vi.fn(),
        close: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current'),
        refreshTraceContext: vi.fn()
      }
      mocks.suspendUnadmittedRuntimeTurn.mockReturnValueOnce(suspended.promise)
      mocks.startRuntimeTurn.mockClear()

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'autonomous-turn-state',
        state: 'started',
        origin: { kind: 'goal-round', round: 1 }
      })
      ;(service as any).handleRuntimeEvent(entry, turnUsage(5))
      ;(service as any).handleRuntimeEvent(entry, { type: 'autonomous-turn-state', state: 'finished' })
      ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })

      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        ownership: 'released',
        reply: { terminal: { status: 'success' } }
      })
      expect('turn' in entry.runtimeState.execution).toBe(false)
      expect(mocks.startRuntimeTurn).not.toHaveBeenCalled()

      suspended.resolve()
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1))

      const receiveOnlyTurn = entry.currentTurn
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: receiveOnlyTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'message-metadata', messageMetadata: { totalTokens: 5 } },
        done: false
      })
      await expect(reader.read()).resolves.toMatchObject({ done: true })

      terminalListener(mocks.startRuntimeTurn.mock.calls[0][0]).onDone()
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(2))
      expect(entry.currentTurn.turnId).toBe(deferredTurn.turnId)

      void service.closeSession('session-1')
    })

    it('does not start a receive-only stream after the session closes during trace refresh', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      service.markTurnTerminal('session-1', 'success')
      const entry = getEntry(service)
      const refreshed = createDeferred<void>()
      const connection = {
        send: vi.fn(),
        close: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current'),
        refreshTraceContext: vi.fn(() => refreshed.promise)
      }
      entry.connection = connection
      mocks.startRuntimeTurn.mockClear()

      ;(service as any).handleRuntimeEvent(
        entry,
        { type: 'autonomous-turn-state', state: 'started', origin: { kind: 'goal-round', round: 1 } },
        connection
      )
      await vi.waitFor(() =>
        expect(entry.runtimeState.execution).toMatchObject({
          kind: 'autonomous-turn',
          reply: { turn: expect.anything() }
        })
      )

      void service.closeSession('session-1')
      refreshed.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(service.inspect('session-1')).toBeUndefined()
      expect(connection.close).toHaveBeenCalledOnce()
      expect(mocks.startRuntimeTurn).not.toHaveBeenCalled()
    })

    it('latches completion after the receive-only turn exists but before its controller is installed', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      service.markTurnTerminal('session-1', 'success')
      const entry = getEntry(service)
      entry.connection = {
        send: vi.fn(),
        close: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current')
      }
      mocks.startRuntimeTurn.mockClear()

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'autonomous-turn-state',
        state: 'started',
        origin: { kind: 'goal-round', round: 1 }
      })
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1))

      const receiveOnlyTurn = entry.currentTurn
      expect(entry.runtimeState.execution).toMatchObject({ kind: 'autonomous-turn', reply: { turn: receiveOnlyTurn } })
      expect(receiveOnlyTurn.controller).toBeUndefined()

      // Adapter result ordering: ownership release precedes the driver's turn-complete event.
      ;(service as any).handleRuntimeEvent(entry, { type: 'autonomous-turn-state', state: 'finished' })
      ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })

      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        reply: { terminal: { status: 'success' } }
      })

      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: receiveOnlyTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await expect(reader.read()).resolves.toMatchObject({ done: true })
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        reply: { delivery: { kind: 'awaiting-persistence' } }
      })
      expect(receiveOnlyTurn.controller).toBeUndefined()
      terminalListener(mocks.startRuntimeTurn.mock.calls[0][0]).onDone({
        status: 'success',
        isTopicDone: true
      })
      expect(entry.runtimeState.execution.kind).not.toBe('autonomous-turn')

      void service.closeSession('session-1')
    })

    it('surfaces an early receive-only error and restores the deferred turn after connection loss', async () => {
      const service = new AgentSessionRuntimeService()
      const deferredTurn = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const connection = {
        send: vi.fn(),
        close: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current'),
        refreshTraceContext: vi.fn()
      }
      entry.connection = connection
      mocks.startRuntimeTurn.mockClear()

      ;(service as any).handleRuntimeEvent(
        entry,
        { type: 'autonomous-turn-state', state: 'started', origin: { kind: 'goal-round', round: 1 } },
        connection
      )
      ;(service as any).handleRuntimeEvent(entry, turnUsage(7), connection)
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1))

      const receiveOnlyTurn = entry.currentTurn
      expect(entry.runtimeState.execution).toMatchObject({ kind: 'autonomous-turn', reply: { turn: receiveOnlyTurn } })
      expect(receiveOnlyTurn.controller).toBeUndefined()
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        reply: { buffer: [expect.anything()] }
      })

      const runtimeError = new Error('background wake failed')
      ;(service as any).handleRuntimeEvent(entry, { type: 'error', error: runtimeError }, connection)

      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        reply: { terminal: { status: 'error', error: runtimeError } }
      })

      // Model the connection-loop finalizer: connection-local ownership is released, but the pending
      // stream outcome must survive until openTurnStream installs the receive-only controller.
      ;(service as any).resetConnectionRuntimeState(entry, connection)
      entry.connection = undefined
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        ownership: 'released',
        reply: { terminal: { status: 'error', error: runtimeError } }
      })

      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: receiveOnlyTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' } })
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'message-metadata', messageMetadata: { totalTokens: 7 } }
      })
      await expect(reader.read()).rejects.toBe(runtimeError)
      expect(entry.runtimeState.execution).toMatchObject({
        kind: 'autonomous-turn',
        reply: { delivery: { kind: 'awaiting-persistence' } }
      })
      expect(receiveOnlyTurn.controller).toBeUndefined()
      const receiveOnlyRuntimeInput = mocks.startRuntimeTurn.mock.calls[0][0]
      terminalListener(receiveOnlyRuntimeInput).onError({
        status: 'error',
        isTopicDone: true,
        error: { name: 'Error', message: runtimeError.message }
      })
      expect(entry.runtimeState.execution).toMatchObject({ kind: 'turn', reply: { turn: entry.currentTurn } })
      expect(entry.currentTurn.turnId).toBe(deferredTurn.turnId)
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(2))

      // A duplicate terminal from the old stream must not terminalize the resumed turn.
      terminalListener(receiveOnlyRuntimeInput).onError({
        status: 'error',
        isTopicDone: true,
        error: { name: 'Error', message: runtimeError.message }
      })

      expect(entry.currentTurn.turnId).toBe(deferredTurn.turnId)
      expect(entry.runtimeState.execution).toMatchObject({ kind: 'turn', reply: { turn: entry.currentTurn } })

      void service.closeSession('session-1')
    })

    it('lets a receive-only generation finish before admitting a user turn that was still reconciling', async () => {
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const reconcile = createDeferred<'current'>()
      const send = vi.fn()
      const connection = {
        send,
        close: vi.fn(),
        events: [],
        reconcile: vi.fn(() => reconcile.promise)
      }
      entry.connection = connection

      const originalReader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(originalReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.reconcile).toHaveBeenCalledTimes(1))

      ;(service as any).handleRuntimeEvent(
        entry,
        { type: 'autonomous-turn-state', state: 'started', origin: { kind: 'goal-round', round: 1 } },
        connection
      )
      ;(service as any).handleRuntimeEvent(entry, turnUsage(7), connection)
      ;(service as any).handleRuntimeEvent(entry, { type: 'autonomous-turn-state', state: 'finished' }, connection)
      ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' }, connection)

      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1))
      const wakeTurn = entry.currentTurn
      expect(entry.runtimeState.execution).toMatchObject({ kind: 'autonomous-turn', reply: { turn: wakeTurn } })

      const wakeReader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: wakeTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(wakeReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await expect(wakeReader.read()).resolves.toMatchObject({
        value: { type: 'message-metadata', messageMetadata: { totalTokens: 7 } },
        done: false
      })
      await expect(wakeReader.read()).resolves.toMatchObject({ done: true })
      expect(send).not.toHaveBeenCalled()

      const wakeRuntimeInput = mocks.startRuntimeTurn.mock.calls[0][0]
      wakeRuntimeInput.listeners.find((listener: any) => listener.id === 'agent-runtime:session-1').onDone()
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(2))

      const deferredTurn = entry.currentTurn
      expect(deferredTurn.turnId).toBe(handle.turnId)
      const resumedReader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: deferredTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(resumedReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      expect(send).not.toHaveBeenCalled()

      reconcile.resolve('current')
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith({ message: userMessage('user-1'), systemReminder: false })
      )
      expect(mocks.suspendUnadmittedRuntimeTurn).toHaveBeenCalledWith('agent-session:session-1')

      void service.closeSession('session-1')
      await originalReader.cancel().catch(() => undefined)
      await resumedReader.cancel().catch(() => undefined)
    })

    it('drains multiple follow-ups in FIFO order after an autonomous wake and its deferred turn', async () => {
      const service = new AgentSessionRuntimeService()
      const deferredTurn = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      entry.connection = {
        send: vi.fn(),
        close: vi.fn(),
        events: [],
        reconcile: vi.fn().mockResolvedValue('current'),
        refreshTraceContext: vi.fn()
      }
      mocks.startRuntimeTurn.mockClear()

      ;(service as any).handleRuntimeEvent(entry, {
        type: 'autonomous-turn-state',
        state: 'started',
        origin: { kind: 'goal-round', round: 1 }
      })
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(1))
      const receiveOnlyTurn = entry.currentTurn

      service.enqueueUserMessage('session-1', userMessage('user-2'))
      service.enqueueUserMessage('session-1', userMessage('user-3'))
      expect(entry.runtimeState.queue.map((pendingTurn: any) => pendingTurn.message.id)).toEqual(['user-2', 'user-3'])

      ;(service as any).handleRuntimeEvent(entry, { type: 'autonomous-turn-state', state: 'finished' })
      ;(service as any).handleRuntimeEvent(entry, { type: 'turn-complete' })
      const receiveOnlyReader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: receiveOnlyTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(receiveOnlyReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await expect(receiveOnlyReader.read()).resolves.toMatchObject({ done: true })

      terminalListener(mocks.startRuntimeTurn.mock.calls[0][0]).onDone()
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(2))
      expect(entry.currentTurn.turnId).toBe(deferredTurn.turnId)
      expect(entry.runtimeState.queue.map((pendingTurn: any) => pendingTurn.message.id)).toEqual(['user-2', 'user-3'])

      terminalListener(mocks.startRuntimeTurn.mock.calls[1][0]).onDone()
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(3))
      expect(entry.currentTurn.userMessage.id).toBe('user-2')
      expect(entry.runtimeState.queue.map((pendingTurn: any) => pendingTurn.message.id)).toEqual(['user-3'])

      terminalListener(mocks.startRuntimeTurn.mock.calls[2][0]).onDone()
      await vi.waitFor(() => expect(mocks.startRuntimeTurn).toHaveBeenCalledTimes(4))
      expect(entry.currentTurn.userMessage.id).toBe('user-3')
      expect(entry.runtimeState.queue).toEqual([])

      void service.closeSession('session-1')
    })
  })

  it('clears the runtime and closes the connection on closeSession', async () => {
    const service = new AgentSessionRuntimeService()
    const onIdle = vi.fn()
    service.onRuntimeIdle(onIdle)
    service.beginTurn(baseTurnInput)
    const connection = { close: vi.fn(), send: vi.fn(), events: [], reconcile: vi.fn().mockResolvedValue('current') }
    const entry = getEntry(service)
    entry.connection = connection
    entry.connectionLoop = Promise.resolve()
    entry.runtimeState.launch = { kind: 'scheduled', target: { kind: 'queued-turn' } }

    await service.closeSession('session-1')

    expect(connection.close).toHaveBeenCalled()
    expect(entry.connection).toBeUndefined()
    expect(entry.connectionLoop).toBeUndefined()
    expect(entry.currentTurn).toBeUndefined()
    expect(entry.runtimeState.launch).toEqual({ kind: 'idle' })
    expect(service.inspect('session-1')).toBeUndefined()
    expect(onIdle).toHaveBeenCalledWith({ sessionId: 'session-1' })

    onIdle.mockClear()
    service.markTurnTerminal('session-1', 'success')
    expect(onIdle).toHaveBeenCalledWith({ sessionId: 'session-1' })
  })

  it('waits for pending warm preparation even when runtime maps are empty', async () => {
    const service = new AgentSessionRuntimeService()
    const prepared = createDeferred<void>()
    mocks.closeWarmSession.mockReturnValueOnce(prepared.promise)
    let closed = false
    const closing = service.closeSessionForArchive('session-1').then(() => {
      closed = true
    })
    await vi.waitFor(() => expect(mocks.closeWarmSession).toHaveBeenCalledWith('session-1'))
    expect(closed).toBe(false)
    prepared.resolve()
    await closing
    expect(closed).toBe(true)
  })

  it('blocks archiving after native close failure even after the runtime entry disappears', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const connection = { close: vi.fn().mockRejectedValue(new Error('still running')), send: vi.fn(), events: [] }
    getEntry(service).connection = connection

    await service.closeSession('session-1')
    expect(service.inspect('session-1')).toBeUndefined()
    await expect(service.closeSessionForArchive('session-1')).rejects.toThrow()
    await expect(service.closeSessionForArchive('session-1')).rejects.toThrow()

    connection.close.mockResolvedValue(undefined)
    await expect(service.closeSessionForArchive('session-1')).resolves.toBeUndefined()
  })

  it('keeps timed-out native shutdown unsafe until shutdown is positively confirmed', async () => {
    vi.useFakeTimers()
    try {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const nativeClose = createDeferred<void>()
      getEntry(service).connection = { close: () => nativeClose.promise, send: vi.fn(), events: [] }

      const closing = service.closeSession('session-1')
      await vi.advanceTimersByTimeAsync(20_000)
      await closing
      expect(service.inspect('session-1')).toBeUndefined()
      const archiveClose = expect(service.closeSessionForArchive('session-1')).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(20_000)
      await archiveClose
      const retry = expect(service.closeSessionForArchive('session-1')).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(20_000)
      await retry

      nativeClose.resolve()
      await expect(service.closeSessionForArchive('session-1')).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
  it('keeps every timed-out predecessor unsafe when a later connection finishes closing', async () => {
    vi.useFakeTimers()
    try {
      const service = new AgentSessionRuntimeService()
      const firstClose = createDeferred<void>()
      const secondClose = createDeferred<void>()
      service.beginTurn(baseTurnInput)
      getEntry(service).connection = { close: () => firstClose.promise, send: vi.fn(), events: [] }
      const closingFirst = (service as any).closeRuntimeConnection(getEntry(service).connection, 'session-1')
      await vi.advanceTimersByTimeAsync(20_000)
      await closingFirst

      getEntry(service).connection = { close: () => secondClose.promise, send: vi.fn(), events: [] }
      const closingSecond = service.closeSession('session-1')
      await vi.advanceTimersByTimeAsync(20_000)
      await closingSecond
      secondClose.resolve()
      await vi.advanceTimersByTimeAsync(0)

      const blocked = expect(service.closeSessionForArchive('session-1')).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(20_000)
      await blocked
      firstClose.resolve()
      await expect(service.closeSessionForArchive('session-1')).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for every graceful connection close before service stop resolves', async () => {
    vi.useFakeTimers()
    try {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      service.beginTurn({
        ...baseTurnInput,
        sessionId: 'session-2',
        topicId: 'agent-session:session-2',
        assistantMessageId: 'assistant-2'
      })
      const firstClose = createDeferred<void>()
      const secondClose = createDeferred<void>()
      const firstConnection = { close: vi.fn(() => firstClose.promise), send: vi.fn(), events: [] }
      const secondConnection = { close: vi.fn(() => secondClose.promise), send: vi.fn(), events: [] }
      getEntry(service).connection = firstConnection
      const secondEntry = (service as any).entries.get('session-2')
      secondEntry.runtimeState.connection = { kind: 'connected', connection: secondConnection, occupancy: {} }

      const stopping = service._doStop()
      let settled = false
      void stopping.then(() => {
        settled = true
      })
      await Promise.resolve()

      await vi.waitFor(() => expect(firstConnection.close).toHaveBeenCalledOnce())
      expect(secondConnection.close).toHaveBeenCalledOnce()
      expect(settled).toBe(false)

      firstClose.resolve()
      await Promise.resolve()
      expect(settled).toBe(false)

      secondClose.resolve()
      await expect(stopping).resolves.toBeUndefined()
      expect(service.inspect('session-1')).toBeUndefined()
      expect(service.inspect('session-2')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for the same in-flight connection close when closeSession is called again', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const connectionClose = createDeferred<void>()
    const connection = { close: vi.fn(() => connectionClose.promise), send: vi.fn(), events: [] }
    getEntry(service).connection = connection

    const firstClose = service.closeSession('session-1')
    const repeatedClose = service.closeSession('session-1')
    let repeatedCloseSettled = false
    void repeatedClose.then(() => {
      repeatedCloseSettled = true
    })
    await Promise.resolve()

    expect(repeatedCloseSettled).toBe(false)

    connectionClose.resolve()
    await expect(Promise.all([firstClose, repeatedClose])).resolves.toBeDefined()
    expect(connection.close).toHaveBeenCalledOnce()
  })

  it('lists resume tokens from active and warm-idle entries without duplicates', () => {
    const service = new AgentSessionRuntimeService()
    const idleHandle = service.beginTurn(baseTurnInput)
    getEntry(service).lastResumeToken = 'resume-idle'
    void terminalListener(idleHandle).onDone({ status: 'success', isTopicDone: true })

    service.beginTurn({
      ...baseTurnInput,
      sessionId: 'session-2',
      topicId: 'agent-session:session-2',
      assistantMessageId: 'assistant-2'
    })
    ;(service as any).entries.get('session-2').lastResumeToken = 'resume-active'
    service.beginTurn({
      ...baseTurnInput,
      sessionId: 'session-3',
      topicId: 'agent-session:session-3',
      assistantMessageId: 'assistant-3'
    })
    ;(service as any).entries.get('session-3').lastResumeToken = 'resume-idle'

    expect(service.listClaimedResumeTokens()).toEqual(new Set(['resume-idle', 'resume-active']))
  })

  it('returns a fresh claimed-resume-token snapshot', () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    getEntry(service).lastResumeToken = 'resume-1'

    const snapshot = service.listClaimedResumeTokens()
    ;(snapshot as Set<string>).clear()

    expect(service.listClaimedResumeTokens()).toEqual(new Set(['resume-1']))
  })

  it('keeps a closing resume token claimed only until its close barrier settles', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const connectionClose = createDeferred<void>()
    const connection = { close: vi.fn(() => connectionClose.promise), send: vi.fn(), events: [] }
    const entry = getEntry(service)
    entry.lastResumeToken = 'resume-closing'
    entry.connection = connection

    const closing = service.closeSession('session-1')

    expect(service.listClaimedResumeTokens()).toEqual(new Set(['resume-closing']))

    connectionClose.resolve()
    await closing

    expect(service.listClaimedResumeTokens()).toEqual(new Set())
  })

  it('keeps a resume token claimed after the close deadline until native teardown completes', async () => {
    vi.useFakeTimers()
    try {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const teardown = createDeferred<void>()
      const entry = getEntry(service)
      entry.lastResumeToken = 'resume-timeout'
      entry.connection = { close: () => teardown.promise, send: vi.fn(), events: [] }

      const closing = service.closeSession('session-1')
      await vi.advanceTimersByTimeAsync(20_001)
      await closing

      expect(service.listClaimedResumeTokens()).toEqual(new Set(['resume-timeout']))
      expect(service.hasBusySessions()).toBe(true)

      teardown.resolve()
      await vi.advanceTimersByTimeAsync(0)

      expect(service.listClaimedResumeTokens()).toEqual(new Set())
      expect((service as any).failedClosures.has('session-1')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for a pending connection attempt when synchronous close cleanup falls back', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const connectionAttempt = createDeferred<void>()
    ;(service as any).connectionAttempts.set((service as any).entries.get('session-1'), {
      promise: connectionAttempt.promise
    })
    mocks.cacheDeleteShared.mockImplementationOnce(() => {
      throw new Error('cache cleanup failed')
    })

    let settled = false
    const closing = service.closeSession('session-1').then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(settled).toBe(false)

    connectionAttempt.resolve()
    await expect(closing).resolves.toBeUndefined()
  })

  it('releases the session when a pending connection attempt fails during close', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const connectionAttempt = createDeferred<boolean>()
    ;(service as any).connectionAttempts.set((service as any).entries.get('session-1'), {
      promise: connectionAttempt.promise
    })

    const closing = service.closeSession('session-1')
    connectionAttempt.reject(new Error('spawn failed'))

    await expect(closing).resolves.toBeUndefined()
    expect(service.isSessionBusy('session-1')).toBe(false)
    expect(() => service.beginTurn({ ...baseTurnInput, assistantMessageId: 'assistant-2' })).not.toThrow()
  })

  it('rejects new input until the closing reply releases its owner', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const gate = createDeferred<void>()
    getEntry(service).connection = { close: () => gate.promise, send: vi.fn(), events: [] }
    const closing = service.closeSession('session-1')
    expect(() => service.beginTurn({ ...baseTurnInput, assistantMessageId: 'assistant-2' })).toThrow('busy')
    expect(() => service.enqueueUserMessage('session-1', userMessage('user-2'))).toThrow('busy')
    expect(service.hasBusySessions()).toBe(true)
    gate.resolve()
    await closing
    expect(() => service.beginTurn({ ...baseTurnInput, assistantMessageId: 'assistant-2' })).not.toThrow()
    await service.closeSession('session-1')
  })

  it('publishes the closing session to the edit gate until the teardown settles', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const closed = createDeferred<void>()
    getEntry(service).connection = { close: vi.fn(() => closed.promise), send: vi.fn(), events: [] }

    const closing = service.closeSession('session-1')

    expect(mocks.cacheSetShared).toHaveBeenCalledWith(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), {
      busy: true,
      reason: 'closing'
    })
    expect(() => service.assertSessionEditable('session-1')).toThrow('busy')

    closed.resolve()
    await closing

    expect(mocks.cacheDeleteShared).toHaveBeenCalledWith(AGENT_SESSION_READINESS_CACHE_KEY('session-1'))
    expect(() => service.assertSessionEditable('session-1')).not.toThrow()
  })

  it('does not throw and logs a warning when the connection close rejects on closeSession (REGRESSION agent-session-5)', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const closeError = new Error('close failed')
    const connection = { close: vi.fn().mockRejectedValue(closeError), send: vi.fn(), events: [] }
    const entry = getEntry(service)
    entry.connection = connection
    entry.connectionLoop = Promise.resolve()

    expect(() => service.closeSession('session-1')).not.toThrow()

    expect(connection.close).toHaveBeenCalled()
    expect(service.inspect('session-1')).toBeUndefined()
    await vi.waitFor(() =>
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Agent runtime connection close failed',
        expect.objectContaining({ sessionId: 'session-1', error: closeError })
      )
    )
    expect(service.hasBusySessions()).toBe(true)
    expect(() => service.assertSessionEditable('session-1')).toThrow('close_failed')
    expect(() => service.forkSession('session-1', 'assistant-1')).toThrow('close_failed')
    expect(service.isSessionBusy('session-1')).toBe(true)
    expect(() => service.beginTurn(baseTurnInput)).toThrow('busy')
  })

  it('releases local workspace protection when a disconnected directory prevents launch', async () => {
    const { assertAgentSessionWorkspaceDirectory } = await import('../../runtime/agentSessionWorkspace')
    const missing = path.join(tmpdir(), randomUUID())
    const releaseUsage = vi.fn(async () => {})
    const get = mocks.applicationGet.getMockImplementation()!
    mocks.applicationGet.mockImplementation((name) =>
      name === 'AgentWorkspaceStorageService'
        ? {
            isRelocationBlocked: () => false,
            acquireUsage: async () => 'local-attempt',
            releaseUsage,
            markUsageUnconfirmed: vi.fn()
          }
        : get(name)
    )
    runtimeDriverRegistry.register({
      type: 'local',
      validateSession: vi.fn(),
      connect: async () => {
        await assertAgentSessionWorkspaceDirectory('session-1', missing)
        throw new Error('unexpected launch')
      }
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, agentType: 'local' })
    const reader = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    }).getReader()
    await reader.read()
    await expect(reader.read()).rejects.toThrow()
    expect(releaseUsage).toHaveBeenCalledWith('local-attempt')
  })

  it('finishes an adopted entry after workspace cleanup retries its failed archive close', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const connection = {
      ...createAsyncQueue<AgentRuntimeEvent>(),
      send: vi.fn(),
      ownsRecoveryUsage: (id: string) => id === 'adopted'
    }
    getEntry(service).connection = connection
    connection.close.mockRejectedValueOnce(new Error('release failed'))
    await expect(service.closeSessionForArchive('session-1')).rejects.toThrow('close_failed')
    expect(await service.retryWorkspaceCleanup('adopted')).toBe(true)
    await vi.waitFor(() => expect(() => service.assertSessionEditable('session-1')).not.toThrow())
    expect(service.beginTurn({ ...baseTurnInput, assistantMessageId: 'next' }).turnId).toBeTruthy()
    await service.closeSession('session-1')
  })

  it('routes a recovered root cleanup retry to the last connection of its backend', async () => {
    const service = new AgentSessionRuntimeService()
    const connection = {
      ...createAsyncQueue<AgentRuntimeEvent>(),
      send: vi.fn(),
      reconcile: vi.fn(),
      ownsRecoveryUsage: (id: string) => id === 'other-root'
    }
    connection.close.mockRejectedValueOnce(new Error('shutdown interrupted'))
    await service['closeRuntimeConnection'](connection, 'session-1')
    expect(await service.retryWorkspaceCleanup('unrelated')).toBe(false)
    expect(await service.retryWorkspaceCleanup('other-root')).toBe(true)
    expect(connection.close).toHaveBeenCalledTimes(2)
    expect(await service.retryWorkspaceCleanup('other-root')).toBe(false)
  })

  // Catches a reconnect whose driver retried the failed close while the session stayed close_failed.
  it('clears a failed idle close once the next connect retries it', async () => {
    const first = { ...createAsyncQueue<any>(), send: vi.fn() }
    first.close.mockRejectedValueOnce(new Error('release failed'))
    const second = { ...createAsyncQueue<any>(), send: vi.fn() }
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second),
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const turn = async (assistantMessageId: string, user: string) => {
      const handle = service.beginTurn({ ...baseTurnInput, assistantMessageId, userMessage: userMessage(user) })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      return { handle, reader }
    }
    const firstTurn = await turn('assistant-1', 'user-1')
    await vi.waitFor(() => expect(first.send).toHaveBeenCalled())
    first.push({ type: 'turn-complete' })
    await expect(firstTurn.reader.read()).resolves.toMatchObject({ done: true })
    void terminalListener(firstTurn.handle).onDone({ status: 'success', isTopicDone: true })
    first.end()
    await vi.waitFor(() => expect(() => service.assertSessionEditable('session-1')).toThrow('close_failed'))

    await turn('assistant-2', 'user-2')
    await vi.waitFor(() => expect(second.send).toHaveBeenCalled())
    expect(first.close).toHaveBeenCalledTimes(2)
    await service.closeSession('session-1')

    expect(() => service.assertSessionEditable('session-1')).not.toThrow()
    await expect(service.drainInFlight({ timeoutMs: 1_000 })).resolves.toEqual({ stragglerIds: [] })
  })

  // Catches a Pi Durable reconnect opening while the service still records the old owner's close as failed.
  it('keeps a Pi Durable session from reconnecting until its failed close succeeds', async () => {
    const first = { ...createAsyncQueue<any>(), send: vi.fn() }
    first.close.mockRejectedValueOnce(new Error('release failed')).mockRejectedValueOnce(new Error('release failed'))
    const second = { ...createAsyncQueue<any>(), send: vi.fn() }
    const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    runtimeDriverRegistry.register({ type: 'pi-durable', connect, validateSession: vi.fn() })
    const service = new AgentSessionRuntimeService()
    const turn = async (assistantMessageId: string, user: string) => {
      const handle = service.beginTurn({
        ...baseTurnInput,
        agentType: 'pi-durable',
        assistantMessageId,
        userMessage: userMessage(user)
      })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      return { handle, reader }
    }
    const firstTurn = await turn('assistant-1', 'user-1')
    await vi.waitFor(() => expect(first.send).toHaveBeenCalled())
    first.push({ type: 'turn-complete' })
    await expect(firstTurn.reader.read()).resolves.toMatchObject({ done: true })
    void terminalListener(firstTurn.handle).onDone({ status: 'success', isTopicDone: true })
    first.end()
    await vi.waitFor(() => expect(() => service.assertSessionEditable('session-1')).toThrow('close_failed'))

    const refused = await turn('assistant-2', 'user-2')
    await vi.waitFor(() => expect(first.close).toHaveBeenCalledTimes(2))
    await expect(refused.reader.read()).rejects.toThrow('close_failed')
    expect(connect).toHaveBeenCalledTimes(1)
    expect(() => service.assertSessionEditable('session-1')).toThrow('close_failed')
    void terminalListener(refused.handle).onDone({ status: 'error', isTopicDone: true })

    await turn('assistant-3', 'user-3')
    await vi.waitFor(() => expect(second.send).toHaveBeenCalled())
    expect(first.close).toHaveBeenCalledTimes(3)
    await service.closeSession('session-1')

    expect(() => service.assertSessionEditable('session-1')).not.toThrow()
    await expect(service.drainInFlight({ timeoutMs: 1_000 })).resolves.toEqual({ stragglerIds: [] })
  })

  const closeFailedParent = async (retry: (parent: ReturnType<typeof createAsyncQueue<any>>) => Promise<void>) => {
    const parent = { ...createAsyncQueue<any>(), send: vi.fn() }
    parent.close.mockRejectedValueOnce(new Error('release failed')).mockImplementationOnce(() => retry(parent))
    const fork = { ...createAsyncQueue<any>(), send: vi.fn() }
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      connect: vi
        .fn()
        .mockResolvedValueOnce(parent)
        .mockImplementationOnce(async (input: AgentRuntimeConnectInput) => {
          await input.retryClose!(parent as unknown as AgentRuntimeConnection, 'session-1')
          return fork
        }),
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const turn = async (sessionId: string) => {
      const handle = service.beginTurn({
        ...baseTurnInput,
        sessionId,
        topicId: `agent-session:${sessionId}`,
        agentType: 'pi-durable',
        assistantMessageId: `assistant-${sessionId}`,
        userMessage: userMessage(`user-${sessionId}`)
      })
      const reader = openChunkStream(service, {
        sessionId,
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      return { handle, reader }
    }
    const first = await turn('session-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(parent.send).toHaveBeenCalled()
    parent.push({ type: 'turn-complete' })
    await expect(first.reader.read()).resolves.toMatchObject({ done: true })
    void terminalListener(first.handle).onDone({ status: 'success', isTopicDone: true })
    const closing = service.closeSession('session-1')
    await vi.advanceTimersByTimeAsync(0)
    await closing
    expect(() => service.assertSessionEditable('session-1')).toThrow('close_failed')
    expect(service.isSessionBusy('session-1')).toBe(true)
    const { reader } = await turn('session-2')
    return { service, fork, reader }
  }

  // Catches a fork reopening the shared Pi Durable store while its parent's failed close stays retained.
  it("finishes the parent's failed close once a fork's connect retries it", async () => {
    vi.useFakeTimers()
    try {
      const { service, fork } = await closeFailedParent(async (parent) => parent.end())
      await vi.advanceTimersByTimeAsync(0)

      expect(fork.send).toHaveBeenCalled()
      expect(service.isSessionBusy('session-1')).toBe(false)
      expect(() => service.assertSessionEditable('session-1')).not.toThrow()
      const closing = service.closeSession('session-2')
      await vi.advanceTimersByTimeAsync(0)
      await closing
      const draining = service.drainInFlight({ timeoutMs: 1_000 })
      await vi.advanceTimersByTimeAsync(0)
      await expect(draining).resolves.toEqual({ stragglerIds: [] })
    } finally {
      vi.useRealTimers()
    }
  })

  // Catches a fork's connect and teardown waiting forever on its parent's stalled close retry.
  it("settles a fork's connect and teardown at the close deadline while its parent's close retry stalls", async () => {
    vi.useFakeTimers()
    try {
      const { service, fork, reader } = await closeFailedParent(() => new Promise(() => {}))
      const refused = expect(reader.read()).rejects.toThrow('close_failed')
      await vi.advanceTimersByTimeAsync(20_001)
      await refused

      expect(fork.send).not.toHaveBeenCalled()
      expect(() => service.assertSessionEditable('session-1')).toThrow('close_failed')
      const closing = service.closeSession('session-2')
      await vi.advanceTimersByTimeAsync(0)
      await closing
      expect(service.inspect('session-2')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('blocks history rewrites after the close deadline and allows them once native teardown completes', async () => {
    vi.useFakeTimers()
    const activities = new Set<symbol>()
    const registration = vi.spyOn(defaultServiceInstances.RuntimeActivityService, 'begin').mockImplementation(() => {
      const token = Symbol()
      activities.add(token)
      return {
        dispose: () => {
          activities.delete(token)
        }
      }
    })
    try {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const teardown = createDeferred<void>()
      getEntry(service).connection = { close: () => teardown.promise, send: vi.fn(), events: [] }
      const closing = service.closeSession('session-1')
      await vi.advanceTimersByTimeAsync(20_001)
      await closing
      expect(() => service.assertSessionEditable('session-1')).toThrow('close_failed')
      expect(activities.size).toBe(1)
      teardown.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(activities.size).toBe(0)
      expect(() => service.assertSessionEditable('session-1')).not.toThrow()
    } finally {
      registration.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each(['resolve', 'reject'] as const)(
    'releases runtime activity when an idle session edit ends with %s',
    async (outcome) => {
      const service = new AgentSessionRuntimeService()
      const editing = createDeferred<void>()
      const runEdit = vi.spyOn(service['forks'] as any, 'runEdit').mockReturnValue(editing.promise)
      const activities = new Set<symbol>()
      const registration = vi.spyOn(defaultServiceInstances.RuntimeActivityService, 'begin').mockImplementation(() => {
        const token = Symbol()
        activities.add(token)
        return {
          dispose: () => {
            activities.delete(token)
          }
        }
      })
      try {
        const operation = service.editSession('session-1', { messageId: 'user-1', version: 'v1' }, () => undefined)
        const settled = operation.catch(() => undefined)
        expect(service.hasBusySessions()).toBe(true)
        expect(activities.size).toBe(1)
        if (outcome === 'resolve') editing.resolve()
        else editing.reject(new Error('edit failed'))
        await settled
        expect(service.hasBusySessions()).toBe(false)
        expect(activities.size).toBe(0)
      } finally {
        runEdit.mockRestore()
        registration.mockRestore()
      }
    }
  )

  it('persists assistant turns with the latest resume token', async () => {
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({
      ...baseTurnInput,
      userMessage: userMessage('user-1'),
      shouldAutoName: true
    })
    getEntry(service).lastResumeToken = 'resume-1'

    const result: StreamDoneResult = {
      status: 'success',
      isTopicDone: true,
      finalMessage: { id: 'assistant-1', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] }
    }
    await persistenceListener(handle).onDone(result)

    expect(result.persistence).toEqual({
      status: 'saved',
      message: {
        messageId: 'assistant-1',
        messageRevision: '1767225600000',
        historyRevision: '1767225601000'
      }
    })

    expect(mocks.saveMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeAnchor: undefined,
        sessionId: 'session-1',
        nativeThreadId: 'resume-1',
        partBody: expect.any(MessagePartBody),
        message: expect.objectContaining({
          id: 'assistant-1',
          role: 'assistant',
          status: 'success',
          data: {},
          modelId: 'claude-code::claude-sonnet-4-5'
        })
      }),
      { publishDataChange: true }
    )
    expect([...(mocks.saveMessage.mock.lastCall![0].partBody as MessagePartBody).parts()]).toEqual([
      { type: 'text', text: 'hi' }
    ])
  })

  it('records the saved message revision when an assistant turn completes', async () => {
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })

    const result: StreamDoneResult = {
      status: 'success',
      isTopicDone: true,
      finalMessage: { id: 'assistant-1', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] }
    }
    await persistenceListener(handle).onDone(result)

    expect(result.persistence).toEqual({
      status: 'saved',
      message: {
        messageId: 'assistant-1',
        messageRevision: '1767225600000',
        historyRevision: '1767225601000'
      }
    })
  })

  it('persists empty paused terminals to the active assistant placeholder', async () => {
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    getEntry(service).lastResumeToken = 'resume-1'

    const result: StreamPausedResult = {
      status: 'paused',
      isTopicDone: true,
      finalMessage: undefined
    }
    await persistenceListener(handle).onPaused(result)

    expect(result.persistence).toEqual({
      status: 'saved',
      message: {
        messageId: 'assistant-1',
        messageRevision: '1767225600000',
        historyRevision: '1767225601000'
      }
    })

    expect(mocks.saveMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeAnchor: undefined,
        sessionId: 'session-1',
        nativeThreadId: 'resume-1',
        partBody: expect.any(MessagePartBody),
        message: expect.objectContaining({
          id: 'assistant-1',
          role: 'assistant',
          status: 'paused',
          data: {},
          modelId: 'claude-code::claude-sonnet-4-5'
        })
      }),
      { publishDataChange: true }
    )
    expect([...(mocks.saveMessage.mock.lastCall![0].partBody as MessagePartBody).parts()]).toEqual([])
  })

  it('routes runtime events from the selected driver into the active turn', async () => {
    const events = createAsyncQueue<any>()
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      interrupt: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      })
    }
    const connect = vi.fn().mockResolvedValue(connection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith({ message: userMessage('user-1'), systemReminder: false })
    )

    events.push({ type: 'resume-token', token: 'resume-1' })
    await vi.waitFor(() => expect(service.inspect('session-1')).toMatchObject({ resumeToken: 'resume-1' }))

    events.push(turnUsage(5))
    await expect(reader.read()).resolves.toMatchObject({
      value: { type: 'message-metadata', messageMetadata: { totalTokens: 5 } },
      done: false
    })

    events.push({ type: 'turn-complete' })
    await expect(reader.read()).resolves.toMatchObject({ done: true })
  })

  it('publishes runtime context usage through persist cache', async () => {
    const events = createAsyncQueue<any>()
    const usage = contextReading(42)
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      }),
      getContextUsage: vi.fn().mockResolvedValue(usage)
    }
    const connect = vi.fn().mockResolvedValue(connection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })

    await vi.waitFor(() =>
      expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.context_usage.session-1', {
        modelId: baseTurnInput.modelId,
        sessionId: 'session-1',
        result: usage
      })
    )

    events.push({ type: 'turn-complete' })
    await expect(reader.read()).resolves.toMatchObject({ done: true })
    await vi.waitFor(() => expect(connection.getContextUsage).toHaveBeenCalledTimes(2))
  })

  describe('on-demand context usage', () => {
    const usageAt = contextReading

    // Hovering the composer must not turn into a control-request flood, and must never be a reason
    // to spawn a subprocess for a session that has already been torn down.
    it('throttles on-demand refreshes and no-ops without a live connection', () => {
      const service = new AgentSessionRuntimeService()
      const getContextUsage = vi.fn().mockResolvedValue(usageAt(7))

      service.refreshContextUsageOnDemand('session-1')
      expect(getContextUsage).not.toHaveBeenCalled()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.connection = { getContextUsage }

      service.refreshContextUsageOnDemand('session-1')
      service.refreshContextUsageOnDemand('session-1')
      expect(getContextUsage).toHaveBeenCalledTimes(1)
    })

    it('reads a push-driven connection only when the user inspects its context', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const reading = usageAt(42)
      entry.connection = { inspectContextUsage: async () => reading }
      ;(service as any).refreshContextUsage(entry)
      expect(entry.contextUsageRefresh).toBeUndefined()
      service.refreshContextUsageOnDemand('session-1')
      await vi.waitFor(() =>
        expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.context_usage.session-1', {
          modelId: entry.modelId,
          sessionId: 'session-1',
          result: reading
        })
      )
    })

    it('coalesces concurrent refreshes and runs one trailing semantic invalidation', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const firstUsage = usageAt(8)
      const latestUsage = usageAt(9)
      const first = createDeferred<typeof firstUsage>()
      const trailing = createDeferred<typeof latestUsage>()
      const getContextUsage = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(trailing.promise)
        .mockResolvedValue(latestUsage)
      entry.connection = { getContextUsage } as any

      ;(service as any).refreshContextUsage(entry)
      ;(service as any).refreshContextUsage(entry)

      expect(getContextUsage).toHaveBeenCalledTimes(1)
      first.resolve(firstUsage)
      await vi.waitFor(() => expect(getContextUsage).toHaveBeenCalledTimes(2))
      ;(service as any).refreshContextUsage(entry)
      trailing.resolve(latestUsage)
      await vi.waitFor(() =>
        expect(mocks.cacheSetShared).toHaveBeenLastCalledWith('agent.session.context_usage.session-1', {
          modelId: baseTurnInput.modelId,
          sessionId: 'session-1',
          result: latestUsage
        })
      )
      expect(getContextUsage).toHaveBeenCalledTimes(3)
    })
  })

  describe('post-turn context usage pull — session-scoped persistence', () => {
    const reading = contextReading

    it('discards a late reading after the connection was replaced mid-read', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      mocks.cacheSetShared.mockClear()
      const entry = getEntry(service)
      const lateReading = reading(11, 'old-model')
      const late = createDeferred<typeof lateReading>()
      entry.connection = { getContextUsage: vi.fn().mockReturnValue(late.promise) } as any

      ;(service as any).refreshContextUsage(entry)
      entry.connection = { getContextUsage: vi.fn().mockResolvedValue(reading(99, 'new-model')) } as any
      late.resolve(lateReading)

      await vi.waitFor(() => expect(entry.contextUsageRefresh).toBeUndefined())
      expect(mocks.cacheSetShared).not.toHaveBeenCalled()
    })

    it('drops the reading once the session entry is gone', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      mocks.cacheSetShared.mockClear()
      const entry = getEntry(service)
      const late = createDeferred<ReturnType<typeof reading>>()
      entry.connection = { getContextUsage: vi.fn().mockReturnValue(late.promise) } as any

      ;(service as any).refreshContextUsage(entry)
      ;(service as any).entries.delete('session-1')
      late.resolve(reading(12, 'claude-sonnet-4-5'))

      await vi.waitFor(() => expect(entry.contextUsageRefresh).toBeUndefined())
      expect(mocks.cacheSetShared).not.toHaveBeenCalled()
    })

    it('publishes unavailable state instead of retaining a previous reading', async () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      const unavailable = {
        status: 'unknown',
        error: { operation: 'contextUsage', code: 'compacted', message: 'Unknown after compaction' }
      }
      entry.connection = { getContextUsage: vi.fn().mockResolvedValue(unavailable) } as any

      ;(service as any).refreshContextUsage(entry)
      await vi.waitFor(() => expect(entry.contextUsageRefresh).toBeUndefined())
      expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.context_usage.session-1', {
        modelId: baseTurnInput.modelId,
        sessionId: 'session-1',
        result: unavailable
      })
    })
  })

  it('enters native OpenCode Plan and returns to Build through the shared permission menu', async () => {
    mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1', workspace: { path: '/workspace' } })
    const agent = {
      id: 'agent-1',
      type: 'local',
      model: baseTurnInput.modelId,
      localRuntime: { providerId: 'provider-fixture', presetId: 'opencode', enabled: true, args: [], env: {} }
    }
    mocks.getAgent.mockReturnValue(agent)

    const mode: LocalAgentSelection = {
      id: 'mode',
      application: 'session',
      currentValue: 'build',
      options: [
        { value: 'build', name: 'Build', permissionMode: 'default' },
        { value: 'plan', name: 'Plan', permissionMode: 'plan' }
      ]
    }
    let permission: AcpHostPermissionMode | undefined
    const connection = {
      ...createAsyncQueue<AgentRuntimeEvent>(),
      send: vi.fn(),
      reconcile: vi.fn(async () => 'current' as const),
      get localSessionInfo() {
        return {
          models: [],
          resume: true,
          images: true,
          mode,
          hostPermission: getAcpHostPermissionModeSelection(mode, permission)
        }
      },
      async setMode(configId: string, value: string) {
        if (configId === mode.id) mode.currentValue = value
        else if (configId === ACP_HOST_PERMISSION_MODE_ID && isAcpHostPermissionMode(value)) permission = value
        return this.localSessionInfo
      },
      async applyPermissionMode(nextMode: AgentPermissionMode) {
        if (nextMode === 'plan' || mode.currentValue === 'plan') {
          await this.setMode(mode.id, nextMode === 'plan' ? 'plan' : 'build')
        }
        if (nextMode !== 'plan' && isAcpHostPermissionMode(nextMode)) {
          await this.setMode(ACP_HOST_PERMISSION_MODE_ID, nextMode)
        }
        return 'patched' as const
      }
    }
    runtimeDriverRegistry.register({
      type: 'local',
      commands: () => ({ liveCatalog: 'push' }),
      connect: vi.fn(async () => connection),
      validateSession: vi.fn()
    })

    const service = new AgentSessionRuntimeService()
    await service.refreshSessionCommands('session-1')
    for (const permission_mode of ['plan', 'acceptEdits'] as const) {
      const configuration = { permission_mode }
      const updated = { ...agent, configuration }
      mocks.getAgent.mockReturnValue(updated)
      await (service as any).handleAgentUpdated('agent-1', { configuration }, updated)
      const info = service.getLocalSessionView('session-1').info
      expect(info?.hostPermission?.currentValue).toBe(permission_mode)
      expect(info?.mode?.currentValue).toBe(permission_mode === 'plan' ? 'plan' : 'build')
    }
  })

  it('persists and replays generic permission config option IDs across reconnect while leaving non-permission configs ephemeral', async () => {
    mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1', workspace: { path: '/workspace' } })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'local',
      model: baseTurnInput.modelId,
      localRuntime: { providerId: 'provider-fixture', enabled: true, args: [], env: {} }
    })

    const service = new AgentSessionRuntimeService()
    const replayedInfo = {
      models: [],
      images: false,
      resume: true,
      configOptions: [
        {
          id: 'permission_mode',
          application: 'session' as const,
          name: 'Permission Mode',
          type: 'select' as const,
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'bypassPermissions', name: 'Bypass Permissions' }
          ]
        },
        {
          id: 'approval_mode',
          application: 'session' as const,
          name: 'Approval Mode',
          type: 'select' as const,
          currentValue: 'ask',
          options: [
            { value: 'ask', name: 'Ask' },
            { value: 'yolo', name: 'YOLO' }
          ]
        },
        {
          id: 'permissions',
          application: 'session' as const,
          name: 'Permissions',
          type: 'select' as const,
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'accept-edits', name: 'Accept Edits' }
          ]
        },
        {
          id: 'verbosity',
          name: 'Verbosity',
          type: 'select' as const,
          currentValue: 'brief',
          options: [
            { value: 'brief', name: 'Brief' },
            { value: 'verbose', name: 'Verbose' }
          ]
        }
      ]
    }
    const connection = {
      ...createAsyncQueue<any>(),
      send: vi.fn(),
      reconcile: vi.fn().mockResolvedValue('current'),
      localSessionInfo: replayedInfo,
      setConfigOption: vi.fn(async (configId: string, value: string | boolean) => {
        const option = replayedInfo.configOptions.find((item) => item.id === configId)
        if (option) option.currentValue = String(value)
        return replayedInfo
      })
    }
    runtimeDriverRegistry.register({
      type: 'local',
      commands: () => ({ liveCatalog: 'push' }),
      connect: vi.fn(async () => ({ ...connection, ...createAsyncQueue<AgentRuntimeEvent>() })),
      validateSession: vi.fn()
    })

    await service.refreshSessionCommands('session-1')
    await service.setLocalConfigOption('session-1', 'permission_mode', 'bypassPermissions')
    await service.setLocalConfigOption('session-1', 'approval_mode', 'yolo')
    await service.setLocalConfigOption('session-1', 'permissions', 'accept-edits')
    await service.setLocalConfigOption('session-1', 'verbosity', 'verbose')
    await service.closeSession('session-1')

    connection.setConfigOption.mockClear()
    replayedInfo.configOptions[0].currentValue = 'default'
    replayedInfo.configOptions[1].currentValue = 'ask'
    replayedInfo.configOptions[2].currentValue = 'default'
    replayedInfo.configOptions[3].currentValue = 'brief'

    await service.refreshSessionCommands('session-1')
    expect(connection.setConfigOption).toHaveBeenCalledWith('permission_mode', 'bypassPermissions')
    expect(connection.setConfigOption).toHaveBeenCalledWith('approval_mode', 'yolo')
    expect(connection.setConfigOption).toHaveBeenCalledWith('permissions', 'accept-edits')
    expect(connection.setConfigOption).not.toHaveBeenCalledWith('verbosity', expect.anything())
  })

  it('binds effort changes and replay to the current model', async () => {
    mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1', workspace: { path: '/workspace' } })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'local',
      model: baseTurnInput.modelId,
      localRuntime: { providerId: 'provider-fixture', presetId: 'claude', enabled: true, args: [], env: {} }
    })

    const service = new AgentSessionRuntimeService()
    await expect(service.setLocalThoughtLevel('session-1', 'claude-effort', 'high', 'sonnet')).rejects.toThrow(
      'unavailable or busy'
    )

    const replayedInfo = {
      models: [],
      images: true,
      resume: true,
      mode: { id: 'claude-mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
      thoughtLevel: {
        id: 'claude-effort',
        application: 'session' as const,
        modelId: 'sonnet',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'high', name: 'High' }
        ]
      }
    }
    const setThoughtLevel = vi.fn(async (_id: string, val: string) => {
      replayedInfo.thoughtLevel.currentValue = val
      return replayedInfo
    })
    runtimeDriverRegistry.register({
      type: 'local',
      commands: () => ({ liveCatalog: 'push' }),
      connect: vi.fn().mockResolvedValue({
        ...createAsyncQueue<any>(),
        reconcile: vi.fn().mockResolvedValue('current'),
        localSessionInfo: replayedInfo,
        setThoughtLevel
      }),
      validateSession: vi.fn()
    })

    await service.refreshSessionCommands('session-1')
    await expect(service.setLocalThoughtLevel('session-1', 'claude-effort', 'high', 'opus')).rejects.toThrow(
      'no longer available'
    )
    expect(setThoughtLevel).not.toHaveBeenCalled()
    await service.setLocalThoughtLevel('session-1', 'claude-effort', 'high', 'sonnet')
    await service.closeSession('session-1')

    replayedInfo.thoughtLevel.currentValue = 'default'
    await service.refreshSessionCommands('session-1')
    expect(replayedInfo.thoughtLevel.currentValue).toBe('high')
    await service.closeSession('session-1')
  })

  it('restores the open ACP conversation with the selected launch-time permission', async () => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-dsh', type: 'local', name: 'DeepSeek', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'dsh-workspace', name: 'Workspace', path: '/workspace', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'session-dsh',
        agentId: 'agent-dsh',
        workspaceId: 'dsh-workspace',
        name: 'Conversation',
        orderKey: 'a0'
      })
      .run()
    const agent = {
      id: 'agent-dsh',
      type: 'local',
      model: baseTurnInput.modelId,
      localRuntime: { providerId: 'provider-fixture', presetId: 'deepseek-harness', enabled: true, args: [], env: {} }
    }
    mocks.getAgent.mockReturnValue(agent)
    mocks.hasSessionMessages.mockReturnValue(true)
    mocks.getSessionById.mockReturnValue({ id: 'session-dsh', agentId: 'agent-dsh', workspace: { path: '/workspace' } })
    const opened: string[] = []
    runtimeDriverRegistry.register({
      type: 'local',
      commands: () => ({ liveCatalog: 'push' }),
      async connect(input: AgentRuntimeConnectInput) {
        const currentValue = input.localPermissionMode === 'plan' ? 'read-only' : 'workspace-write'
        opened.push(currentValue)
        return {
          ...createAsyncQueue<AgentRuntimeEvent>(),
          send: vi.fn(),
          async reconcile() {
            return 'current' as const
          },
          localSessionInfo: {
            models: [],
            images: false,
            resume: true,
            mode: {
              id: 'dsh-mode',
              application: 'reconnect' as const,
              currentValue,
              options: [
                { value: 'read-only', name: 'Read Only', permissionMode: 'plan' as const },
                { value: 'workspace-write', name: 'Workspace', permissionMode: 'acceptEdits' as const }
              ]
            }
          }
        }
      },
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    await service.setLocalSessionInteractive('window', 'session-dsh', true)
    const configuration = { permission_mode: 'plan' as const }
    const updated = { ...agent, configuration }
    mocks.getAgent.mockReturnValue(updated)
    await (service as any).handleAgentUpdated('agent-dsh', { configuration }, updated)
    await vi.waitFor(() =>
      expect(service.getLocalSessionView('session-dsh').info?.mode?.currentValue).toBe('read-only')
    )
    expect(opened).toEqual(['workspace-write', 'read-only'])
    await service.closeSession('session-dsh')
  })

  it('rebuilds a pre-connected empty ACP session on model switch without resuming an unpersisted thread, then resumes after a turn', async () => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-qwen', type: 'local', name: 'Qwen', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'qwen-workspace', name: 'Workspace', path: '/workspace', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'session-qwen',
        agentId: 'agent-qwen',
        workspaceId: 'qwen-workspace',
        name: 'Conversation',
        orderKey: 'a0'
      })
      .run()

    const makeAgent = (model: string) => ({
      id: 'agent-qwen',
      type: 'local' as const,
      model,
      localRuntime: { providerId: 'provider-fixture', presetId: 'qwen', enabled: true, args: [], env: {} }
    })
    let currentAgent = makeAgent('local:qwen::model-a')
    mocks.getAgent.mockImplementation(() => currentAgent)
    mocks.getSessionById.mockReturnValue({
      id: 'session-qwen',
      agentId: 'agent-qwen',
      workspace: { path: '/workspace' }
    })

    const persistedThreads = new Set<string>()
    const connects: Array<{ modelId: string; resumeToken?: string }> = []
    const sentOnThread: string[] = []
    let nextThread = 0

    runtimeDriverRegistry.register({
      type: 'local',
      commands: () => ({ liveCatalog: 'push' }),
      async connect(input: AgentRuntimeConnectInput) {
        connects.push({ modelId: input.modelId, resumeToken: input.resumeToken })
        if (input.resumeToken && !persistedThreads.has(input.resumeToken)) {
          throw new Error(`Resource not found: session:${input.resumeToken}`)
        }
        const threadId = input.resumeToken ?? `thread-${++nextThread}`
        const events = createAsyncQueue<AgentRuntimeEvent>()
        if (input.resumeToken) events.push({ type: 'resume-token', token: threadId })
        return {
          ...events,
          reconcile: async (target) => (target.modelId === input.modelId ? 'current' : 'rebuild'),
          send: async () => {
            persistedThreads.add(threadId)
            sentOnThread.push(threadId)
            events.push({ type: 'resume-token', token: threadId })
            events.push({ type: 'turn-complete' })
          },
          close: async () => {
            events.end()
          }
        }
      },
      validateSession: vi.fn()
    })

    const service = new AgentSessionRuntimeService()
    await service.setLocalSessionInteractive('window', 'session-qwen', true)
    expect(connects).toEqual([{ modelId: 'local:qwen::model-a', resumeToken: undefined }])

    // Switch model before any turn: rebuild must not pass an unpersisted empty threadId.
    currentAgent = makeAgent('local:qwen::model-b')
    await (service as any).handleAgentUpdated('agent-qwen', { model: 'local:qwen::model-b' }, currentAgent)
    await vi.waitFor(() =>
      expect(connects).toEqual([
        { modelId: 'local:qwen::model-a', resumeToken: undefined },
        { modelId: 'local:qwen::model-b', resumeToken: undefined }
      ])
    )

    // Subsequent turn reuses the rebuilt live connection and completes cleanly.
    const handle = service.beginTurn({
      ...baseTurnInput,
      sessionId: 'session-qwen',
      topicId: 'agent-session:session-qwen',
      agentId: 'agent-qwen',
      agentType: 'local',
      modelId: 'local:qwen::model-b',
      userMessage: userMessage('user-1')
    })
    const reader = openChunkStream(service, {
      sessionId: 'session-qwen',
      turnId: handle.turnId,
      signal: new AbortController().signal
    }).getReader()
    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await expect(reader.read()).resolves.toMatchObject({ done: true })
    await handle.listeners
      .find((item) => item.id === 'agent-runtime:session-qwen')!
      .onDone?.({
        status: 'success',
        isTopicDone: true
      })
    expect(sentOnThread).toEqual(['thread-2'])

    // Switch model after a completed turn: rebuild resumes the persisted native threadId.
    currentAgent = makeAgent('local:qwen::model-c')
    await (service as any).handleAgentUpdated('agent-qwen', { model: 'local:qwen::model-c' }, currentAgent)
    await vi.waitFor(() =>
      expect(connects).toEqual([
        { modelId: 'local:qwen::model-a', resumeToken: undefined },
        { modelId: 'local:qwen::model-b', resumeToken: undefined },
        { modelId: 'local:qwen::model-c', resumeToken: 'thread-2' }
      ])
    )

    await service.closeSession('session-qwen')
  })

  it('eagerly reconciles and rebuilds an idle pre-connected local DSH session when feature.code_cli.configs changes', async () => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-dsh', type: 'local', name: 'DeepSeek', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'dsh-workspace', name: 'Workspace', path: '/workspace', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'session-dsh',
        agentId: 'agent-dsh',
        workspaceId: 'dsh-workspace',
        name: 'Conversation',
        orderKey: 'a0'
      })
      .run()

    mocks.getAgent.mockReturnValue({
      id: 'agent-dsh',
      type: 'local',
      model: 'local:deepseek-harness::default',
      localRuntime: { providerId: 'provider-fixture', presetId: 'deepseek-harness', enabled: true, args: [], env: {} }
    })
    mocks.getSessionById.mockReturnValue({
      id: 'session-dsh',
      agentId: 'agent-dsh',
      workspace: { path: '/workspace' }
    })

    const readDshConfig = () =>
      JSON.stringify(
        defaultServiceInstances.PreferenceService.get('feature.code_cli.configs')?.[CodeCli.DEEPSEEK_HARNESS] ?? null
      )

    const connects: Array<{ gatewayModel?: string }> = []
    let closedCount = 0

    const service = new AgentSessionRuntimeService()
    await (service as any).onInit()

    runtimeDriverRegistry.register({
      type: 'local',
      commands: () => ({ liveCatalog: 'push' }),
      async connect() {
        const launchSignature = readDshConfig()
        const gatewayModel =
          defaultServiceInstances.PreferenceService.get('feature.code_cli.configs')?.[CodeCli.DEEPSEEK_HARNESS]
            ?.gatewayModel
        connects.push({ gatewayModel })
        const events = createAsyncQueue<AgentRuntimeEvent>(() => {
          closedCount += 1
        })
        return {
          ...events,
          send: vi.fn(),
          reconcile: async () => (readDshConfig() === launchSignature ? 'current' : 'rebuild')
        }
      },
      validateSession: vi.fn()
    })

    try {
      await defaultServiceInstances.PreferenceService.set('feature.code_cli.configs', {
        [CodeCli.DEEPSEEK_HARNESS]: { current: 'cherry:api-gateway', gatewayModel: 'openai:gpt-4o' }
      } as any)

      await service.setLocalSessionInteractive('window', 'session-dsh', true)
      expect(connects).toEqual([{ gatewayModel: 'openai:gpt-4o' }])

      await defaultServiceInstances.PreferenceService.set('feature.code_cli.configs', {
        [CodeCli.DEEPSEEK_HARNESS]: { current: 'cherry:api-gateway', gatewayModel: 'openai:gpt-4.1' }
      } as any)

      await vi.waitFor(() => {
        expect(closedCount).toBe(1)
        expect(connects).toEqual([{ gatewayModel: 'openai:gpt-4o' }, { gatewayModel: 'openai:gpt-4.1' }])
      })
    } finally {
      await service.closeSession('session-dsh')
      await service._doStop()
      await defaultServiceInstances.PreferenceService.set('feature.code_cli.configs', {})
    }
  })

  describe('on-demand session command catalog', () => {
    it('closes a late catalog connection after the conversation disappears during archive', async () => {
      const connection = {
        ...createAsyncQueue<AgentRuntimeEvent>(),
        send: vi.fn(),
        reconcile: vi.fn(),
        getSupportedCommands: vi.fn()
      }
      const pending = createDeferred<typeof connection>()
      const connect = vi.fn(() => pending.promise)
      runtimeDriverRegistry.register({
        type: 'claude-code',
        commands: () => ({ liveCatalog: 'query' }),
        connect,
        validateSession: vi.fn()
      })
      mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1', workspace: { path: '/workspace' } })
      mocks.getAgent.mockReturnValue({ id: 'agent-1', type: 'claude-code', model: baseTurnInput.modelId })
      const service = new AgentSessionRuntimeService()
      const refreshing = service.refreshSessionCommands('session-1')
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
      mocks.getSessionById.mockImplementation(() => {
        throw new Error('archived')
      })
      const closing = service.closeSessionForArchive('session-1')
      pending.resolve(connection)
      await Promise.allSettled([refreshing, closing])
      expect(connection.close).toHaveBeenCalledOnce()
      expect(connection.getSupportedCommands).not.toHaveBeenCalled()
    })

    it('opens the connection without a turn and caches the slash-command catalog', async () => {
      const commands = [{ name: 'clear', description: 'Clear conversation' }]
      const events = createAsyncQueue<any>()
      const getContextUsage = vi.fn()
      const refreshTraceContext = vi.fn()
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        close: vi.fn(async () => {
          events.end()
        }),
        reconcile: vi.fn().mockResolvedValue('current'),
        refreshTraceContext,
        getContextUsage,
        getSupportedCommands: vi.fn().mockResolvedValue(commands)
      }
      const connect = vi.fn().mockResolvedValue(connection)
      runtimeDriverRegistry.register({
        type: 'claude-code',
        commands: () => ({ liveCatalog: 'query' }),
        connect,
        validateSession: vi.fn()
      })
      mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1', workspace: { path: '/workspace' } })
      mocks.getAgent.mockReturnValue({ id: 'agent-1', type: 'claude-code', model: baseTurnInput.modelId })

      const service = new AgentSessionRuntimeService()
      await service.refreshSessionCommands('session-1')

      expect(connect).toHaveBeenCalledTimes(1)
      // The primed connection carries the session's trace context (resolved via ensureTraceId) so its
      // subprocess spans join the session trace tree — not a trace-less connection reused by turn 1.
      expect(connect).toHaveBeenCalledWith(
        expect.objectContaining({ trace: expect.objectContaining({ traceId: 'b'.repeat(32) }) })
      )
      await vi.waitFor(() =>
        expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.slash_commands.session-1', commands)
      )
      const updated = [{ name: 'clear', description: 'Start a fresh conversation' }]
      mocks.cacheGetShared.mockReturnValueOnce(commands)
      connection.getSupportedCommands.mockResolvedValue(updated)
      await expect(service.refreshSessionCommands('session-1')).resolves.toEqual(updated)
      expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.slash_commands.session-1', updated)
      expect(connect).toHaveBeenCalledTimes(1)

      // No turn was admitted — the entry sits idle and the stream manager was never asked to start one.
      expect(service.inspect('session-1')?.status).toBe('idle')
      expect(mocks.startRuntimeTurn).not.toHaveBeenCalled()

      events.push({ type: 'resume-token', token: 'resume-1' })
      await vi.waitFor(() => expect(service.inspect('session-1')).toMatchObject({ resumeToken: 'resume-1' }))
      expect(getContextUsage).not.toHaveBeenCalled()

      const turn = service.beginTurn({
        ...baseTurnInput,
        agentType: 'claude-code',
        traceId: 'b'.repeat(32),
        userMessage: userMessage('user-1')
      })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: turn.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()

      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() =>
        expect(refreshTraceContext).toHaveBeenCalledWith(
          expect.objectContaining({
            traceId: 'b'.repeat(32),
            sessionId: 'session-1',
            turnId: turn.turnId
          })
        )
      )
      expect(refreshTraceContext.mock.invocationCallOrder[0]).toBeLessThan(connection.send.mock.invocationCallOrder[0])

      await reader.cancel().catch(() => undefined)
    })

    it('is a no-op for a session whose agent was deleted', async () => {
      mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: null })
      const service = new AgentSessionRuntimeService()
      await service.refreshSessionCommands('session-1')
      expect(service.inspect('session-1')).toBeUndefined()
    })

    it('replaces the cached catalog when the runtime pushes a commands_changed event', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const updated = [
        { name: 'clear', description: 'Clear conversation' },
        { name: 'deploy', description: 'Custom project command discovered mid-session' }
      ]

      ;(service as any).handleRuntimeEvent(getEntry(service), { type: 'supported-commands', commands: updated })

      expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.slash_commands.session-1', updated)
    })

    it('keeps a retained runtime across idle timeout until explicit close', async () => {
      vi.useFakeTimers()
      try {
        const service = new AgentSessionRuntimeService()
        service.beginTurn(baseTurnInput)
        getEntry(service).connection = { retainWhileIdle: true, close: async () => {}, send: () => {}, events: [] }
        service.markTurnTerminal('session-1', 'success')
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
        expect(service.inspect('session-1')?.status).toBe('idle')
        await service.closeSession('session-1')
        expect(service.inspect('session-1')).toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('publishes compaction state through shared cache and treats compaction as busy', () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    getEntry(service).connection = { close: vi.fn(), send: vi.fn(), events: [] }
    service.markTurnTerminal('session-1', 'success')
    expect(service.isSessionBusy('session-1')).toBe(false)

    ;(service as any).handleRuntimeEvent(getEntry(service), { type: 'compaction-start' })

    expect(service.isSessionBusy('session-1')).toBe(true)
    expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.compaction.session-1', {
      status: 'compacting',
      startedAt: expect.any(String)
    })
  })

  it('a no-anchor compaction success (no boundary) settles status to idle and is no longer busy (B2)', () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    getEntry(service).connection = { close: vi.fn(), send: vi.fn(), events: [] }
    service.markTurnTerminal('session-1', 'success')

    ;(service as any).handleRuntimeEvent(getEntry(service), { type: 'compaction-start' })
    expect(service.isSessionBusy('session-1')).toBe(true)
    mocks.cacheSetShared.mockClear()

    // The driver maps a `compact_result: 'success'` status with NO `compact_boundary` to a no-anchor
    // `compaction-complete` (the SDK does not guarantee a boundary). It must flip status to idle —
    // never write empty token fields or reset a timestamp — and clear the compacting state so the
    // session is no longer stuck busy until the idle TTL.
    ;(service as any).handleRuntimeEvent(getEntry(service), { type: 'compaction-complete' })

    expect(mocks.cacheSetShared).toHaveBeenLastCalledWith('agent.session.compaction.session-1', {
      status: 'idle'
    })
    expect(service.isSessionBusy('session-1')).toBe(false)
  })

  it('settles compaction when the runtime connection errors', () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    getEntry(service).connection = { close: vi.fn(), send: vi.fn(), events: [] }
    service.markTurnTerminal('session-1', 'success')

    ;(service as any).handleRuntimeEvent(getEntry(service), { type: 'compaction-start' })
    expect(service.isSessionBusy('session-1')).toBe(true)

    ;(service as any).handleRuntimeEvent(getEntry(service), { type: 'error', error: new Error('runtime closed') })

    expect(service.isSessionBusy('session-1')).toBe(false)
    expect(mocks.cacheSetShared).toHaveBeenLastCalledWith('agent.session.compaction.session-1', {
      status: 'idle'
    })
  })

  it('swallows a getContextUsage rejection during refresh and logs a warning (S5)', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const usageError = new Error('usage boom')
    entry.connection = {
      getContextUsage: vi.fn().mockRejectedValue(usageError),
      send: vi.fn(),
      close: vi.fn(),
      events: []
    } as any

    expect(() => (service as any).refreshContextUsage(entry)).not.toThrow()

    await vi.waitFor(() =>
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Failed to refresh agent session context usage',
        expect.objectContaining({ sessionId: 'session-1', error: usageError })
      )
    )
  })

  it('persists context usage events from the runtime', () => {
    const usage = contextReading(64)
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)

    getEntry(service).contextUsageModel = baseTurnInput.modelId
    ;(service as any).handleRuntimeEvent(getEntry(service), { type: 'context-usage', result: usage })

    expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.context_usage.session-1', {
      modelId: baseTurnInput.modelId,
      sessionId: 'session-1',
      result: usage
    })
  })

  it('preserves cached context usage across same-model reconnects and deduplicates local session info broadcasts', () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    entry.agentType = 'local'
    entry.contextUsageModel = baseTurnInput.modelId
    const connection = { close: vi.fn(), send: vi.fn(), events: [] }
    entry.connection = connection
    mocks.cacheDeleteShared.mockClear()

    ;(service as any).resetConnectionRuntimeState(entry, connection, { preserveContextUsage: true })
    expect(mocks.cacheDeleteShared).not.toHaveBeenCalledWith('agent.session.context_usage.session-1')

    mocks.broadcast.mockClear()
    const info = { models: [], images: true, resume: true }
    ;(service as any).publishLocalSessionInfo(entry, info)
    ;(service as any).publishLocalSessionInfo(entry, { ...info })

    const sessionUpdates = mocks.broadcast.mock.calls.filter(([event]) => event === 'ai.local_agents.session_updated')
    expect(sessionUpdates).toHaveLength(1)
  })

  it('keeps persisted context usage across failed compaction and clears it when compaction commits or native model changes', () => {
    const saveContextUsageSpy = vi.spyOn(agentSessionService, 'saveContextUsage').mockImplementation(() => {})
    try {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      entry.agentType = 'local'
      entry.contextUsageModel = baseTurnInput.modelId
      entry.connection = { close: vi.fn(), send: vi.fn(), events: [] }
      service.markTurnTerminal('session-1', 'success')

      // Compaction start fences live cache without erasing persisted SQLite context usage.
      ;(service as any).handleRuntimeEvent(entry, { type: 'compaction-start', trigger: 'auto' })
      expect(mocks.cacheDeleteShared).toHaveBeenCalledWith('agent.session.context_usage.session-1')
      expect(saveContextUsageSpy).not.toHaveBeenCalled()

      // Failed compaction leaves the persisted SQLite snapshot intact.
      ;(service as any).handleRuntimeEvent(entry, { type: 'compaction-error', error: 'Cursor compaction failed' })
      expect(saveContextUsageSpy).not.toHaveBeenCalled()

      // Committed compaction (status: done) clears the stale persisted snapshot.
      ;(service as any).handleRuntimeEvent(entry, { type: 'compaction-start', trigger: 'auto' })
      ;(service as any).handleRuntimeEvent(entry, {
        type: 'compaction-complete',
        anchor: { status: 'done', phase: 'agent-session', trigger: 'auto' }
      })
      expect(saveContextUsageSpy).toHaveBeenCalledWith('session-1', null)

      // Native ACP model switch via localSessionInfo clears persisted context usage.
      saveContextUsageSpy.mockClear()
      ;(service as any).publishLocalSessionInfo(entry, {
        models: [],
        activeModel: { id: 'native-a', name: 'Native A' }
      })
      expect(saveContextUsageSpy).not.toHaveBeenCalled()
      ;(service as any).publishLocalSessionInfo(entry, {
        models: [],
        activeModel: { id: 'native-b', name: 'Native B' }
      })
      expect(saveContextUsageSpy).toHaveBeenCalledWith('session-1', null)
    } finally {
      saveContextUsageSpy.mockRestore()
    }
  })

  it('clears session-scoped shared cache entries when closing a session', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    getEntry(service).connection = { close: vi.fn(), send: vi.fn(), events: [] }

    ;(service as any).handleRuntimeEvent(getEntry(service), { type: 'compaction-start' })
    ;(service as any).handleRuntimeEvent(getEntry(service), {
      type: 'context-usage',
      result: contextReading(1)
    })

    await service.closeSession('session-1')

    expect(mocks.cacheDeleteShared).toHaveBeenCalledWith('agent.session.context_usage.session-1')
    const compactionPublishes = mocks.cacheSetShared.mock.calls.filter(
      ([key]) => key === 'agent.session.compaction.session-1'
    )
    expect(compactionPublishes.at(-1)).toEqual(['agent.session.compaction.session-1', { status: 'idle' }])
  })

  it('enqueues a compaction anchor into the current turn and refreshes context usage on completion', async () => {
    const events = createAsyncQueue<any>()
    const usage = contextReading(24)
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      }),
      getContextUsage: vi.fn().mockResolvedValue(usage)
    }
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect: vi.fn().mockResolvedValue(connection),
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith({ message: userMessage('user-1'), systemReminder: false })
    )
    mocks.cacheSetShared.mockClear()
    connection.getContextUsage.mockClear()

    events.push({
      type: 'compaction-complete',
      anchor: {
        trigger: 'auto',
        completedAt: '2026-06-09T12:00:00.000Z',
        preTokens: 52_000,
        postTokens: 14_000,
        durationMs: 1234
      }
    })

    await expect(reader.read()).resolves.toMatchObject({
      value: {
        type: 'data-compaction-anchor',
        data: {
          trigger: 'auto',
          completedAt: '2026-06-09T12:00:00.000Z',
          preTokens: 52_000,
          postTokens: 14_000,
          durationMs: 1234
        }
      },
      done: false
    })
    expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.compaction.session-1', {
      status: 'idle'
    })
    await vi.waitFor(() =>
      expect(mocks.cacheSetShared).toHaveBeenCalledWith('agent.session.context_usage.session-1', {
        modelId: baseTurnInput.modelId,
        sessionId: 'session-1',
        result: usage
      })
    )

    events.push({ type: 'turn-complete' })
    await expect(reader.read()).resolves.toMatchObject({ done: true })
  })

  it('surfaces a runtime error event via controller.error and drops trailing chunks (REGRESSION agent-session-3)', async () => {
    const events = createAsyncQueue<any>()
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      interrupt: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      })
    }
    const connect = vi.fn().mockResolvedValue(connection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalled())

    // A runtime `error` event surfaces through the active turn's controller.
    events.push({ type: 'error', error: new Error('runtime boom') })
    await expect(reader.read()).rejects.toThrow('runtime boom')

    // The settle transition is synchronous, so a trailing chunk in the same connection loop reads
    // not-live and is dropped instead of being enqueued on the now-errored controller (which would throw).
    await vi.waitFor(() =>
      expect(getEntry(service).runtimeState.execution).toMatchObject({
        kind: 'turn',
        reply: { delivery: { kind: 'awaiting-persistence' } }
      })
    )
    events.push(turnUsage(8))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getEntry(service).runtimeState.execution).toMatchObject({
      kind: 'turn',
      reply: { delivery: { kind: 'awaiting-persistence' } }
    })
  })

  it('waits for a failed runtime connection to close before starting its replacement', async () => {
    const runtimeFailure = createDeferred<void>()
    const firstClose = createDeferred<void>()
    const firstConnection = {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'resume-token', token: 'resume-after-runtime-failure' }
          await runtimeFailure.promise
          throw new Error('runtime loop failed')
        }
      },
      send: vi.fn(),
      close: vi.fn(() => firstClose.promise)
    }
    const secondConnection = {
      events: createAsyncQueue<any>().iterable,
      send: vi.fn(),
      close: vi.fn()
    }
    const connect = vi.fn().mockResolvedValueOnce(firstConnection).mockResolvedValueOnce(secondConnection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const first = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const firstReader = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: first.turnId,
      signal: new AbortController().signal
    }).getReader()

    await expect(firstReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(firstConnection.send).toHaveBeenCalledOnce())
    await vi.waitFor(() =>
      expect(service.inspect('session-1')).toMatchObject({ resumeToken: 'resume-after-runtime-failure' })
    )

    runtimeFailure.resolve()
    await expect(firstReader.read()).rejects.toThrow('runtime loop failed')
    await vi.waitFor(() => expect(firstConnection.close).toHaveBeenCalledOnce())
    terminalListener(first).onError({ status: 'error', isTopicDone: true })

    const second = service.beginTurn({
      ...baseTurnInput,
      assistantMessageId: 'assistant-2',
      userMessage: userMessage('user-2')
    })
    const secondReader = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: second.turnId,
      signal: new AbortController().signal
    }).getReader()

    await expect(secondReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connect).toHaveBeenCalledOnce()
    expect(secondConnection.send).not.toHaveBeenCalled()

    firstClose.resolve()

    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ resumeToken: 'resume-after-runtime-failure' }))
    await vi.waitFor(() => expect(secondConnection.send).toHaveBeenCalledOnce())
    void service.closeSession('session-1')
    await firstReader.cancel().catch(() => undefined)
    await secondReader.cancel().catch(() => undefined)
  })

  it('passes trace context to the runtime driver and keeps the connection warm across turns', async () => {
    const events = createAsyncQueue<any>()
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      })
    }
    const connect = vi.fn().mockResolvedValue(connection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({
      ...baseTurnInput,
      userMessage: userMessage('user-1'),
      traceId: 'a'.repeat(32)
    })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() =>
      expect(connect).toHaveBeenCalledWith({
        sessionId: 'session-1',
        agentId: 'agent-1',
        modelId: 'claude-code::claude-sonnet-4-5',
        reasoningEffort: 'default',
        serviceTier: 'standard',
        knowledgeBaseIds: [],
        fastMode: false,
        headless: false,
        useAgentDefaultModel: false,
        resumeToken: undefined,
        nativeSessionId: undefined,
        branchHead: 'assistant-1',
        onSteerInjected: expect.any(Function),
        retryClose: expect.any(Function),
        onStartupReleased: expect.any(Function),
        trace: {
          topicId: 'agent-session:session-1',
          traceId: 'a'.repeat(32),
          rootSpanId: 'a'.repeat(16),
          sessionId: 'session-1',
          turnId: handle.turnId,
          modelName: 'claude-sonnet-4-5'
        }
      })
    )

    void terminalListener(handle).onDone({ status: 'success', isTopicDone: true })

    // Warm: a turn ending does NOT tear the connection down — only closeSession / idle TTL does.
    expect(connection.close).not.toHaveBeenCalled()
    expect(getEntry(service).connection).toBe(connection)
    void service.closeSession('session-1')
    await reader.cancel().catch(() => undefined)
  })

  it.each(['pi-durable', 'claude-code'] as const)(
    'resumes a native %s fork and sends only the new user messages',
    async (agentType) => {
      mocks.getAgent.mockReturnValue({ id: 'agent-1', type: agentType, model: baseTurnInput.modelId })
      mocks.getLastRuntimeResumeToken.mockReturnValue('native-child-token')
      const events = createAsyncQueue<any>()
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        close: vi.fn(async () => {
          events.end()
        }),
        reconcile: vi.fn().mockResolvedValue('current')
      }
      const connect = vi.fn().mockResolvedValue(connection)
      runtimeDriverRegistry.register({
        type: agentType,
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const firstMessage = userMessage('first-user')
      const first = service.beginTurn({ ...baseTurnInput, agentType, userMessage: firstMessage })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: first.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())
      expect(connect).toHaveBeenCalledWith(expect.objectContaining({ resumeToken: 'native-child-token' }))
      expect(connection.send.mock.calls[0][0]).toEqual({ message: firstMessage, systemReminder: false })
      expect(connection.send.mock.calls[0][0].message.data.parts).toEqual([{ type: 'text', text: 'hello' }])
      events.push({ type: 'turn-complete' })
      await reader.read()
      await terminalListener(first).onDone({ status: 'success', isTopicDone: true })
      const secondMessage = userMessage('second-user')
      const second = service.beginTurn({
        ...baseTurnInput,
        agentType,
        assistantMessageId: 'assistant-2',
        userMessage: secondMessage
      })
      const secondReader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: second.turnId,
        signal: new AbortController().signal
      }).getReader()
      await secondReader.read()
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledTimes(2))
      expect(connection.send.mock.calls[1][0].message).toEqual(secondMessage)
      void service.closeSession('session-1')
      await secondReader.cancel().catch(() => undefined)
    }
  )

  it('hydrates the persisted resume token before connecting a cold historical session', async () => {
    mocks.getLastRuntimeResumeToken.mockReturnValue('resume-db')
    const events = createAsyncQueue<any>()
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      })
    }
    const connect = vi.fn().mockResolvedValue(connection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() =>
      expect(connect).toHaveBeenCalledWith({
        sessionId: 'session-1',
        agentId: 'agent-1',
        modelId: 'claude-code::claude-sonnet-4-5',
        reasoningEffort: 'default',
        serviceTier: 'standard',
        knowledgeBaseIds: [],
        fastMode: false,
        headless: false,
        useAgentDefaultModel: false,
        resumeToken: 'resume-db',
        nativeSessionId: undefined,
        branchHead: 'assistant-1',
        onSteerInjected: expect.any(Function),
        retryClose: expect.any(Function),
        onStartupReleased: expect.any(Function),
        trace: {
          topicId: 'agent-session:session-1',
          traceId: 'a'.repeat(32),
          rootSpanId: 'a'.repeat(16),
          sessionId: 'session-1',
          turnId: handle.turnId,
          modelName: 'claude-sonnet-4-5'
        }
      })
    )

    expect(service.inspect('session-1')).toMatchObject({ resumeToken: 'resume-db' })
    void service.closeSession('session-1')
    await reader.cancel().catch(() => undefined)
  })

  it.each([false, true])(
    'does not relabel a closing token before another branch has its own token (connected: %s)',
    async (connected) => {
      mocks.sharesBranch.mockImplementation((_sessionId, left, right) => left === right)
      mocks.getLastRuntimeResumeToken.mockReturnValue('resume-b')
      const closing = createDeferred<void>()
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, assistantMessageId: 'branch-a' })
      getEntry(service).lastResumeToken = 'resume-a'
      getEntry(service).connection = { events: [], send: vi.fn(), close: () => closing.promise }
      const closeA = service.closeSession('session-1')
      expect(() => service.beginTurn({ ...baseTurnInput, assistantMessageId: 'branch-b' })).toThrow('busy')
      closing.resolve()
      await closeA
      service.beginTurn({ ...baseTurnInput, assistantMessageId: 'branch-b' })
      if (connected) getEntry(service).connection = { events: [], send: vi.fn(), close: async () => {} }
      const closeB = service.closeSession('session-1')
      await closeB

      const events = createAsyncQueue<AgentRuntimeEvent>()
      const connection: AgentRuntimeConnection = {
        events: events.iterable,
        send: vi.fn(),
        close: vi.fn(async () => {
          events.end()
        }),
        reconcile: async () => 'current'
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: async () => connection,
        validateSession: async () => {}
      })
      const next = service.beginTurn({ ...baseTurnInput, assistantMessageId: 'branch-b' })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: next.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      closing.resolve()
      await Promise.all([closeA, closeB])
      await vi.waitFor(() => expect(service.inspect('session-1')?.resumeToken).toBe('resume-b'))
      await service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    }
  )

  it('waits for the aborted connection to close before connecting an immediate retry', async () => {
    const firstEvents = createAsyncQueue<any>()
    const secondEvents = createAsyncQueue<any>()
    const firstClose = createDeferred<void>()
    const firstConnection = {
      events: firstEvents.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        try {
          await firstClose.promise
        } finally {
          firstEvents.end()
        }
      })
    }
    const secondConnection = {
      events: secondEvents.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        secondEvents.end()
      })
    }
    const connect = vi.fn().mockResolvedValueOnce(firstConnection).mockResolvedValueOnce(secondConnection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const first = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const firstAbort = new AbortController()
    const firstReader = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: first.turnId,
      signal: firstAbort.signal
    }).getReader()

    await expect(firstReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(firstConnection.send).toHaveBeenCalledOnce())
    firstEvents.push({ type: 'resume-token', token: 'resume-before-stop' })
    await vi.waitFor(() => expect(service.inspect('session-1')).toMatchObject({ resumeToken: 'resume-before-stop' }))

    firstAbort.abort('user-requested')
    await vi.waitFor(() => expect(firstConnection.close).toHaveBeenCalledOnce())

    expect(() => service.beginTurn(baseTurnInput)).toThrow('busy')
    expect(connect).toHaveBeenCalledOnce()
    firstClose.resolve()
    await service.closeSession('session-1')
    mocks.getLastRuntimeResumeToken.mockReturnValue('resume-before-stop')

    const second = service.beginTurn({
      ...baseTurnInput,
      assistantMessageId: 'assistant-2',
      userMessage: userMessage('user-2')
    })
    const secondReader = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: second.turnId,
      signal: new AbortController().signal
    }).getReader()

    await expect(secondReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })

    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ resumeToken: 'resume-before-stop' }))
    await vi.waitFor(() =>
      expect(secondConnection.send).toHaveBeenCalledWith({ message: userMessage('user-2'), systemReminder: false })
    )
    void service.closeSession('session-1')
    await firstReader.cancel().catch(() => undefined)
    await secondReader.cancel().catch(() => undefined)
  })

  it('closes the runtime session when the active turn is aborted by the user', async () => {
    const events = createAsyncQueue<any>()
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      })
    }
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect: vi.fn().mockResolvedValue(connection),
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const controller = new AbortController()
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: controller.signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith({ message: userMessage('user-1'), systemReminder: false })
    )

    controller.abort('user-requested')

    await vi.waitFor(() => expect(connection.close).toHaveBeenCalledOnce())
    expect(service.inspect('session-1')).toBeUndefined()
    await reader.cancel().catch(() => undefined)
  })

  it('waits for a late aborted connection to close before connecting an immediate retry', async () => {
    const firstConnectionClose = createDeferred<void>()
    const firstConnection = {
      ...createAsyncQueue<any>(() => firstConnectionClose.promise),
      send: vi.fn()
    }
    const secondConnection = {
      ...createAsyncQueue<any>(),
      send: vi.fn()
    }
    const pendingConnection = createDeferred<typeof firstConnection>()
    const connect = vi.fn().mockReturnValueOnce(pendingConnection.promise).mockResolvedValueOnce(secondConnection)
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect,
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const controller = new AbortController()
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: controller.signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())

    controller.abort('user-requested')
    expect(service.inspect('session-1')).toBeUndefined()

    expect(() => service.beginTurn(baseTurnInput)).toThrow('busy')
    pendingConnection.resolve(firstConnection)
    await vi.waitFor(() => expect(firstConnection.close).toHaveBeenCalledOnce())
    expect(connect).toHaveBeenCalledOnce()
    firstConnectionClose.resolve()
    await service.closeSession('session-1')

    const retry = service.beginTurn({
      ...baseTurnInput,
      assistantMessageId: 'assistant-2',
      userMessage: userMessage('user-2')
    })
    const retryReader = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: retry.turnId,
      signal: new AbortController().signal
    }).getReader()

    await expect(retryReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    await vi.waitFor(() =>
      expect(secondConnection.send).toHaveBeenCalledWith({ message: userMessage('user-2'), systemReminder: false })
    )
    expect(firstConnection.send).not.toHaveBeenCalled()
    void service.closeSession('session-1')
    await reader.cancel().catch(() => undefined)
    await retryReader.cancel().catch(() => undefined)
  })

  describe('steer soft-queue — live follow-up (pure streaming-input, no interrupt)', () => {
    it('does not interrupt a live turn; soft-queues the steer and pushes it into the SAME warm connection on the next turn', async () => {
      const events = createAsyncQueue<any>()
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        close: vi.fn(async () => {
          events.end()
        }),
        reconcile: vi.fn().mockResolvedValue('current')
      }
      const connect = vi.fn().mockResolvedValue(connection)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()

      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() =>
        expect(connection.send).toHaveBeenCalledWith({ message: userMessage('user-1'), systemReminder: false })
      )

      // A tool is in flight, then a steer arrives. It must NOT interrupt — just soft-queue.
      events.push({ type: 'tool-input-available', toolCallId: 'tool-1', toolName: 'Bash', input: { command: 'pwd' } })
      await vi.waitFor(() => expect(getEntry(service).currentTurn.activeToolIds.has('tool-1')).toBe(true))
      service.enqueueUserMessage('session-1', userMessage('user-2'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(mocks.pauseRuntimeTurn).not.toHaveBeenCalled()
      expect(getEntry(service).pendingTurns).toHaveLength(1)

      // The current turn completes naturally → the steer drains into the SAME warm connection,
      // wrapped in a system-reminder. No reconnect: connect once, close never.
      void terminalListener(handle).onDone({ status: 'success', isTopicDone: true })
      await vi.waitFor(() => expect(getEntry(service).currentTurn?.userMessage.id).toBe('user-2'))
      const nextTurnId = getEntry(service).currentTurn.turnId
      const stream2 = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: nextTurnId,
        signal: new AbortController().signal
      })
      const reader2 = stream2.getReader()
      await reader2.read()

      await vi.waitFor(() =>
        expect(connection.send).toHaveBeenCalledWith({
          message: userMessage('user-2'),
          systemReminder: true
        })
      )
      expect(connect).toHaveBeenCalledOnce()
      expect(connection.close).not.toHaveBeenCalled()

      void service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
      await reader2.cancel().catch(() => undefined)
    })
  })

  describe('native steer admission', () => {
    it('queues a normal live turn follow-up while its stream is unopened', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const submitSteer = vi.fn<Steer>(steering().steer.submit)
      entry.connection = {
        events: [],
        contextId: 'test-context',
        send: vi.fn(),
        threadInput: steering(submitSteer),
        close: vi.fn()
      }
      entry.connectionModelId = baseTurnInput.modelId

      expect(entry.runtimeState.execution).toMatchObject({ kind: 'turn', reply: { delivery: { kind: 'attaching' } } })

      service.enqueueUserMessage('session-1', userMessage('user-2'))

      expect(submitSteer).not.toHaveBeenCalled()
      expect(entry.runtimeState.queue.map((pendingTurn: any) => pendingTurn.message.id)).toEqual(['user-2'])
      expect(entry.runtimeState.launch).toEqual({ kind: 'idle' })
      void service.closeSession('session-1')
    })

    it('queues an interactive follow-up instead of steering it into a headless-owned turn', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1'), headless: true })
      const entry = getEntry(service)
      const submitSteer = vi.fn<Steer>(steering().steer.submit)
      entry.connection = {
        events: [],
        contextId: 'test-context',
        send: vi.fn(),
        threadInput: steering(submitSteer),
        close: vi.fn()
      }
      entry.connectionModelId = baseTurnInput.modelId
      entry.runtimeState.execution.reply.delivery = { kind: 'open' }

      service.enqueueUserMessage('session-1', userMessage('user-2'))

      expect(submitSteer).not.toHaveBeenCalled()
      expect(entry.pendingTurns).toEqual([
        expect.objectContaining({ message: expect.objectContaining({ id: 'user-2' }), steer: true })
      ])
      void service.closeSession('session-1')
    })

    it('queues headless input instead of inheriting a live interactive turn', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      const submitSteer = vi.fn<Steer>(steering().steer.submit)
      entry.connection = {
        events: [],
        contextId: 'test-context',
        send: vi.fn(),
        threadInput: steering(submitSteer),
        close: vi.fn()
      }
      entry.connectionModelId = baseTurnInput.modelId
      entry.runtimeState.execution.reply.delivery = { kind: 'open' }

      service.enqueueUserMessage('session-1', userMessage('user-2'), { headless: true })

      expect(submitSteer).not.toHaveBeenCalled()
      expect(entry.pendingTurns).toEqual([
        expect.objectContaining({ message: expect.objectContaining({ id: 'user-2' }), headless: true, steer: true })
      ])
      void service.closeSession('session-1')
    })

    it('queues a steer whose effective knowledge scope differs from the live turn', async () => {
      const events = createAsyncQueue<any>()
      const submitSteer = vi.fn<Steer>(steering().steer.submit)
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        contextId: 'test-context',
        threadInput: steering(submitSteer),
        close: vi.fn(async () => {
          events.end()
        })
      }
      const connect = vi.fn().mockResolvedValue(connection)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const firstMessage = userMessage('user-1', ['kb-1'])
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: firstMessage })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())
      expect(connect).toHaveBeenCalledWith(expect.objectContaining({ knowledgeBaseIds: ['kb-1'] }))

      const changedScopeMessage = userMessage('user-2', ['kb-2'])
      service.enqueueUserMessage('session-1', changedScopeMessage)

      expect(submitSteer).not.toHaveBeenCalled()
      expect(getEntry(service).pendingTurns).toEqual([
        {
          message: changedScopeMessage,
          reasoningEffort: 'default',
          serviceTier: 'standard',
          knowledgeBaseIds: ['kb-2'],
          fastMode: false,
          steer: true
        }
      ])
      void service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it('rebuilds the connection for a queued turn with a different knowledge scope', async () => {
      const firstEvents = createAsyncQueue<any>()
      const secondEvents = createAsyncQueue<any>()
      const firstConnection = {
        events: firstEvents.iterable,
        send: vi.fn(),
        contextId: 'test-context',
        threadInput: steering(vi.fn<Steer>(steering().steer.submit)),
        reconcile: vi.fn().mockResolvedValue('rebuild'),
        close: vi.fn(async () => {
          firstEvents.end()
        })
      }
      const secondConnection = {
        events: secondEvents.iterable,
        send: vi.fn(),
        contextId: 'test-context',
        threadInput: steering(vi.fn<Steer>(steering().steer.submit)),
        reconcile: vi.fn().mockResolvedValue('current'),
        close: vi.fn(async () => {
          secondEvents.end()
        })
      }
      const connect = vi.fn().mockResolvedValueOnce(firstConnection).mockResolvedValueOnce(secondConnection)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1', ['kb-1']) })
      const firstStream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const firstReader = firstStream.getReader()
      await expect(firstReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(firstConnection.send).toHaveBeenCalledOnce())

      service.enqueueUserMessage('session-1', userMessage('user-2', ['kb-2']))
      void terminalListener(handle).onDone({ status: 'success', isTopicDone: true })
      await vi.waitFor(() => expect(getEntry(service).currentTurn?.userMessage.id).toBe('user-2'))

      const secondStream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: getEntry(service).currentTurn.turnId,
        signal: new AbortController().signal
      })
      const secondReader = secondStream.getReader()
      await expect(secondReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(secondConnection.send).toHaveBeenCalledOnce())

      expect(firstConnection.reconcile).toHaveBeenCalledWith(expect.objectContaining({ knowledgeBaseIds: ['kb-2'] }))
      expect(firstConnection.close).toHaveBeenCalledOnce()
      expect(connect).toHaveBeenNthCalledWith(2, expect.objectContaining({ knowledgeBaseIds: ['kb-2'] }))

      void service.closeSession('session-1')
      await firstReader.cancel().catch(() => undefined)
      await secondReader.cancel().catch(() => undefined)
    })

    it('treats a reordered knowledge scope as unchanged and still folds the steer', async () => {
      const steerId = randomUUID()
      // Scope identity is a set, not a sequence. If it ever degrades to an index-wise comparison this
      // steer gets queued as a whole new turn and the warm connection is torn down for nothing.
      const events = createAsyncQueue<any>()
      const submitSteer = vi.fn<Steer>(steering().steer.submit)
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        contextId: saveSteerInputs(userMessage(steerId, ['kb-2', 'kb-1'])),
        threadInput: steering(submitSteer),
        close: vi.fn(async () => {
          events.end()
        })
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: vi.fn().mockResolvedValue(connection),
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1', ['kb-1', 'kb-2']) })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())

      const reorderedScopeMessage = userMessage(steerId, ['kb-2', 'kb-1'])
      service.enqueueUserMessage('session-1', reorderedScopeMessage)

      expect(submitSteer).toHaveBeenCalledWith({
        inputId: reorderedScopeMessage.id,
        message: reorderedScopeMessage,
        systemReminder: true
      })
      expect(getEntry(service).pendingTurns).toHaveLength(0)
      void service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it('reuses the warm connection for a queued turn whose knowledge scope is unchanged', async () => {
      // Mirror of the rebuild test above: the scope only earns a teardown when it actually differs.
      const events = createAsyncQueue<any>()
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        // No live steer available, so the follow-up queues as the next turn instead of folding.
        reconcile: vi.fn().mockResolvedValue('current'),
        close: vi.fn(async () => {
          events.end()
        })
      }
      const connect = vi.fn().mockResolvedValue(connection)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1', ['kb-1']) })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())

      service.enqueueUserMessage('session-1', userMessage('user-2', ['kb-1']))
      void terminalListener(handle).onDone({ status: 'success', isTopicDone: true })
      await vi.waitFor(() => expect(getEntry(service).currentTurn?.userMessage.id).toBe('user-2'))

      const secondReader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: getEntry(service).currentTurn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(secondReader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledTimes(2))

      expect(connection.reconcile).toHaveBeenCalledWith(expect.objectContaining({ knowledgeBaseIds: ['kb-1'] }))
      expect(connect).toHaveBeenCalledOnce()
      expect(connection.close).not.toHaveBeenCalled()

      void service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
      await secondReader.cancel().catch(() => undefined)
    })

    it('lets a static Agent binding override different composer selections for steer matching', async () => {
      const steerId = randomUUID()
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        type: 'test-runtime',
        model: baseTurnInput.modelId,
        knowledgeBaseIds: ['kb-bound']
      })
      const events = createAsyncQueue<any>()
      const submitSteer = vi.fn<Steer>(steering().steer.submit)
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        contextId: saveSteerInputs(userMessage(steerId, ['kb-2'])),
        threadInput: steering(submitSteer),
        close: vi.fn(async () => {
          events.end()
        })
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: vi.fn().mockResolvedValue(connection),
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1', ['kb-1']) })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())

      const sameEffectiveScopeMessage = userMessage(steerId, ['kb-2'])
      service.enqueueUserMessage('session-1', sameEffectiveScopeMessage)

      expect(submitSteer).toHaveBeenCalledWith({
        inputId: sameEffectiveScopeMessage.id,
        message: sameEffectiveScopeMessage,
        systemReminder: true
      })
      expect(getEntry(service).pendingTurns).toHaveLength(0)
      void service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it('folds a live steer into the current turn without opening a second turn', async () => {
      const steerId = randomUUID()
      const events = createAsyncQueue<any>()
      const submitSteer = vi.fn<Steer>(steering().steer.submit)
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        contextId: saveSteerInputs(userMessage(steerId)),
        threadInput: steering(submitSteer),
        close: vi.fn(async () => {
          events.end()
        })
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: vi.fn().mockResolvedValue(connection),
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() =>
        expect(connection.send).toHaveBeenCalledWith({ message: userMessage('user-1'), systemReminder: false })
      )
      expect(getEntry(service).runtimeState.execution).toMatchObject({
        kind: 'turn',
        reply: { delivery: { kind: 'open' } }
      })

      // Steer on a live turn → redirect injects it into the running turn: not queued, no new turn.
      service.enqueueUserMessage('session-1', userMessage(steerId))
      expect(submitSteer).toHaveBeenCalledWith({
        inputId: steerId,
        message: userMessage(steerId),
        systemReminder: true
      })
      expect(getEntry(service).pendingTurns).toHaveLength(0)

      void service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it('queues a steer explicitly refused by the runtime with its original scope', async () => {
      const steerId = randomUUID()
      const events = createAsyncQueue<any>()
      const connection = {
        events: events.iterable,
        send: vi.fn(),
        contextId: saveSteerInputs(userMessage(steerId, ['kb-1'])),
        threadInput: steering(async ({ inputId }) => refuseSteer(inputId)),
        close: vi.fn(async () => {
          events.end()
        })
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: vi.fn().mockResolvedValue(connection),
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1', ['kb-1']) })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())

      // Steer redirected (stashed), but the turn calls no tool → the connection hands it back.
      service.enqueueUserMessage('session-1', userMessage(steerId, ['kb-1']))
      expect(getEntry(service).pendingTurns).toHaveLength(0)

      await vi.waitFor(() => expect(getEntry(service).pendingTurns).toHaveLength(1))
      // The undelivered steer is flagged so its next turn wraps it in a system-reminder.
      expect(getEntry(service).pendingTurns[0].steer).toBe(true)
      // ...and the requeued turn keeps the scope it was composed with, so it does not open on a
      // connection built for a different tool set.
      expect(getEntry(service).pendingTurns[0].knowledgeBaseIds).toEqual(['kb-1'])

      void service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it('retains unknown input context across reconnect, resolves once, and fences retired callbacks', async () => {
      const steerId = randomUUID()
      const oldEvents = createAsyncQueue<any>()
      const newEvents = createAsyncQueue<any>()
      const lookup = createDeferred<any>()
      const commands: string[] = []
      const contextId = saveSteerInputs(userMessage(steerId))
      const original = {
        events: oldEvents.iterable,
        send: (input: any) => {
          commands.push(input.message.id)
        },
        contextId,
        threadInput: steering(async ({ inputId }) => {
          commands.push(inputId)
          return {
            status: 'unknown',
            inputId,
            error: { operation: 'submit', code: 'lost-receipt', message: 'Lost receipt' }
          }
        }),
        lookupInput: async () => ({ status: 'unknown' as const, error: { code: 'lost' } }),
        close: vi.fn(async () => {
          oldEvents.end()
        })
      }
      let queried: { contextId: string; inputId: string } | undefined
      const successor = {
        events: newEvents.iterable,
        send: (input: any) => {
          commands.push(input.message.id)
        },
        lookupInput: (contextId: string, inputId: string) => {
          queried = { contextId, inputId }
          return lookup.promise
        },
        close: vi.fn(async () => {
          newEvents.end()
        })
      }
      const connect = vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(successor)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const turn = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: turn.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      await vi.waitFor(() => expect(commands).toEqual(['user-1']))
      const snapshot = {
        id: 'agent-1',
        name: 'Captured author',
        model: { id: 'claude-sonnet-4-5', name: 'Model', provider: 'claude-code' }
      }
      service.enqueueUserMessage('session-1', userMessage(steerId), {
        messageSnapshot: snapshot,
        headless: false
      })
      const callbacks = connect.mock.calls[0][0]
      const entry = getEntry(service)
      snapshot.name = 'Changed after admission'
      await service.closeSession('session-1')
      expect(getEntry(service)).toBe(entry)
      const reconnect = (service as any).ensureConnection(entry)
      await vi.waitFor(() => expect(queried).toEqual({ contextId, inputId: steerId }))
      expect(entry.pendingInputs.get(steerId).input).toMatchObject({
        headless: false,
        messageSnapshot: { name: 'Captured author' }
      })
      callbacks.onSteerInjected([steerId])
      expect(entry.pendingInputs.get(steerId).contextId).toBe(contextId)
      expect(entry.runtimeState.execution.kind).toBe('idle')
      lookup.resolve({
        status: 'confirmed',
        value: {
          found: true,
          input: {
            inputId: steerId,
            facts: ['accepted', 'placed'],
            outcome: 'completed'
          }
        }
      })
      await reconnect
      expect(entry.pendingInputs.size).toBe(0)
      expect(entry.pendingTurns).toEqual([])
      expect(commands).toEqual(['user-1', steerId])
      callbacks.onSteerInjected([steerId])
      expect(entry.runtimeState.execution.kind).toBe('idle')
      await service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it.each([
      {
        label: 'unknown lookup result',
        lookup: () =>
          Promise.resolve({
            status: 'unknown' as const,
            error: { operation: 'lookup-input', code: 'unavailable', message: 'unavailable' }
          })
      },
      {
        label: 'confirmed found=false',
        resend: true,
        lookup: () => Promise.resolve({ status: 'confirmed' as const, value: { found: false as const } })
      },
      {
        label: 'rejected lookup result',
        lookup: () =>
          Promise.resolve({
            status: 'rejected' as const,
            error: { operation: 'lookup-input', code: 'rejected', message: 'rejected' }
          })
      },
      {
        label: 'unsupported lookup result',
        lookup: () =>
          Promise.resolve({
            status: 'unsupported' as const,
            error: { operation: 'lookup-input', code: 'unsupported', message: 'unsupported' }
          })
      },
      {
        label: 'confirmed queued input without outcome',
        lookup: (_contextId: string, inputId: string) =>
          Promise.resolve({
            status: 'confirmed' as const,
            value: { found: true as const, input: { inputId, facts: ['accepted', 'queued'] as const } }
          })
      },
      {
        label: 'lookupInput rejection',
        lookup: () => Promise.reject(new Error('lookup failed'))
      }
    ])('reconciles an unplaced steer across reconnect on $label', async ({ lookup, resend }) => {
      const steer = userMessage(randomUUID())
      const contextId = saveSteerInputs(steer)
      const oldEvents = createAsyncQueue<any>()
      const newEvents = createAsyncQueue<any>()
      const sentOnSuccessor: any[] = []
      const original = {
        events: oldEvents.iterable,
        send: vi.fn(),
        contextId,
        threadInput: steering(),
        lookupInput: vi.fn(),
        close: vi.fn(async () => {
          oldEvents.end()
        })
      }
      const successor = {
        events: newEvents.iterable,
        contextId,
        send: vi.fn((input: any) => {
          sentOnSuccessor.push(input)
        }),
        reconcile: vi.fn().mockResolvedValue('current'),
        lookupInput: vi.fn(lookup),
        close: vi.fn(async () => {
          newEvents.end()
        })
      }
      const connect = vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(successor)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({
        ...baseTurnInput,
        userMessage: userMessage('user-1'),
        reasoningEffort: 'high',
        fastMode: true
      })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      await vi.waitFor(() => expect(original.send).toHaveBeenCalledOnce())

      const steerSnapshot = {
        id: 'agent-1',
        name: 'Steer author',
        model: { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', provider: 'claude-code' }
      } as any
      service.enqueueUserMessage('session-1', steer, {
        messageSnapshot: steerSnapshot,
        reasoningEffort: 'high',
        fastMode: true
      })

      const entry = getEntry(service)
      await service.closeSession('session-1')
      expect(entry.pendingInputs?.has(steer.id)).toBe(true)

      mocks.startRuntimeTurn.mockImplementationOnce((startInput: any) => {
        openChunkStream(service, {
          sessionId: 'session-1',
          turnId: startInput.request.runtime.turnId,
          signal: new AbortController().signal
        })
          .getReader()
          .read()
          .catch(() => undefined)
      })

      await (service as any).ensureConnection(entry)
      expect(successor.lookupInput).toHaveBeenCalledWith(contextId, steer.id)
      if (resend) {
        expect(entry.pendingInputs?.size ?? 0).toBe(0)
        await vi.waitFor(() => expect(sentOnSuccessor).toEqual([{ message: steer, systemReminder: true }]))
        expect(mocks.startRuntimeTurn).toHaveBeenLastCalledWith(
          expect.objectContaining({
            request: expect.objectContaining({
              reasoningEffort: 'high',
              fastMode: true
            })
          })
        )
      } else {
        expect(entry.pendingInputs?.has(steer.id)).toBe(true)
        expect(realMessages.inputBinding('session-1', steer.id)?.contextId).toBe(contextId)
        expect(sentOnSuccessor).toEqual([])
      }
      await service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it('retains a bound steer across reconnect when the successor cannot look it up', async () => {
      const steer = userMessage(randomUUID())
      const contextId = saveSteerInputs(steer)
      const oldEvents = createAsyncQueue<any>()
      const newEvents = createAsyncQueue<any>()
      const original = {
        events: oldEvents.iterable,
        send: vi.fn(),
        contextId,
        threadInput: steering(),
        close: vi.fn(async () => {
          oldEvents.end()
        })
      }
      const successor = {
        events: newEvents.iterable,
        send: vi.fn(),
        contextId,
        close: vi.fn(async () => {
          newEvents.end()
        })
      }
      const connect = vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(successor)
      runtimeDriverRegistry.register({ type: 'test-runtime', connect, validateSession: vi.fn() })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      await vi.waitFor(() => expect(original.send).toHaveBeenCalledOnce())

      service.enqueueUserMessage('session-1', steer)
      const entry = getEntry(service)
      await service.closeSession('session-1')
      await (service as any).ensureConnection(entry)

      expect(entry.pendingInputs?.has(steer.id)).toBe(true)
      expect(realMessages.inputBinding('session-1', steer.id)?.contextId).toBe(contextId)
      expect(successor.send).not.toHaveBeenCalled()
      await service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it('recovers an unplaced steer when an agent model update rebuilds the connection', async () => {
      const steer = userMessage(randomUUID())
      const contextId = saveSteerInputs(steer)
      const oldEvents = createAsyncQueue<any>()
      const newEvents = createAsyncQueue<any>()
      const sentOnSuccessor: any[] = []
      const original = {
        events: oldEvents.iterable,
        send: vi.fn(),
        contextId,
        threadInput: steering(),
        reconcile: vi.fn().mockResolvedValue('rebuild'),
        close: vi.fn(async () => {
          oldEvents.end()
        })
      }
      const successor = {
        events: newEvents.iterable,
        contextId,
        send: vi.fn((input: any) => {
          sentOnSuccessor.push(input)
        }),
        reconcile: vi.fn().mockResolvedValue('current'),
        lookupInput: vi.fn().mockResolvedValue({ status: 'confirmed', value: { found: false } }),
        close: vi.fn(async () => {
          newEvents.end()
        })
      }
      const connect = vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(successor)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader.read()
      await vi.waitFor(() => expect(original.send).toHaveBeenCalledOnce())

      service.enqueueUserMessage('session-1', steer)

      // Turn 1 settles without placing the steer; then an agent update triggers a rebuild.
      service.markTurnTerminal('session-1', 'success')
      mocks.startRuntimeTurn.mockImplementationOnce((startInput: any) => {
        void openChunkStream(service, {
          sessionId: 'session-1',
          turnId: startInput.request.runtime.turnId,
          signal: new AbortController().signal
        })
          .getReader()
          .read()
          .catch(() => undefined)
      })
      await (service as any).handleAgentUpdated(
        'agent-1',
        { model: switchedModelId },
        { id: 'agent-1', model: switchedModelId }
      )

      const entry = getEntry(service)
      await vi.waitFor(() => expect(sentOnSuccessor).toEqual([{ message: steer, systemReminder: true }]))
      expect(entry.pendingInputs?.size ?? 0).toBe(0)
      expect(connect).toHaveBeenNthCalledWith(2, expect.objectContaining({ modelId: switchedModelId }))
      await service.closeSession('session-1')
      await reader.cancel().catch(() => undefined)
    })

    it('recovers an unplaced steer across stop-and-resume behind the resumed turn without orphaning pendingInputs', async () => {
      const steer = userMessage(randomUUID())
      const contextId = saveSteerInputs(steer)
      const oldEvents = createAsyncQueue<any>()
      const newEvents = createAsyncQueue<any>()
      const sentOnSuccessor: any[] = []
      const original = {
        events: oldEvents.iterable,
        send: vi.fn(),
        contextId,
        threadInput: steering(),
        close: vi.fn(async () => {
          oldEvents.end()
        })
      }
      const successor = {
        events: newEvents.iterable,
        contextId,
        send: vi.fn((input: any) => {
          sentOnSuccessor.push(input)
        }),
        reconcile: vi.fn().mockResolvedValue('current'),
        lookupInput: vi.fn().mockResolvedValue({ status: 'confirmed', value: { found: false } }),
        close: vi.fn(async () => {
          newEvents.end()
        })
      }
      const connect = vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(successor)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle1 = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const reader1 = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle1.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader1.read()
      await vi.waitFor(() => expect(original.send).toHaveBeenCalledOnce())

      service.enqueueUserMessage('session-1', steer)
      await service.stopSession('session-1', 'user-requested')

      const handle2 = service.beginTurn({
        ...baseTurnInput,
        assistantMessageId: 'assistant-2',
        userMessage: userMessage('user-2')
      })
      const reader2 = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle2.turnId,
        signal: new AbortController().signal
      }).getReader()
      await reader2.read()
      await vi.waitFor(() =>
        expect(sentOnSuccessor).toEqual([{ message: userMessage('user-2'), systemReminder: false }])
      )

      const entry = getEntry(service)
      expect(entry.pendingInputs?.size ?? 0).toBe(0)

      mocks.startRuntimeTurn.mockImplementationOnce((startInput: any) => {
        void openChunkStream(service, {
          sessionId: 'session-1',
          turnId: startInput.request.runtime.turnId,
          signal: new AbortController().signal
        })
          .getReader()
          .read()
          .catch(() => undefined)
      })
      service.markTurnTerminal('session-1', 'success', handle2.turnId)

      await vi.waitFor(() =>
        expect(sentOnSuccessor).toEqual([
          { message: userMessage('user-2'), systemReminder: false },
          { message: steer, systemReminder: true }
        ])
      )
      expect(entry.pendingInputs?.size ?? 0).toBe(0)
      await service.closeSession('session-1')
      await reader1.cancel().catch(() => undefined)
      await reader2.cancel().catch(() => undefined)
    })

    it('retains an old-generation input when placement is reported by a new generation', () => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const entry = getEntry(service)
      entry.connectionGeneration = 'current-gen'
      entry.pendingInputs = new Map([
        ['stale-steer', { input: { message: userMessage('stale-steer'), systemReminder: true }, generation: 'old-gen' }]
      ])

      ;(service as any).handleRuntimeEvent(entry, { type: 'steer-boundary', inputIds: ['stale-steer'] })

      expect(entry.pendingInputs.has('stale-steer')).toBe(true)
      expect(entry.currentTurn.taskIds).toEqual(['user-1'])
      expect(entry.pendingTurns).toEqual([])
      void service.closeSession('session-1')
    })

    it('keeps gateway attribution on the active run before and after steer placement', async () => {
      const steerId = randomUUID()
      const secondSteerId = randomUUID()
      const events = createAsyncQueue<any>()
      const connection = {
        events: events.iterable,
        usageCapture: { owner: 'provider-calls' as const },
        send: vi.fn(),
        contextId: saveSteerInputs(userMessage(steerId), userMessage(secondSteerId)),
        threadInput: steering(vi.fn<Steer>(steering().steer.submit)),
        close: vi.fn(async () => {
          events.end()
        })
      }
      const connect = vi.fn().mockResolvedValue(connection)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({
        ...baseTurnInput,
        userMessage: userMessage('user-1'),
        messageSnapshot: {
          id: 'agent-1',
          name: 'Original Agent',
          emoji: '🧠',
          model: { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', provider: 'claude-code' }
        }
      })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())

      const steerMessage = userMessage(steerId)
      const secondSteerMessage = userMessage(secondSteerId)
      const continuationSnapshot = {
        id: 'agent-1',
        name: 'Renamed Before Steer',
        emoji: '🧭',
        model: { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', provider: 'claude-code' }
      }
      service.enqueueUserMessage('session-1', steerMessage, { messageSnapshot: continuationSnapshot })
      service.enqueueUserMessage('session-1', secondSteerMessage, { messageSnapshot: continuationSnapshot })
      expect(service.getActiveUsageContext('session-1')?.assistantMessageId).toBe('assistant-1')

      const injected = [steerMessage.id, secondSteerMessage.id]
      const onSteerInjected = connect.mock.calls[0]?.[0].onSteerInjected
      expect(onSteerInjected).toEqual(expect.any(Function))
      onSteerInjected(injected)

      const runContext = service.getActiveUsageContext('session-1')
      expect(runContext).toMatchObject({
        agentSessionId: 'session-1',
        assistantMessageId: 'assistant-1',
        source: { type: 'agent', id: 'agent-1', name: 'Original Agent', icon: '🧠' }
      })
      events.push({ type: 'steer-boundary', inputIds: injected })
      await vi.waitFor(() => expect(getEntry(service).currentTurn.taskIds).toEqual(['user-1', ...injected]))
      expect(service.getActiveUsageContext('session-1')?.assistantMessageId).toBe('assistant-1')
      events.push({ type: 'turn-complete' })
      await expect(reader.read()).resolves.toMatchObject({ done: true })
      await terminalListener(handle).onDone({ status: 'success', isTopicDone: true })
      expect(getEntry(service).runtimeState.execution.kind).toBe('idle')
      void service.closeSession('session-1')
    })

    it('settles the original run when native completion arrives before the queued placement event', async () => {
      const steerId = randomUUID()
      const events = createAsyncQueue<any>()
      const connection = {
        events: events.iterable,
        usageCapture: { owner: 'provider-calls' as const },
        send: vi.fn(),
        contextId: saveSteerInputs(userMessage(steerId)),
        threadInput: steering(vi.fn<Steer>(steering().steer.submit)),
        close: vi.fn(async () => {
          events.end()
        })
      }
      const connect = vi.fn().mockResolvedValue(connection)
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect,
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())

      const steerMessage = userMessage(steerId)
      service.enqueueUserMessage('session-1', steerMessage)
      connect.mock.calls[0]?.[0].onSteerInjected([steerMessage.id])
      expect(getEntry(service).runtimeState.execution).toMatchObject({
        kind: 'turn',
        reply: { turn: { runId: 'assistant-1', taskIds: ['user-1', steerMessage.id] } }
      })

      events.push({ type: 'turn-complete' })
      await expect(reader.read()).resolves.toMatchObject({ done: true })
      void terminalListener(handle).onDone({ status: 'success', isTopicDone: true })
      const execution = getEntry(service).runtimeState.execution
      expect(execution.kind).toBe('idle')

      void service.closeSession('session-1')
    })

    it('streams post-steer updates and usage through the original run', async () => {
      const steerId = randomUUID()
      const events = createAsyncQueue<any>()
      const connection = {
        events: events.iterable,
        usageCapture: {
          owner: 'agent-sdk',
          credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'key-***' },
          providerId: 'claude-code',
          providerName: 'Claude Code',
          source: null,
          frozenModels: [
            {
              modelId: 'claude-sonnet-4-5',
              apiModelId: 'claude-sonnet-4-5',
              modelName: 'Claude Sonnet',
              pricingSnapshot: null,
              aliases: ['claude-sonnet-4-5']
            }
          ]
        },
        send: vi.fn(),
        contextId: saveSteerInputs(userMessage(steerId)),
        threadInput: steering(vi.fn<Steer>(steering().steer.submit)),
        close: vi.fn(async () => {
          events.end()
        })
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: vi.fn().mockResolvedValue(connection),
        validateSession: vi.fn()
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const stream = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: new AbortController().signal
      })
      const reader = stream.getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalledOnce())

      // Pre-steer chunk → routed to A1a (the original turn's stream).
      events.push(turnUsage(1))
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'message-metadata', messageMetadata: { totalTokens: 1 } },
        done: false
      })

      events.push({ type: 'response-start', responseId: 'pre-steer-request' })
      events.push({
        type: 'usage',
        invocation: {
          requestId: 'claude-agent:pre-steer-request',
          responseId: 'pre-steer-request',
          model: 'claude-sonnet-4-5',
          messageAssociation: 'current-turn',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
        }
      })
      await vi.waitFor(() =>
        expect(mocks.recordUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            requestId: 'claude-agent:pre-steer-request',
            context: expect.objectContaining({
              messageRef: { kind: 'agent-session', id: 'assistant-1' }
            })
          })
        )
      )

      service.enqueueUserMessage('session-1', userMessage(steerId))
      events.push({ type: 'steer-boundary', inputIds: [steerId] })
      events.push(turnUsage(2))
      await expect(reader.read()).resolves.toMatchObject({
        value: { type: 'message-metadata', messageMetadata: { totalTokens: 2 } },
        done: false
      })
      expect(getEntry(service).currentTurn.runId).toBe('assistant-1')
      expect(getEntry(service).currentTurn.turnId).toBe(handle.turnId)
      events.push({ type: 'response-start', responseId: 'post-steer-request' })
      events.push({
        type: 'usage',
        invocation: {
          requestId: 'claude-agent:post-steer-request',
          responseId: 'post-steer-request',
          model: 'claude-sonnet-4-5',
          messageAssociation: 'current-turn',
          usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 }
        }
      })
      await vi.waitFor(() =>
        expect(mocks.recordUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            requestId: 'claude-agent:post-steer-request',
            context: expect.objectContaining({ messageRef: { kind: 'agent-session', id: 'assistant-1' } })
          })
        )
      )
      events.push({ type: 'turn-complete' })
      await expect(reader.read()).resolves.toMatchObject({ done: true })
      void service.closeSession('session-1')
    })
  })

  it('admits a steer-flagged turn with a system-reminder and consumes the flag (invariant 7)', async () => {
    const events = createAsyncQueue<any>()
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      })
    }
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect: vi.fn().mockResolvedValue(connection),
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    // Mark this turn as a steer drain, as `startNextTurn` does from `pendingTurn.steer`.
    getEntry(service).currentTurn.systemReminder = true
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()

    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith({ message: userMessage('user-1'), systemReminder: true })
    )
    void service.closeSession('session-1')
  })

  it('flags a mid-turn follow-up as a steer (system-reminder) while a turn is live', async () => {
    const events = createAsyncQueue<any>()
    const connection = {
      events: events.iterable,
      send: vi.fn(),
      interrupt: vi.fn(),
      close: vi.fn(async () => {
        events.end()
      })
    }
    runtimeDriverRegistry.register({
      type: 'test-runtime',
      connect: vi.fn().mockResolvedValue(connection),
      validateSession: vi.fn()
    })
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    const stream = openChunkStream(service, {
      sessionId: 'session-1',
      turnId: handle.turnId,
      signal: new AbortController().signal
    })
    const reader = stream.getReader()
    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalled())

    // Arrives while the first turn is live → flagged as a steer.
    service.enqueueUserMessage('session-1', userMessage('user-2'))
    expect(getEntry(service).pendingTurns[0]?.steer).toBe(true)
    void service.closeSession('session-1')
    await reader.cancel().catch(() => undefined)
  })

  it.each(['stop', 'shutdown', 'app-shutdown'] as const)(
    'retires a durable owner after %s with the correct cancellation state',
    async (action) => {
      const events = createAsyncQueue<any>()
      const cancellation = createDeferred<void>()
      let cancelled = false
      let closed: boolean | undefined
      const connection: AgentRuntimeConnection = {
        events: events.iterable,
        send: async () => {},
        reconcile: async () => 'current',
        interrupt: async () => {
          await cancellation.promise
          cancelled = true
        },
        close: vi.fn(async () => {
          closed = cancelled
          events.end()
        })
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: async () => connection,
        validateSession: async () => {}
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const controller = new AbortController()
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: controller.signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await vi.waitFor(() => expect(getEntry(service).connection).toBe(connection))
      if (action === 'stop') {
        const connectionLoop = getEntry(service).connectionLoop
        controller.abort('agent-runtime-interrupt')
        expect(service.inspect('session-1')).toBeUndefined()
        events.push(turnUsage(9))
        await Promise.resolve()
        expect(closed).toBeUndefined()
        cancellation.resolve()
        await connectionLoop
        await vi.waitFor(() => expect(closed).toBe(true))
      } else {
        if (action === 'app-shutdown') controller.abort('app-shutdown')
        await service.closeSession('session-1')
        expect(closed).toBe(false)
      }
      await reader.cancel().catch(() => undefined)
    }
  )

  it.each(['stop', 'shutdown', 'stop with failed cleanup'] as const)(
    'preserves %s intent until a pending connection returns',
    async (action) => {
      const connecting = createDeferred<void>()
      const connected = createDeferred<AgentRuntimeConnection>()
      let cancelled = false
      let closed: boolean | undefined
      const connection: AgentRuntimeConnection = {
        ...createAsyncQueue<AgentRuntimeEvent>(() => {
          closed = cancelled
        }),
        send: async () => {},
        reconcile: async () => 'current',
        interrupt: async () => {
          cancelled = true
        }
      }
      runtimeDriverRegistry.register({
        type: 'test-runtime',
        connect: () => {
          connecting.resolve()
          return connected.promise
        },
        validateSession: async () => {}
      })
      const service = new AgentSessionRuntimeService()
      const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
      const controller = new AbortController()
      const reader = openChunkStream(service, {
        sessionId: 'session-1',
        turnId: handle.turnId,
        signal: controller.signal
      }).getReader()
      await expect(reader.read()).resolves.toMatchObject({ value: { type: 'start' }, done: false })
      await connecting.promise
      if (action === 'stop with failed cleanup')
        mocks.cacheDeleteShared.mockImplementationOnce(() => {
          throw new Error('cache cleanup failed')
        })
      controller.abort(action === 'shutdown' ? 'app-shutdown' : 'agent-runtime-interrupt')
      const closing = service.closeSession('session-1')
      expect(service.inspect('session-1')).toBeUndefined()
      expect(closed).toBeUndefined()
      connected.resolve(connection)
      await closing
      expect(closed).toBe(action !== 'shutdown')
      await vi.waitFor(() => expect(() => service.assertSessionEditable('session-1')).not.toThrow())
      await reader.cancel().catch(() => undefined)
    }
  )

  it.each([false, true])(
    'attempts teardown after interruption rejects and retains both errors when close fails: %s',
    async (closeFails) => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const interruptError = new Error('cancellation unconfirmed')
      const closeError = new Error('teardown failed')
      let released = false
      const connection = {
        events: [],
        send: async () => {},
        interrupt: async () => {
          throw interruptError
        },
        close: async () => {
          released = true
          if (closeFails) throw closeError
        }
      }
      getEntry(service).connection = connection
      await service.closeSession('session-1', true)
      expect(released).toBe(true)
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Agent runtime connection close failed',
        expect.objectContaining({
          sessionId: 'session-1',
          error: closeFails ? expect.objectContaining({ errors: [interruptError, closeError] }) : interruptError
        })
      )
      connection.close = async () => {}
      await service.closeSessionForArchive('session-1')
      expect(() => service.assertSessionEditable('session-1')).not.toThrow()
    }
  )

  it('persists errored assistant turns with the latest resume token', async () => {
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })
    getEntry(service).lastResumeToken = 'resume-init'

    const result: StreamErrorResult = {
      status: 'error',
      isTopicDone: true,
      error: { name: 'Error', message: 'boom', stack: 'Error: boom' },
      finalMessage: { id: 'assistant-1', role: 'assistant', parts: [] }
    }
    await persistenceListener(handle).onError(result)

    expect(result.persistence).toEqual({
      status: 'saved',
      message: {
        messageId: 'assistant-1',
        messageRevision: '1767225600000',
        historyRevision: '1767225601000'
      }
    })

    expect(result.failure).toEqual({
      message: 'boom',
      retryable: false,
      failure: { version: 1, reasonCode: 'unknown', source: { layer: 'runtime' }, context: {} }
    })
    expect(mocks.saveMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeAnchor: undefined,
        sessionId: 'session-1',
        nativeThreadId: 'resume-init',
        partBody: expect.any(MessagePartBody),
        message: expect.objectContaining({
          id: 'assistant-1',
          role: 'assistant',
          status: 'error',
          data: {},
          modelId: 'claude-code::claude-sonnet-4-5'
        })
      }),
      { publishDataChange: true }
    )
    expect([...(mocks.saveMessage.mock.lastCall![0].partBody as MessagePartBody).parts()]).toEqual([
      {
        type: 'data-error',
        data: { name: 'Error', message: 'boom', stack: 'Error: boom', executionFailure: result.failure }
      }
    ])
  })

  it('persists an active turn with the model captured when that turn began', async () => {
    const service = new AgentSessionRuntimeService()
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })

    await (service as any).handleAgentUpdated(
      'agent-1',
      { model: switchedModelId },
      { id: 'agent-1', model: switchedModelId }
    )

    const result: StreamDoneResult = {
      status: 'success',
      isTopicDone: true,
      finalMessage: { id: 'assistant-1', role: 'assistant', parts: [{ type: 'text', text: 'done' }] }
    }
    await persistenceListener(handle).onDone(result)

    expect(result.persistence).toEqual({
      status: 'saved',
      message: {
        messageId: 'assistant-1',
        messageRevision: '1767225600000',
        historyRevision: '1767225601000'
      }
    })

    expect(mocks.saveMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeAnchor: undefined,
        sessionId: 'session-1',
        partBody: expect.any(MessagePartBody),
        message: expect.objectContaining({
          id: 'assistant-1',
          role: 'assistant',
          status: 'success',
          data: {},
          modelId: 'claude-code::claude-sonnet-4-5'
        })
      }),
      { publishDataChange: true }
    )
    expect([...(mocks.saveMessage.mock.lastCall![0].partBody as MessagePartBody).parts()]).toEqual([
      { type: 'text', text: 'done' }
    ])
  })

  it('exempts explicit /compact turns from empty-turn downgrade but downgrades normal and headless empty turns', async () => {
    const service = new AgentSessionRuntimeService()
    const compactHandle = service.beginTurn({
      ...baseTurnInput,
      userMessage: {
        ...userMessage('user-compact'),
        data: { parts: [{ type: 'text', text: '/compact focus on tests' }] }
      }
    })
    const compactResult: StreamDoneResult = { status: 'success', isTopicDone: true, anchorMessageId: 'assistant-1' }
    await persistenceListener(compactHandle).onDone(compactResult)
    expect(compactResult.downgradedError).toBeUndefined()
    expect(mocks.saveMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ status: 'success' })
      }),
      expect.anything()
    )

    const headlessHandle = service.beginTurn({
      ...baseTurnInput,
      sessionId: 'session-2',
      topicId: 'agent-session:session-2',
      assistantMessageId: 'assistant-2',
      headless: true,
      userMessage: {
        ...userMessage('user-headless'),
        data: { parts: [{ type: 'text', text: '/compact' }] }
      }
    })
    const headlessResult: StreamDoneResult = { status: 'success', isTopicDone: true, anchorMessageId: 'assistant-2' }
    await persistenceListener(headlessHandle).onDone(headlessResult)
    expect(headlessResult.downgradedError?.error).toMatchObject({ i18nKey: 'turn.no_content', errorSource: 'local' })
    expect(mocks.saveMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ status: 'error' })
      }),
      expect.anything()
    )
  })

  it('advances markTurnTerminal on onError even when isTopicDone is false during chained handoff', () => {
    const service = new AgentSessionRuntimeService()
    const markTurnTerminalSpy = vi.spyOn(service, 'markTurnTerminal')
    const handle = service.beginTurn({ ...baseTurnInput, userMessage: userMessage('user-1') })

    void terminalListener(handle).onError({
      status: 'error',
      error: { name: 'TurnTerminalError', message: 'empty', stack: null, i18nKey: 'turn.no_content' },
      isTopicDone: false
    })

    expect(markTurnTerminalSpy).toHaveBeenCalledWith('session-1', 'error', handle.turnId)
  })

  it('starts queued turns with runtime request metadata and assistant seed', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    entry.lastResumeToken = 'resume-1'
    entry.currentTurn.activeToolIds.add('tool-1')
    service.markTurnTerminal('session-1', 'success')
    entry.pendingTurns.push({ message: userMessage('user-2'), reasoningEffort: 'high', fastMode: false })

    await (service as any).startNextTurn(entry)

    expect(mocks.saveMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        parentId: 'user-2',
        partBody: expect.any(MessagePartBody),
        message: {
          id: expect.any(String),
          messageSnapshot: undefined,
          role: 'assistant',
          status: 'pending',
          data: {},
          modelId: 'claude-code::claude-sonnet-4-5'
        }
      }),
      { publishDataChange: true }
    )
    expect(mocks.startRuntimeTurn).toHaveBeenCalledWith({
      taskIds: ['user-2'],
      topicId: 'agent-session:session-1',
      modelId: 'claude-code::claude-sonnet-4-5',
      rootSpan: expect.anything(),
      request: {
        conversation: { id: 'session-1', topicId: 'agent-session:session-1' },
        trigger: 'submit-message',
        messageId: getEntry(service).currentTurn.runId,
        messages: [
          { id: 'user-2', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
          { id: getEntry(service).currentTurn.runId, role: 'assistant', parts: [] }
        ],
        reasoningEffort: 'high',
        runtime: { kind: 'agent-session', sessionId: 'session-1', turnId: expect.any(String) }
      },
      abortController: expect.any(AbortController),
      listeners: [
        expect.objectContaining({ id: expect.stringContaining('persistence:agents-db:') }),
        expect.objectContaining({ id: 'agent-runtime:session-1' }),
        expect.objectContaining({ id: 'persistence:trace:agent-session:session-1' })
      ]
    })
    const request = mocks.startRuntimeTurn.mock.calls[0][0].request
    expect(request.messageId).toBe(request.messages[1].id)
    // The session trace id is cached on the entry and reused for every turn (container-scoped trace).
    expect(getEntry(service).sessionTraceId).toBe('a'.repeat(32))
  })

  it.each([
    { headless: false, delivery: false, expectedModel: switchedModelId },
    { headless: true, delivery: false, expectedModel: baseTurnInput.modelId },
    { headless: true, delivery: true, expectedModel: switchedModelId }
  ])(
    'resolves queued headless=$headless delivery=$delivery against the proper current model',
    async ({ headless, delivery, expectedModel }) => {
      const service = new AgentSessionRuntimeService()
      service.beginTurn(baseTurnInput)
      const entry = getEntry(service)
      service.markTurnTerminal('session-1', 'success')
      const message = userMessage('user-2')
      if (delivery) message.delivery = { status: 'accepted', senderSessionId: 'sender-session' }
      entry.pendingTurns.push({ message, reasoningEffort: 'default', fastMode: false, headless })
      mocks.getAgent.mockReturnValue({ id: 'agent-1', type: 'test-runtime', model: baseTurnInput.modelId })
      mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1', model: switchedModelId })
      mocks.saveMessage.mockClear()
      mocks.startRuntimeTurn.mockClear()
      await (service as any).startNextTurn(entry)
      expect(mocks.saveMessage.mock.lastCall?.[0]).toMatchObject({ message: { modelId: expectedModel } })
      expect(mocks.startRuntimeTurn).toHaveBeenCalledWith(expect.objectContaining({ modelId: expectedModel }))
      mocks.getSessionById.mockReturnValue(undefined)
    }
  )

  it('starts queued turns with the latest agent model after a model edit', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    service.markTurnTerminal('session-1', 'success')
    entry.pendingTurns.push({ message: userMessage('user-2'), reasoningEffort: 'default', fastMode: false })

    await (service as any).handleAgentUpdated(
      'agent-1',
      { model: switchedModelId },
      { id: 'agent-1', model: switchedModelId }
    )
    mocks.getAgent.mockReturnValue({ id: 'agent-1', type: 'test-runtime', model: switchedModelId })
    mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1', model: null })
    await (service as any).startNextTurn(entry)

    expect(mocks.saveMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        parentId: 'user-2',
        partBody: expect.any(MessagePartBody),
        message: {
          id: expect.any(String),
          messageSnapshot: undefined,
          role: 'assistant',
          status: 'pending',
          data: {},
          modelId: switchedModelId
        }
      }),
      { publishDataChange: true }
    )
    expect(mocks.startRuntimeTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: switchedModelId
      })
    )
  })

  it('reconciles a queued follow-up snapshot to the model that runs after a mid-queue model edit', async () => {
    const service = new AgentSessionRuntimeService()
    // Submit-time snapshot: author + the model as it was when the follow-up was queued.
    const followUpSnapshot = {
      id: 'agent-1',
      name: 'My Agent',
      emoji: '🤖',
      model: { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', provider: 'claude-code' }
    } as any

    service.beginTurn(baseTurnInput)
    service.enqueueUserMessage('session-1', userMessage('user-2'), { messageSnapshot: followUpSnapshot })

    // User switches the agent model before the queued follow-up drains — the runtime runs the LATEST model.
    await (service as any).handleAgentUpdated(
      'agent-1',
      { model: switchedModelId },
      { id: 'agent-1', model: switchedModelId, modelName: 'Claude Opus' }
    )
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'test-runtime',
      model: switchedModelId,
      modelName: 'Claude Opus'
    })

    service.markTurnTerminal('session-1', 'success')
    await new Promise((resolve) => setTimeout(resolve, 0))

    const assistantSave = mocks.saveMessage.mock.calls
      .map((call) => call[0].message)
      .filter((m: any) => m.role === 'assistant')
      .at(-1)

    // Row modelId, the started runtime model, and the snapshot's nested model all agree on the new model;
    // the frozen author (name/emoji) is preserved.
    expect(assistantSave?.modelId).toBe(switchedModelId)
    expect(assistantSave?.messageSnapshot).toEqual({
      id: 'agent-1',
      name: 'My Agent',
      emoji: '🤖',
      model: { id: 'claude-opus-4-5', name: 'Claude Opus', provider: 'claude-code' }
    })
    expect(mocks.startRuntimeTurn).toHaveBeenCalledWith(expect.objectContaining({ modelId: switchedModelId }))
  })

  it('does not drain a queued turn onto a stale deleted model; surfaces an error and settles', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    service.markTurnTerminal('session-1', 'success')
    entry.pendingTurns.push({ message: userMessage('user-2'), reasoningEffort: 'default', fastMode: false })

    // The model was deleted while user-2 sat queued: its `user_model` row is gone and `agent.model` is
    // FK-nulled, but no agent update fires — the entry still caches the deleted model. The drain must
    // re-read the live model and bail, not stamp/start a turn with the stale deleted `entry.modelId`.
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: null })
    mocks.saveMessage.mockClear()
    mocks.startRuntimeTurn.mockClear()

    await (service as any).startNextTurn(entry)

    // No assistant turn is saved or started on the stale model, the renderer learns the queued
    // follow-up can't run, and the queue is drained (its user rows stay resendable).
    expect(mocks.saveMessage).not.toHaveBeenCalled()
    expect(mocks.startRuntimeTurn).not.toHaveBeenCalled()
    // The prior turn kept this topic's stream alive for the continuation (willContinueTopic), skipping
    // its terminal lifecycle — so the held stream must be terminalized/evicted, not merely error-broadcast
    // (a bare broadcast would leave its status cache stuck `streaming` and the stream re-attachable).
    expect(mocks.terminateHeldTopicStream).toHaveBeenCalledWith(
      'agent-session:session-1',
      baseTurnInput.modelId,
      expect.anything()
    )
    expect(mocks.broadcastTopicError).not.toHaveBeenCalled()
    expect(getEntry(service).pendingTurns).toEqual([])
  })

  it('does not consume a queued turn when startNextTurn runs before runtime ownership is idle', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const pendingTurn = {
      message: userMessage('user-2'),
      reasoningEffort: 'default',
      knowledgeBaseIds: [],
      fastMode: false
    }
    entry.pendingTurns.push(pendingTurn)
    const execution = entry.runtimeState.execution
    mocks.getAgent.mockClear()
    mocks.saveMessage.mockClear()
    mocks.applicationGet.mockClear()
    mocks.startRuntimeTurn.mockClear()
    mocks.terminateHeldTopicStream.mockClear()
    mocks.broadcastTopicError.mockClear()

    await (service as any).startNextTurn(entry)

    expect(entry.runtimeState.execution).toBe(execution)
    expect(entry.pendingTurns).toEqual([pendingTurn])
    expect(mocks.getAgent).not.toHaveBeenCalled()
    expect(mocks.saveMessage).not.toHaveBeenCalled()
    expect(mocks.applicationGet).not.toHaveBeenCalled()
    expect(mocks.startRuntimeTurn).not.toHaveBeenCalled()
    expect(mocks.terminateHeldTopicStream).not.toHaveBeenCalled()
    expect(mocks.broadcastTopicError).not.toHaveBeenCalled()
    void service.closeSession('session-1')
  })

  it('surfaces the error and settles the turn when the next-turn placeholder save rejects (R3)', async () => {
    const service = new AgentSessionRuntimeService()
    service.beginTurn(baseTurnInput)
    const entry = getEntry(service)
    const queued = userMessage('user-2')
    service.markTurnTerminal('session-1', 'success')
    entry.pendingTurns.push({ message: queued, reasoningEffort: 'default', fastMode: false })

    const saveError = new Error('db down')
    mocks.saveMessage.mockImplementationOnce(() => {
      throw saveError
    })

    // The placeholder save failed: re-queuing would just fail again and the idle TTL would
    // silently clear it, so the message is dropped, the failure is surfaced to the live renderer,
    // and the turn is settled to `error` (not left silently idle).
    await expect((service as any).startNextTurn(entry)).resolves.toBeUndefined()

    expect(entry.pendingTurns).toEqual([])
    expect(mocks.startRuntimeTurn).not.toHaveBeenCalled()
    expect(mocks.terminateHeldTopicStream).toHaveBeenCalledWith(
      entry.topicId,
      entry.modelId,
      expect.objectContaining({ message: expect.stringContaining('db down') })
    )
    expect(mocks.broadcastTopicError).not.toHaveBeenCalled()
    expect(service.isSessionBusy('session-1')).toBe(false)
  })

  it('fires onLocalSessionUpdated, prepares window-free local controls, enforces confirmation checks, and handles setSessionModel', async () => {
    const { agentSessionService: sessionSvc } = await import('@data/services/AgentSessionService')
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-local', type: 'local', name: 'Local ACP', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-local', name: 'Workspace', path: '/workspace', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'session-1',
        agentId: 'agent-local',
        workspaceId: 'ws-local',
        type: 'conversation',
        name: 'Local Session',
        orderKey: 'a0'
      })
      .run()
    const getConversationSpy = vi.spyOn(sessionSvc, 'getConversationById').mockReturnValue({
      id: 'session-1',
      agentId: 'agent-local',
      workspace: { path: '/workspace' }
    } as never)
    mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-local', workspace: { path: '/workspace' } })
    mocks.getAgent.mockReturnValue({
      id: 'agent-local',
      type: 'local',
      model: null,
      localRuntime: { providerId: 'provider-acp', presetId: 'opencode', enabled: true, args: [], env: {} }
    })

    const liveInfo = {
      models: [
        { id: 'model-a', name: 'Model A' },
        { id: 'model-b', name: 'Model B' }
      ],
      activeModel: { id: 'model-a', name: 'Model A' },
      images: true,
      resume: true,
      configOptions: [
        {
          id: 'allow_all',
          name: 'Allow All',
          type: 'boolean' as const,
          currentValue: false,
          confirmationValue: true
        },
        {
          id: 'risk_mode',
          name: 'Risk Mode',
          type: 'select' as const,
          currentValue: 'safe',
          options: [
            { value: 'safe', name: 'Safe' },
            { value: 'danger', name: 'Danger', requiresConfirmation: true as const }
          ]
        }
      ],
      thoughtLevel: {
        id: 'acp-effort',
        application: 'session' as const,
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'high', name: 'High' }
        ]
      }
    }
    const selectModel = vi.fn(async (modelId: string) => {
      liveInfo.activeModel = { id: modelId, name: modelId }
      return liveInfo
    })
    const syncLocalModelTarget = vi.fn()
    const setConfigOption = vi.fn(async (configId: string, value: string | boolean) => {
      const opt = liveInfo.configOptions.find((item) => item.id === configId)
      if (opt && opt.type === 'boolean' && typeof value === 'boolean') opt.currentValue = value
      if (opt && opt.type === 'select' && typeof value === 'string') opt.currentValue = value
      return liveInfo
    })
    const setThoughtLevel = vi.fn(async (_id: string, val: string) => {
      liveInfo.thoughtLevel.currentValue = val
      return liveInfo
    })
    const updateLocalModelSpy = vi.spyOn(sessionSvc, 'updateLocalModel').mockImplementation(
      () =>
        ({
          id: 'session-1',
          agentId: 'agent-local',
          workspace: { path: '/workspace' }
        }) as never
    )
    const getLocalModelSpy = vi.spyOn(sessionSvc, 'getLocalModel').mockReturnValue(undefined)
    const connectionQueue = createAsyncQueue<any>()
    const connectSpy = vi.fn().mockResolvedValue({
      ...connectionQueue,
      reconcile: vi.fn().mockResolvedValue('current'),
      localRuntime: { providerId: 'provider-acp', presetId: 'opencode', enabled: true, args: [], env: {} },
      localSessionInfo: liveInfo,
      selectModel,
      syncLocalModelTarget,
      setConfigOption,
      setThoughtLevel
    })

    runtimeDriverRegistry.register({
      type: 'local',
      getExecutionId: () => 'runtime:agent-local',
      commands: () => ({ liveCatalog: 'push' }),
      connect: connectSpy,
      validateSession: vi.fn()
    })

    const service = new AgentSessionRuntimeService()
    const localEvents: Array<{ sessionId: string; view: LocalAgentSessionView }> = []
    const sub = service.onLocalSessionUpdated((event) => localEvents.push(event))

    try {
      // Pre-saved effort override with empty configId replays on first connect.
      service.saveLocalSessionEffortOverride('session-1', { configId: '', value: 'high' })

      const view = await service.prepareLocalSessionControls('session-1')
      expect(view.info?.activeModel?.id).toBe('model-a')
      expect(setThoughtLevel).toHaveBeenCalledWith('acp-effort', 'high')
      expect(localEvents.some((e) => e.sessionId === 'session-1')).toBe(true)

      // Finding #5: in-place mutation of connection.localSessionInfo must not suppress subsequent local-session-info events.
      const countBeforeMutation = localEvents.length
      liveInfo.thoughtLevel.currentValue = 'default'
      // oxlint-disable-next-line no-restricted-globals -- Mirror AcpConnection emitting a cloned snapshot after mutating localSessionInfo in place.
      connectionQueue.push({ type: 'local-session-info', info: structuredClone(liveInfo) })
      await vi.waitFor(() => {
        expect(localEvents.length).toBeGreaterThan(countBeforeMutation)
      })
      expect(localEvents.at(-1)?.view.info?.thoughtLevel?.currentValue).toBe('default')

      // Full access confirmation check in owner layer.
      expect(() => service.assertFullAccessConfirmation('bypassPermissions')).toThrow(/confirmation/i)
      expect(() => service.assertFullAccessConfirmation('bypassPermissions', true)).not.toThrow()
      expect(() => service.assertFullAccessConfirmation('auto')).not.toThrow()

      // Risk confirmation for boolean confirmationValue & select requiresConfirmation.
      await expect(
        service.setLocalConfigOption('session-1', 'allow_all', true, { enforceRiskConfirmation: true })
      ).rejects.toThrow(/confirm/i)
      await service.setLocalConfigOption('session-1', 'allow_all', true, {
        enforceRiskConfirmation: true,
        confirmedRisk: true
      })
      expect(setConfigOption).toHaveBeenCalledWith('allow_all', true)

      await expect(
        service.setLocalConfigOption('session-1', 'risk_mode', 'danger', { enforceRiskConfirmation: true })
      ).rejects.toThrow(/confirm/i)
      await service.setLocalConfigOption('session-1', 'risk_mode', 'danger', {
        enforceRiskConfirmation: true,
        confirmedRisk: true
      })
      expect(setConfigOption).toHaveBeenCalledWith('risk_mode', 'danger')

      // Finding #10: live ACP setSessionModel calls selectModel, updates DB via updateLocalModel, and syncs connection target.
      await service.setSessionModel('session-1', { kind: 'local', selection: { kind: 'native', modelId: 'model-b' } })
      expect(selectModel).toHaveBeenCalledWith('model-b')
      expect(updateLocalModelSpy).toHaveBeenCalledWith('session-1', { kind: 'native', modelId: 'model-b' })
      expect(syncLocalModelTarget).toHaveBeenCalledWith({ kind: 'native', modelId: 'model-b' })

      // Finding #6: Desktop selectLocalSessionModel syncs persisted override via updateLocalModel (not setLocalModel).
      updateLocalModelSpy.mockClear()
      syncLocalModelTarget.mockClear()
      getLocalModelSpy.mockReturnValue({ kind: 'native', modelId: 'model-b' })
      await service.selectLocalSessionModel('session-1', 'model-a')
      expect(updateLocalModelSpy).toHaveBeenCalledWith('session-1', { kind: 'native', modelId: 'model-a' })
      expect(syncLocalModelTarget).toHaveBeenCalledWith({ kind: 'native', modelId: 'model-a' })
    } finally {
      sub.dispose()
      getConversationSpy.mockRestore()
      updateLocalModelSpy.mockRestore()
      getLocalModelSpy.mockRestore()
      await service.closeSession('session-1')
    }
  })

  it('returns immediately from prepareLocalSessionControls for built-in and non-ACP local sessions without connecting', async () => {
    const { agentSessionService: sessionSvc } = await import('@data/services/AgentSessionService')
    const connectSpy = vi.fn()
    runtimeDriverRegistry.register({
      type: 'local',
      getExecutionId: () => 'runtime:agent-non-acp',
      commands: () => ({}),
      connect: connectSpy,
      validateSession: vi.fn()
    })

    const getConversationSpy = vi.spyOn(sessionSvc, 'getConversationById').mockReturnValue({
      id: 'session-non-acp',
      agentId: 'agent-non-acp',
      workspace: { path: '/workspace' }
    } as never)
    mocks.getSessionById.mockReturnValue({
      id: 'session-non-acp',
      agentId: 'agent-non-acp',
      workspace: { path: '/workspace' }
    })

    const service = new AgentSessionRuntimeService()
    try {
      // Built-in agent returns idle view immediately without connecting or throwing.
      mocks.getAgent.mockReturnValue({
        id: 'agent-non-acp',
        type: 'claude-code',
        model: baseTurnInput.modelId
      })
      const builtinView = await service.prepareLocalSessionControls('session-non-acp')
      expect(builtinView.info).toBeNull()
      expect(connectSpy).not.toHaveBeenCalled()

      // Non-ACP Local (codex, claude, cursor) returns idle view immediately without connecting.
      for (const presetId of ['codex', 'claude', 'cursor'] as const) {
        mocks.getAgent.mockReturnValue({
          id: 'agent-non-acp',
          type: 'local',
          model: null,
          localRuntime: { providerId: `provider-${presetId}`, presetId, enabled: true, args: [], env: {} }
        })
        const localView = await service.prepareLocalSessionControls('session-non-acp')
        expect(localView.info).toBeNull()
        expect(connectSpy).not.toHaveBeenCalled()
      }
    } finally {
      getConversationSpy.mockRestore()
    }
  })

  it('restores persisted idle Cursor effort overrides through real CursorConnection.setThoughtLevel on first connect, and matches Claude alias overrides across resolvedModel', async () => {
    const { CursorConnection } = await import('@main/ai/runtime/cursor/CursorConnection')

    // 1. Real CursorConnection first-connect restore: canonicalized dynamic parameter id ('reasoning_effort') reaches CursorConnection.setThoughtLevel.
    const cursorConfig = {
      providerId: 'provider-cursor',
      presetId: 'cursor' as const,
      enabled: true,
      nativeModel: 'composer',
      args: [],
      env: {}
    }
    const cursorConn = new CursorConnection('session-cursor-restore', 'agent-cursor', cursorConfig, {
      kind: 'new',
      providerId: 'provider-cursor',
      env: {},
      encryptedEnv: null,
      model: { kind: 'native', modelId: 'composer' },
      sessionModelOverride: false
    })
    cursorConn.localSessionInfo.activeModel = { id: 'composer' }
    cursorConn.localSessionInfo.thoughtLevel = {
      id: 'reasoning_effort',
      modelId: 'composer',
      application: 'next-turn',
      currentValue: 'low',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'xhigh', name: 'Extra high' }
      ]
    }
    vi.spyOn(cursorConn, 'reconcile').mockResolvedValue('current')
    const setThoughtSpy = vi.spyOn(cursorConn, 'setThoughtLevel')

    mocks.getSessionById.mockReturnValue({
      id: 'session-cursor-restore',
      agentId: 'agent-cursor',
      workspace: { id: 'ws-1', path: '/workspace', type: 'user' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-cursor',
      type: 'local',
      model: null,
      localRuntime: cursorConfig
    })
    runtimeDriverRegistry.register({
      type: 'local',
      getExecutionId: () => 'runtime:agent-cursor',
      commands: () => ({ liveCatalog: 'push' }),
      connect: vi.fn().mockResolvedValue(cursorConn),
      validateSession: vi.fn()
    })

    const service = new AgentSessionRuntimeService()
    try {
      service.setIdleLocalThoughtLevel('session-cursor-restore', {
        configId: 'reasoning_effort',
        value: 'xhigh',
        modelId: 'composer'
      })
      await service.refreshSessionCommands('session-cursor-restore')
      expect(setThoughtSpy).toHaveBeenCalledWith('reasoning_effort', 'xhigh')
      expect(cursorConn.localSessionInfo.thoughtLevel?.currentValue).toBe('xhigh')
    } finally {
      await service.closeSession('session-cursor-restore')
    }

    // 2. Claude alias modelId ('sonnet') restores cleanly onto a live connection whose activeModel/thoughtLevel resolved to 'claude-sonnet-5'.
    const claudeInfo = {
      models: [{ id: 'sonnet', name: 'Sonnet', resolvedModel: 'claude-sonnet-5' }],
      activeModel: { id: 'claude-sonnet-5' },
      images: true,
      resume: true,
      thoughtLevel: {
        id: 'claude-effort',
        application: 'session' as const,
        modelId: 'claude-sonnet-5',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'high', name: 'High' }
        ]
      }
    }
    const claudeSetThought = vi.fn(async (_id: string, val: string) => {
      claudeInfo.thoughtLevel.currentValue = val
      return claudeInfo
    })
    mocks.getSessionById.mockReturnValue({
      id: 'session-claude-alias',
      agentId: 'agent-claude-alias',
      workspace: { id: 'ws-1', path: '/workspace', type: 'user' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-claude-alias',
      type: 'local',
      model: null,
      localRuntime: {
        providerId: 'provider-claude',
        presetId: 'claude',
        enabled: true,
        nativeModel: 'sonnet',
        args: [],
        env: {}
      }
    })
    runtimeDriverRegistry.register({
      type: 'local',
      getExecutionId: () => 'runtime:agent-claude-alias',
      commands: () => ({ liveCatalog: 'push' }),
      connect: vi.fn().mockResolvedValue({
        ...createAsyncQueue<any>(),
        reconcile: vi.fn().mockResolvedValue('current'),
        localSessionInfo: claudeInfo,
        setThoughtLevel: claudeSetThought
      }),
      validateSession: vi.fn()
    })

    try {
      service.setIdleLocalThoughtLevel('session-claude-alias', {
        configId: 'claude-effort',
        value: 'high',
        modelId: 'sonnet'
      })
      await service.refreshSessionCommands('session-claude-alias')
      expect(claudeSetThought).toHaveBeenCalledWith('claude-effort', 'high')
      expect(claudeInfo.thoughtLevel.currentValue).toBe('high')
    } finally {
      await service.closeSession('session-claude-alias')
    }

    // 3. Idle ACP cachedInfo reflects wildcard configId ('') saved during agent.sessions.create before first connect.
    const { recordAcpCapabilities } = await import('@main/ai/runtime/acp/AcpCapabilityCache')
    const acpConfig = {
      providerId: 'provider-acp-wildcard',
      presetId: 'opencode' as const,
      enabled: true,
      nativeModel: 'opencode-a',
      args: [],
      env: {}
    }
    recordAcpCapabilities(acpConfig, {
      models: [{ id: 'opencode-a', name: 'OpenCode A' }],
      activeModel: { id: 'opencode-a', name: 'OpenCode A' },
      images: true,
      resume: true,
      thoughtLevel: {
        id: 'acp-effort',
        modelId: 'opencode-a',
        application: 'session',
        currentValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }
        ]
      }
    })
    mocks.getSessionById.mockReturnValue({
      id: 'session-acp-wildcard',
      agentId: 'agent-acp-wildcard',
      workspace: { id: 'ws-1', path: '/workspace', type: 'user' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-acp-wildcard',
      type: 'local',
      model: null,
      localRuntime: acpConfig
    })
    service.saveLocalSessionEffortOverride('session-acp-wildcard', { configId: '', value: 'high' })
    const idleAcpView = service.getLocalSessionView('session-acp-wildcard')
    expect(idleAcpView.info).toBeNull()
    expect(idleAcpView.cachedInfo?.thoughtLevel?.currentValue).toBe('high')
  })
})

function turnUsage(totalTokens: number): Extract<AgentRuntimeEvent, { type: 'message-metadata' }> {
  return { type: 'message-metadata', messageMetadata: { totalTokens, stats: { totalTokens } } }
}

function openChunkStream(
  service: InstanceType<typeof AgentSessionRuntimeService>,
  input: Parameters<InstanceType<typeof AgentSessionRuntimeService>['openTurnStream']>[0]
) {
  const source = service.openTurnStream(input)
  if (source.kind !== 'messages') throw new Error('Expected message source')
  return source.stream.pipeThrough(
    new TransformStream({
      transform(event, controller) {
        if (event.type === 'control') controller.enqueue(event.chunk)
        else if (event.type === 'error') controller.error(event.error)
      }
    })
  )
}
