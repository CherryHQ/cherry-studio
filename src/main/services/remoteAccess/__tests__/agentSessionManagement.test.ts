import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  agentCheckpointPageSchema as legacyPageSchema,
  agentEventBatchSchema as legacyBatchSchema,
  applyAgentEvents as applyLegacyEvents,
  installAgentCheckpoint as installLegacyCheckpoint
} from '@cherrystudio/remote-protocol-v0/agent'
import {
  type AgentCheckpointPage,
  type AgentEventBatch,
  type AgentProjection,
  applyAgentEvents,
  installAgentCheckpoint
} from '@cherrystudio/remote-protocol/agent'
import type { SecureChannel } from '@cherrystudio/remote-transport'
import { agentTable } from '@data/db/schemas/agent'
import { agentChannelSessionTable, agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { writeTaskSessionReuse } from '@data/services/AgentTaskService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { pinService } from '@data/services/PinService'
import { AgentJobsService } from '@main/ai/agents/AgentJobsService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { BaseService, type Disposable } from '@main/core/lifecycle'
import type { UpdateJobScheduleDto } from '@shared/data/api/schemas/jobs'

import { RemoteAgentHub } from '../agentJournal'
import { sha256 } from '../agentQueries'
import { AttachmentPresenceService } from '../AttachmentPresenceService'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'
import { attachSessionSyncBridge } from '../sessionSyncBridge'

const fake = vi.hoisted(() => ({
  busyTopics: new Set<string>(),
  busyRuntimeSessions: new Set<string>(),
  manager: {
    isWriteQuiesced: false,
    withDispatchLock: vi.fn(async (_topic: string, run: () => Promise<unknown>) => run()),
    hasLiveStream: (topicId: string) => fake.busyTopics.has(topicId),
    hasUnsettledTopicWork: (topicId: string) => fake.busyTopics.has(topicId),
    addListener: () => false,
    abortAndDrain: vi.fn(async () => {})
  },
  runtime: {
    getSessionBusyState: (sessionId: string) => ({ busy: fake.busyRuntimeSessions.has(sessionId) }),
    changeWorkspace: async <T>(_id: string, commit: () => T | Promise<T>) => commit(),
    cancelSessionForks: async () => {},
    closeSession: async () => {},
    closeSessionForArchive: async () => {},
    recoverSessionForks: async () => {}
  },
  terminal: {
    changeWorkspace: async <T>(_id: string, commit: () => T | Promise<T>) => commit(),
    closeConversation: async () => [],
    prepareReopenConversation: async () => {},
    reopenConversation: async () => {}
  },
  workspaceStorage: {
    restoreWorkspaces: async <T>(_workspaces: unknown[], commit: () => T) => commit(),
    purgeWorkspace: async () => true
  },
  jobManager: {
    suspendQueue: () => ({ dispose() {} }),
    enqueueTx: vi.fn(),
    cancel: vi.fn(async () => {}),
    waitForLocalExecution: vi.fn(async () => true),
    syncJobScheduleTimerById: vi.fn(),
    updateJobScheduleTx: (tx: DbOrTx, id: string, patch: UpdateJobScheduleDto) =>
      jobScheduleService.updateTx(tx, id, patch)
  },
  delegation: { cancelOwnedBy: async () => {} },
  delivery: { drainSessionQueues: async () => {}, kick() {} },
  channelManager: { pause: () => ({ dispose() {} }), reconcileAgent: vi.fn() },
  agentImport: { pause: () => ({ dispose() {} }) }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiStreamManager: fake.manager,
    AgentSessionRuntimeService: fake.runtime,
    TerminalService: fake.terminal,
    AgentWorkspaceStorageService: fake.workspaceStorage,
    JobManager: fake.jobManager,
    AgentDelegationService: fake.delegation,
    AgentSessionDeliveryService: fake.delivery,
    ChannelManager: fake.channelManager,
    AgentImportService: fake.agentImport
  } as never)
})

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10))
const integrity = { sha256 }

function makeChannel(remoteIdentity: string, notifications: unknown[]): SecureChannel {
  return {
    remoteIdentity,
    protocolVersion: 1,
    offeredVersions: [1],
    async read() {
      throw new Error('Unused')
    },
    async write(value) {
      notifications.push(value)
    },
    async close() {},
    abort() {}
  }
}

describe('remote agent session management (#30655)', () => {
  const dbh = setupTestDatabase()
  const notifications: unknown[] = []
  let hub: RemoteAgentHub
  let bridge: Disposable
  let connection: RemoteConnection
  let lifecycle: AgentLifecycleService
  let workspaceId: string
  let secondWorkspaceId: string
  let sessionId: string

  const call = async (method: string, params: unknown): Promise<any> => {
    const response = (await connection.rpc.receive(
      { jsonrpc: '2.0', id: randomUUID(), method, params },
      undefined
    )) as { result?: unknown; error?: unknown }
    if (response.error) {
      throw Object.assign(new Error(), response.error, { message: `${method}: ${JSON.stringify(response.error)}` })
    }
    return response.result
  }

  const subscribeAndActivate = async (targetSessionId: string) => {
    const prepared = await call('agent.sessions.subscribe', { sessionId: targetSessionId })
    expect(prepared.mode).toBe('checkpoint')
    const pages: AgentCheckpointPage[] = []
    for (let cursor: string | undefined; ;) {
      const page: AgentCheckpointPage = await call('agent.checkpoints.read', {
        subscriptionId: prepared.subscriptionId,
        checkpointId: prepared.checkpoint.checkpointId,
        ...(cursor ? { pageCursor: cursor } : {})
      })
      pages.push(page)
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    await call('agent.subscriptions.activate', {
      subscriptionId: prepared.subscriptionId,
      appliedCursor: prepared.checkpoint.cursor
    })
    await tick()
    return { subscriptionId: prepared.subscriptionId as string, checkpoint: prepared.checkpoint, pages }
  }

  beforeEach(async () => {
    notifications.length = 0
    fake.busyTopics.clear()
    fake.busyRuntimeSessions.clear()
    fake.manager.isWriteQuiesced = false
    BaseService.resetInstances()

    lifecycle = new AgentLifecycleService()
    const presence = new AttachmentPresenceService()
    MockApplicationUtils.setService('AgentLifecycleService', lifecycle)
    MockApplicationUtils.setService('AttachmentPresenceService', presence)

    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-1',
        type: 'claude-code',
        name: 'Primary Agent',
        instructions: '',
        model: null,
        orderKey: 'a0'
      })
      .run()

    workspaceId = agentWorkspaceService.findOrCreateByPath('/tmp/remote-sessions-ws-1', { name: 'Workspace One' }).id
    secondWorkspaceId = agentWorkspaceService.findOrCreateByPath('/tmp/remote-sessions-ws-2', {
      name: 'Workspace Two'
    }).id

    sessionId = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Initial Session',
      description: 'Searchable description note',
      workspace: { type: 'user', workspaceId }
    }).id

    hub = new RemoteAgentHub()
    bridge = attachSessionSyncBridge(hub)

    const { device } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Phone',
      platform: 'ios',
      peerIdentity: 'phone-1',
      capabilities: ['agent']
    })

    connection = new RemoteConnection(
      makeChannel('phone-1', notifications),
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop-1', endpoints: [], relay: null })
    )
    await call('connection.hello', { protocolVersions: [1] })
    await call('connection.authenticate', { deviceId: device.id })
  })

  afterEach(() => {
    connection.dispose()
    bridge.dispose()
    hub.dispose()
    BaseService.resetInstances()
    vi.restoreAllMocks()
  })

  it('projects pinned, completedAt, linkedSource, lastActivityAt and batch-queries pins without N+1', async () => {
    const task = jobScheduleService.create({
      type: 'agent.task',
      name: 'Daily Report',
      trigger: { kind: 'interval', ms: 60_000 },
      catchUpPolicy: { kind: 'skip-missed' },
      jobInputTemplate: { agentId: 'agent-1', prompt: 'run', workspace: { type: 'system' } }
    })
    const scheduledSession = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Scheduled Run',
      workspace: { type: 'user', workspaceId }
    })
    dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, task.id, scheduledSession.id))

    const channelSession = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Channel Chat',
      workspace: { type: 'user', workspaceId }
    })
    dbh.db
      .insert(agentChannelTable)
      .values({
        id: 'channel-1',
        agentId: 'agent-1',
        type: 'telegram',
        name: 'Bot',
        config: {},
        workspace: { type: 'system' },
        isActive: true
      })
      .run()
    dbh.db
      .insert(agentChannelSessionTable)
      .values({
        channelId: 'channel-1',
        conversationId: 'chat-1',
        sessionId: channelSession.id,
        isActive: true
      })
      .run()

    pinService.pin({ entityType: 'session', entityId: scheduledSession.id })

    const batchSpy = vi.spyOn(pinService, 'getPinnedEntityIds')
    const singleSpy = vi.spyOn(pinService, 'isPinned')

    const list = await call('agent.sessions.list', {})
    expect(batchSpy).toHaveBeenCalledTimes(1)
    expect(singleSpy).not.toHaveBeenCalled()

    const byId = new Map<string, any>(list.items.map((item: any) => [item.sessionId, item]))
    expect(byId.get(scheduledSession.id)).toMatchObject({
      pinned: true,
      completedAt: null,
      linkedSource: 'scheduled'
    })
    expect(byId.get(scheduledSession.id).lastActivityAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(byId.get(scheduledSession.id).deletedAt).toBeUndefined()

    expect(byId.get(channelSession.id)).toMatchObject({
      pinned: false,
      completedAt: null,
      linkedSource: 'channel'
    })

    const { session: fetchedScheduled } = await call('agent.sessions.get', { sessionId: scheduledSession.id })
    expect(fetchedScheduled).toMatchObject({
      sessionId: scheduledSession.id,
      pinned: true,
      completedAt: null,
      linkedSource: 'scheduled'
    })
  })

  it('supports agent.sessions.update for rename, pin, complete, atomic combos, and live v0-compatible sync', async () => {
    const { checkpoint, pages } = await subscribeAndActivate(sessionId)
    const before = (await call('agent.sessions.get', { sessionId })).session

    // Pin + complete preserves updatedAt and emits live session.updated.
    const { session: pinnedCompleted } = await call('agent.sessions.update', {
      sessionId,
      pinned: true,
      completed: true
    })
    expect(pinnedCompleted.pinned).toBe(true)
    expect(pinnedCompleted.completedAt).toEqual(expect.any(String))
    expect(pinnedCompleted.updatedAt).toBe(before.updatedAt)

    // Repeat call is idempotent for both pin and completed (must preserve original completedAt).
    await tick()
    const { session: repeated } = await call('agent.sessions.update', {
      sessionId,
      pinned: true,
      completed: true
    })
    expect(repeated.pinned).toBe(true)
    expect(repeated.completedAt).toBe(pinnedCompleted.completedAt)
    expect(repeated.updatedAt).toBe(before.updatedAt)

    // Manual rename + uncomplete + unpin in one atomic call preserves updatedAt / historyRevision.
    await tick()
    const { session: renamed } = await call('agent.sessions.update', {
      sessionId,
      title: 'Renamed Manually',
      pinned: false,
      completed: false
    })
    expect(renamed.title).toBe('Renamed Manually')
    expect(renamed.pinned).toBe(false)
    expect(renamed.completedAt).toBeNull()
    expect(renamed.updatedAt).toBe(before.updatedAt)
    expect(renamed.historyRevision).toBe(before.historyRevision)
    expect(renamed.idleRevision).toBe(before.idleRevision)
    expect(agentSessionService.getConversationById(sessionId).isNameManuallyEdited).toBe(true)

    // Desktop-side pin change also syncs to remote subscribers via pinService.onPinChanged.
    pinService.pin({ entityType: 'session', entityId: sessionId })
    await tick()

    const eventBatches = notifications
      .filter((n: any) => n?.method === 'agent.events')
      .map((n: any) => n.params as AgentEventBatch)
    const sessionUpdates = eventBatches
      .flatMap((batch) => batch.events)
      .filter((event) => event.kind === 'session.updated')
    expect(sessionUpdates.length).toBeGreaterThanOrEqual(3)
    expect(sessionUpdates.at(-1)?.payload).toMatchObject({
      sessionId,
      title: 'Renamed Manually',
      pinned: true,
      completedAt: null
    })

    // v0 compatibility: checkpoint pages and event batches containing new optional fields apply cleanly.
    const legacyPages = pages.map((page) => legacyPageSchema.parse(page))
    const installed = installLegacyCheckpoint(checkpoint, legacyPages, {}, integrity)
    expect(installed.ok).toBe(true)
    if (installed.ok) {
      let projection = installed.projection
      for (const batch of eventBatches) {
        const parsedBatch = legacyBatchSchema.parse(batch)
        const applied = applyLegacyEvents(projection, parsedBatch, {}, integrity)
        expect(applied.ok).toBe(true)
        if (applied.ok) projection = applied.projection
      }
      expect(projection.session.title).toBe('Renamed Manually')
    }

    // Missing / background / orphan sessions return NOT_FOUND.
    await expect(call('agent.sessions.update', { sessionId: 'missing', pinned: true })).rejects.toMatchObject({
      data: { reason: 'NOT_FOUND' }
    })
    const bg = agentSessionService.create(
      { agentId: 'agent-1', name: 'BG', workspace: { type: 'user', workspaceId } },
      'background'
    )
    await expect(call('agent.sessions.update', { sessionId: bg.id, pinned: true })).rejects.toMatchObject({
      data: { reason: 'NOT_FOUND' }
    })
  })

  it('supports agent.sessions.setWorkspace on empty sessions and enforces conflict, spoofing, and pause guards', async () => {
    // Switch empty session from registered -> system -> registered.
    const toSystem = await call('agent.sessions.setWorkspace', {
      sessionId,
      workspace: { kind: 'system' }
    })
    expect(toSystem.session.workspaceKind).toBe('system')
    const systemWorkspaceId = toSystem.session.workspaceId

    // System workspace spoofed as registered must fail with NOT_FOUND.
    await expect(
      call('agent.sessions.setWorkspace', {
        sessionId,
        workspace: { kind: 'registered', id: systemWorkspaceId }
      })
    ).rejects.toMatchObject({ data: { reason: 'NOT_FOUND' } })

    // Unknown registered workspace fails with NOT_FOUND.
    await expect(
      call('agent.sessions.setWorkspace', {
        sessionId,
        workspace: { kind: 'registered', id: 'nonexistent-workspace' }
      })
    ).rejects.toMatchObject({ data: { reason: 'NOT_FOUND' } })

    // Valid registered workspace succeeds.
    const toSecond = await call('agent.sessions.setWorkspace', {
      sessionId,
      workspace: { kind: 'registered', id: secondWorkspaceId }
    })
    expect(toSecond.session).toMatchObject({
      workspaceId: secondWorkspaceId,
      workspaceKind: 'registered'
    })

    // Idempotent repeat on same workspace succeeds.
    const sameAgain = await call('agent.sessions.setWorkspace', {
      sessionId,
      workspace: { kind: 'registered', id: secondWorkspaceId }
    })
    expect(sameAgain.session.workspaceId).toBe(secondWorkspaceId)

    // Lifecycle write-pause maps to TARGET_UNAVAILABLE.
    const hold = lifecycle.pauseIngress('test-pause')
    try {
      await expect(
        call('agent.sessions.setWorkspace', { sessionId, workspace: { kind: 'system' } })
      ).rejects.toMatchObject({ data: { reason: 'TARGET_UNAVAILABLE' } })
    } finally {
      hold.dispose()
    }

    // Once a message exists, workspace changes fail with CONFLICT.
    agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: randomUUID(), role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'hi' }] } }
    })
    await expect(
      call('agent.sessions.setWorkspace', { sessionId, workspace: { kind: 'system' } })
    ).rejects.toMatchObject({ data: { reason: 'CONFLICT' } })
  })

  it('filters agent.sessions.list by search, inTrash, taskId+inTrash, and excludes orphans', async () => {
    const second = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Release Checklist',
      workspace: { type: 'user', workspaceId }
    })
    const trashed = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Trashed Release Note',
      workspace: { type: 'user', workspaceId }
    })
    agentSessionService.delete(trashed.id)

    // Insert an active orphan and a trashed orphan directly in SQLite.
    const activeOrphanId = 'orphan-active'
    const trashedOrphanId = 'orphan-trashed'
    dbh.sqlite
      .prepare(
        `INSERT INTO agent_session
        (id, name, agent_id, workspace_id, order_key, last_activity_at, created_at, updated_at, deleted_at)
        VALUES (?, 'Release Orphan Active', NULL, ?, 'a0', 100, 100, 100, NULL),
               (?, 'Release Orphan Trashed', NULL, ?, 'a1', 100, 100, 100, 500)`
      )
      .run(activeOrphanId, workspaceId, trashedOrphanId, workspaceId)

    // Search matches name & description and excludes orphans and trashed sessions.
    const byName = await call('agent.sessions.list', { search: 'Release' })
    expect(byName.items.map((s: any) => s.sessionId)).toEqual([second.id])

    const byDescription = await call('agent.sessions.list', { search: 'description note' })
    expect(byDescription.items.map((s: any) => s.sessionId)).toEqual([sessionId])

    // Active pagination skips orphans without returning short pages.
    const page1 = await call('agent.sessions.list', { limit: 1 })
    expect(page1.items).toHaveLength(1)
    expect(page1.nextCursor).toBeTruthy()
    const page2 = await call('agent.sessions.list', { limit: 1, cursor: page1.nextCursor })
    expect(page2.items).toHaveLength(1)
    expect([page1.items[0].sessionId, page2.items[0].sessionId].sort()).toEqual([sessionId, second.id].sort())

    // inTrash lists only trashed sessions with an agentId and projects deletedAt.
    const trashList = await call('agent.sessions.list', { inTrash: true })
    expect(trashList.items.map((s: any) => s.sessionId)).toEqual([trashed.id])
    expect(trashList.items[0].deletedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    // inTrash + search works together.
    const trashSearch = await call('agent.sessions.list', { inTrash: true, search: 'Release' })
    expect(trashSearch.items.map((s: any) => s.sessionId)).toEqual([trashed.id])

    // inTrash + taskId returns an empty page.
    const task = jobScheduleService.create({
      type: 'agent.task',
      name: 'Task',
      trigger: { kind: 'interval', ms: 60_000 },
      catchUpPolicy: { kind: 'skip-missed' },
      jobInputTemplate: { agentId: 'agent-1', prompt: 'go', workspace: { type: 'system' } }
    })
    dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, task.id, second.id))
    expect(await call('agent.sessions.list', { taskId: task.id, search: 'Checklist' })).toMatchObject({
      items: [expect.objectContaining({ sessionId: second.id })]
    })
    expect(await call('agent.sessions.list', { taskId: task.id, inTrash: true })).toEqual({
      items: [],
      nextCursor: null
    })
  })

  it('soft-deletes and restores sessions with busy/pause guards, subscription reset, fresh epoch, and command idempotency', async () => {
    const { subscriptionId, checkpoint: initialCheckpoint } = await subscribeAndActivate(sessionId)
    const oldEpoch = initialCheckpoint.cursor.streamEpoch
    pinService.pin({ entityType: 'session', entityId: sessionId })

    // Busy session delete returns rejected receipt with CONFLICT.
    fake.busyTopics.add(`agent-session:${sessionId}`)
    const busyReceipt = await call('agent.sessions.delete', { commandId: randomUUID(), sessionId })
    expect(busyReceipt).toMatchObject({
      status: 'rejected',
      error: { reason: 'CONFLICT' }
    })
    fake.busyTopics.clear()

    // Write-pause delete returns rejected receipt with TARGET_UNAVAILABLE.
    const pauseHold = lifecycle.pauseIngress('backup')
    const pausedDelete = await call('agent.sessions.delete', { commandId: randomUUID(), sessionId })
    expect(pausedDelete).toMatchObject({
      status: 'rejected',
      error: { reason: 'TARGET_UNAVAILABLE' }
    })
    pauseHold.dispose()

    // Soft-delete succeeds, evicts journal, resets active subscription, and supports idempotent replay.
    const deleteCmdId = randomUUID()
    const deleteReceipt = await call('agent.sessions.delete', { commandId: deleteCmdId, sessionId })
    expect(deleteReceipt).toMatchObject({
      status: 'applied',
      sessionId,
      result: { sessionId, deletedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }
    })
    await tick()

    // Active subscription received RESET_REQUIRED and subsequent subscribe returns NOT_FOUND.
    expect(notifications).toContainEqual({
      jsonrpc: '2.0',
      method: 'agent.subscriptions.resetRequired',
      params: { subscriptionId, reason: 'RESET_REQUIRED' }
    })
    await expect(call('agent.sessions.subscribe', { sessionId })).rejects.toMatchObject({
      data: { reason: 'NOT_FOUND' }
    })

    // Pin was purged on delete, session moved to trash.
    expect(pinService.isPinned('session', sessionId)).toBe(false)
    expect((await call('agent.sessions.list', { inTrash: true })).items.map((s: any) => s.sessionId)).toEqual([
      sessionId
    ])

    // Replay same commandId returns identical recorded receipt; different body returns IDEMPOTENCY_CONFLICT.
    expect(await call('agent.sessions.delete', { commandId: deleteCmdId, sessionId })).toEqual(deleteReceipt)
    await expect(
      call('agent.sessions.delete', { commandId: deleteCmdId, sessionId: 'other-session' })
    ).rejects.toMatchObject({ data: { reason: 'IDEMPOTENCY_CONFLICT' } })

    // Deleting an already-trashed session with a new commandId rejects with NOT_FOUND.
    expect(await call('agent.sessions.delete', { commandId: randomUUID(), sessionId })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })

    // Restore under write-pause rejects with TARGET_UNAVAILABLE.
    const restorePause = lifecycle.pauseIngress('backup')
    expect(await call('agent.sessions.restore', { commandId: randomUUID(), sessionId })).toMatchObject({
      status: 'rejected',
      error: { reason: 'TARGET_UNAVAILABLE' }
    })
    restorePause.dispose()

    // Restore rejects when owning agent is trashed.
    dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, 'agent-1')).run()
    expect(await call('agent.sessions.restore', { commandId: randomUUID(), sessionId })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })
    dbh.db.update(agentTable).set({ deletedAt: null }).where(eq(agentTable.id, 'agent-1')).run()

    // Restore succeeds with applied receipt and idempotent replay.
    const restoreCmdId = randomUUID()
    const restoreReceipt = await call('agent.sessions.restore', { commandId: restoreCmdId, sessionId })
    expect(restoreReceipt).toMatchObject({
      status: 'applied',
      sessionId,
      result: { sessionId }
    })
    expect(await call('agent.sessions.restore', { commandId: restoreCmdId, sessionId })).toEqual(restoreReceipt)
    await expect(
      call('agent.sessions.restore', { commandId: restoreCmdId, sessionId: 'other-session' })
    ).rejects.toMatchObject({ data: { reason: 'IDEMPOTENCY_CONFLICT' } })

    // Restoring an active session with a fresh commandId rejects with NOT_FOUND.
    expect(await call('agent.sessions.restore', { commandId: randomUUID(), sessionId })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })

    // Subscribing after restore yields a fresh streamEpoch.
    const afterRestore = await subscribeAndActivate(sessionId)
    expect(afterRestore.checkpoint.cursor.streamEpoch).not.toBe(oldEpoch)
    const { session: restoredSummary } = await call('agent.sessions.get', { sessionId })
    expect(restoredSummary.deletedAt).toBeUndefined()
  })

  it('rejects delete and restore on background and orphan sessions', async () => {
    const bg = agentSessionService.create(
      { agentId: 'agent-1', name: 'Background', workspace: { type: 'user', workspaceId } },
      'background'
    )
    expect(await call('agent.sessions.delete', { commandId: randomUUID(), sessionId: bg.id })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })
    agentSessionService.delete(bg.id)
    expect(await call('agent.sessions.restore', { commandId: randomUUID(), sessionId: bg.id })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })

    const orphanId = 'orphan-session-id'
    dbh.sqlite
      .prepare(
        `INSERT INTO agent_session
        (id, name, agent_id, workspace_id, order_key, last_activity_at, created_at, updated_at)
        VALUES (?, 'Orphan', NULL, ?, 'z0', 100, 100, 100)`
      )
      .run(orphanId, workspaceId)
    expect(await call('agent.sessions.delete', { commandId: randomUUID(), sessionId: orphanId })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })
    dbh.db.update(agentSessionTable).set({ deletedAt: 500 }).where(eq(agentSessionTable.id, orphanId)).run()
    expect(await call('agent.sessions.restore', { commandId: randomUUID(), sessionId: orphanId })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })
  })

  it('keeps remote history and catalog in sync after a desktop branch switch', async () => {
    const parentId = agentSessionMessageService.captureHead(sessionId)
    const [original, edited] = ['original', 'edited'].map((text) =>
      agentSessionMessageService.saveMessage({
        sessionId,
        parentId,
        message: { id: randomUUID(), role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
      })
    )
    const { checkpoint } = await subscribeAndActivate(sessionId)
    const { catalogEpoch, catalogRevision } = await call('agent.catalog.sync', {})
    const list = (historyRevision: string) => call('agent.messages.list', { sessionId, historyRevision })
    expect((await list(checkpoint.historyRevision)).items).toMatchObject([{ messageId: original.id }])
    notifications.length = 0

    agentSessionMessageService.selectBranch(sessionId, edited.id)
    await tick()

    const committed = notifications
      .filter((n: any) => n.method === 'agent.events')
      .flatMap((n: any) => (n.params as AgentEventBatch).events)
      .find((event) => event.kind === 'history.committed')
    expect((await list(committed?.payload.historyRevision ?? checkpoint.historyRevision)).items).toMatchObject([
      { messageId: edited.id }
    ])
    expect(await call('agent.catalog.sync', { catalogEpoch, sinceRevision: catalogRevision })).toMatchObject({
      changed: true,
      changedSessionIds: [sessionId]
    })
  })

  it('preserves historyRevision and valid history paging across remote renames and metadata updates', async () => {
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: randomUUID(),
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'persisted history item' }] }
      }
    })
    const { checkpoint, pages } = await subscribeAndActivate(sessionId)
    const installed = installAgentCheckpoint(checkpoint, pages, {}, integrity)
    expect(installed.ok).toBe(true)
    if (!installed.ok) throw new Error(installed.reason)
    let projection = installed.projection
    const initialHistoryRevision = projection.session.historyRevision
    const initialIdleRevision = projection.session.idleRevision

    notifications.length = 0
    await tick()
    const { session: renamed } = await call('agent.sessions.update', {
      sessionId,
      title: 'Renamed Without Bumping Revision'
    })
    await tick()

    expect(renamed.historyRevision).toBe(initialHistoryRevision)
    expect(renamed.idleRevision).toBe(initialIdleRevision)

    const batches = notifications
      .filter((n: any) => n?.method === 'agent.events')
      .map((n: any) => n.params as AgentEventBatch)
    const sessionUpdatedEvents = batches
      .flatMap((batch) => batch.events)
      .filter((event) => event.kind === 'session.updated')
    expect(sessionUpdatedEvents).toHaveLength(1)
    expect(sessionUpdatedEvents[0].payload).toMatchObject({
      sessionId,
      title: 'Renamed Without Bumping Revision',
      historyRevision: initialHistoryRevision,
      idleRevision: initialIdleRevision
    })

    for (const batch of batches) {
      const applied = applyAgentEvents(projection, batch, {}, integrity)
      expect(applied.ok).toBe(true)
      if (applied.ok) projection = applied.projection
    }
    expect(projection.session.historyRevision).toBe(initialHistoryRevision)
    expect(projection.session.idleRevision).toBe(initialIdleRevision)

    // Paging with the retained historyRevision advertised by session.updated must succeed (no REVISION_EXPIRED).
    const history = await call('agent.messages.list', {
      sessionId,
      historyRevision: projection.session.historyRevision
    })
    expect(history.items.map((item: any) => item.messageId)).toContain(saved.id)
    expect((await call('agent.sessions.get', { sessionId })).session.historyRevision).toBe(initialHistoryRevision)
  })

  it('live-syncs linkedSource when deleting a task with retained conversations or unbinding task reuse', async () => {
    const drainProjection = (current: AgentProjection): AgentProjection => {
      let projection = current
      const batches = notifications
        .splice(0)
        .filter((n: any) => n?.method === 'agent.events')
        .map((n: any) => n.params as AgentEventBatch)
      for (const batch of batches) {
        const applied = applyAgentEvents(projection, batch, {}, integrity)
        expect(applied.ok).toBe(true)
        if (applied.ok) projection = applied.projection
      }
      return projection
    }

    // 1. Deleting a scheduled task while retaining conversations (default Desktop option) clears linkedSource live.
    const deleteTask = jobScheduleService.create({
      type: 'agent.task',
      name: 'Morning Brief',
      trigger: { kind: 'interval', ms: 60_000 },
      catchUpPolicy: { kind: 'skip-missed' },
      jobInputTemplate: { agentId: 'agent-1', prompt: 'brief', workspace: { type: 'system' } }
    })
    const retainedSession = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Retained Scheduled Chat',
      workspace: { type: 'user', workspaceId }
    })
    dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, deleteTask.id, retainedSession.id))

    const retainedSub = await subscribeAndActivate(retainedSession.id)
    const retainedInstalled = installAgentCheckpoint(retainedSub.checkpoint, retainedSub.pages, {}, integrity)
    expect(retainedInstalled.ok).toBe(true)
    if (!retainedInstalled.ok) throw new Error(retainedInstalled.reason)
    let retainedProjection = retainedInstalled.projection
    expect(retainedProjection.session.linkedSource).toBe('scheduled')
    const retainedRevision = retainedProjection.session.historyRevision

    notifications.length = 0
    await lifecycle.deleteTaskWithSessions(deleteTask.id)
    await tick()

    retainedProjection = drainProjection(retainedProjection)
    expect(retainedProjection.session.linkedSource).toBeUndefined()
    expect(retainedProjection.session.historyRevision).toBe(retainedRevision)
    await expect(
      call('agent.messages.list', { sessionId: retainedSession.id, historyRevision: retainedRevision })
    ).resolves.toMatchObject({ items: [] })

    // 2. Unbinding a delivered conversation from a reusing task transitions linkedSource to 'scheduled' live.
    const jobsService = new AgentJobsService()
    const boundDeliveredSession = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Delivered Bound Chat',
      workspace: { type: 'user', workspaceId }
    })
    const reuseTask = jobScheduleService.create({
      type: 'agent.task',
      name: 'Hourly Sync',
      trigger: { kind: 'interval', ms: 60_000 },
      catchUpPolicy: { kind: 'skip-missed' },
      jobInputTemplate: {
        agentId: 'agent-1',
        prompt: 'sync',
        timeoutMinutes: 10,
        workspace: { type: 'user', workspaceId },
        reuseRevision: 0
      },
      metadata: writeTaskSessionReuse(undefined, { enabled: true, revision: 0 })
    })
    dbh.db.transaction((tx) => {
      agentTaskConversationService.bindTx(tx, reuseTask.id, boundDeliveredSession.id)
      agentTaskConversationService.linkTx(tx, reuseTask.id, boundDeliveredSession.id)
    })

    const boundSub = await subscribeAndActivate(boundDeliveredSession.id)
    const boundInstalled = installAgentCheckpoint(boundSub.checkpoint, boundSub.pages, {}, integrity)
    expect(boundInstalled.ok).toBe(true)
    if (!boundInstalled.ok) throw new Error(boundInstalled.reason)
    let boundProjection = boundInstalled.projection
    expect(boundProjection.session.linkedSource).toBeUndefined()
    const boundRevision = boundProjection.session.historyRevision

    notifications.length = 0
    jobsService.updateTask('agent-1', reuseTask.id, { reuseSession: false })
    await tick()

    boundProjection = drainProjection(boundProjection)
    expect(boundProjection.session.linkedSource).toBe('scheduled')
    expect(boundProjection.session.historyRevision).toBe(boundRevision)
  })

  it('rejects unauthenticated and non-agent-grant devices across all session management RPCs', async () => {
    const requests: Array<[string, Record<string, unknown>]> = [
      ['agent.sessions.update', { sessionId, title: 'Unauthorized Rename', pinned: true, completed: true }],
      ['agent.sessions.setWorkspace', { sessionId, workspace: { kind: 'system' } }],
      ['agent.sessions.delete', { commandId: randomUUID(), sessionId }],
      ['agent.sessions.restore', { commandId: randomUUID(), sessionId }],
      ['agent.sessions.list', { search: 'Initial', inTrash: true }]
    ]

    // 1. Unauthenticated connection (hello completed, no connection.authenticate).
    const unauthConn = new RemoteConnection(
      makeChannel('unauth-phone', []),
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop-1', endpoints: [], relay: null })
    )
    try {
      await unauthConn.rpc.receive(
        { jsonrpc: '2.0', id: 1, method: 'connection.hello', params: { protocolVersions: [1] } },
        undefined
      )
      for (const [method, params] of requests) {
        expect(
          await unauthConn.rpc.receive({ jsonrpc: '2.0', id: randomUUID(), method, params }, undefined)
        ).toMatchObject({
          error: { data: { reason: 'UNAUTHENTICATED' } }
        })
      }
    } finally {
      unauthConn.dispose()
    }

    // 2. Authenticated device paired without the 'agent' capability.
    const { device: configDevice } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Config Only',
      platform: 'ios',
      peerIdentity: 'config-only-phone',
      capabilities: ['configuration']
    })
    const configConn = new RemoteConnection(
      makeChannel('config-only-phone', []),
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop-1', endpoints: [], relay: null })
    )
    try {
      await configConn.rpc.receive(
        { jsonrpc: '2.0', id: 1, method: 'connection.hello', params: { protocolVersions: [1] } },
        undefined
      )
      expect(
        await configConn.rpc.receive(
          { jsonrpc: '2.0', id: 2, method: 'connection.authenticate', params: { deviceId: configDevice.id } },
          undefined
        )
      ).toMatchObject({ result: { deviceId: configDevice.id } })
      for (const [method, params] of requests) {
        expect(
          await configConn.rpc.receive({ jsonrpc: '2.0', id: randomUUID(), method, params }, undefined)
        ).toMatchObject({
          error: { data: { reason: 'FORBIDDEN' } }
        })
      }
    } finally {
      configConn.dispose()
    }

    // Confirm unauthorized attempts left the target session intact.
    const intact = agentSessionService.getConversationById(sessionId)
    expect(intact.name).toBe('Initial Session')
    expect(intact.completedAt).toBeNull()
    expect(intact.workspaceId).toBe(workspaceId)
    expect(pinService.isPinned('session', sessionId)).toBe(false)
  })

  it('keeps historyRevision usable for agent.messages.list after setWorkspace, Desktop rename, and auto-rename while advancing on transcript delete', async () => {
    const drainProjection = (current: AgentProjection): AgentProjection => {
      let projection = current
      const batches = notifications
        .splice(0)
        .filter((n: any) => n?.method === 'agent.events')
        .map((n: any) => n.params as AgentEventBatch)
      for (const batch of batches) {
        const applied = applyAgentEvents(projection, batch, {}, integrity)
        expect(applied.ok).toBe(true)
        if (applied.ok) projection = applied.projection
      }
      return projection
    }

    // 1. Empty session: agent.sessions.setWorkspace advances idleRevision without invalidating historyRevision.
    const emptySub = await subscribeAndActivate(sessionId)
    const emptyInstalled = installAgentCheckpoint(emptySub.checkpoint, emptySub.pages, {}, integrity)
    expect(emptyInstalled.ok).toBe(true)
    if (!emptyInstalled.ok) throw new Error(emptyInstalled.reason)
    let projection = emptyInstalled.projection
    const emptyHistoryRevision = projection.session.historyRevision
    const emptyIdleRevision = projection.session.idleRevision

    notifications.length = 0
    await tick()
    const { session: switched } = await call('agent.sessions.setWorkspace', {
      sessionId,
      workspace: { kind: 'registered', id: secondWorkspaceId }
    })
    await tick()

    projection = drainProjection(projection)
    expect(switched.workspaceId).toBe(secondWorkspaceId)
    expect(switched.historyRevision).toBe(emptyHistoryRevision)
    expect(switched.idleRevision).not.toBe(emptyIdleRevision)
    expect(projection.session.workspaceId).toBe(secondWorkspaceId)
    expect(projection.session.historyRevision).toBe(emptyHistoryRevision)
    expect(projection.session.idleRevision).toBe(switched.idleRevision)
    await expect(
      call('agent.messages.list', { sessionId, historyRevision: projection.session.historyRevision })
    ).resolves.toMatchObject({ items: [] })

    // 2. Non-empty session: Desktop rename and auto-rename advance idleRevision while preserving historyRevision for paging.
    await tick()
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: randomUUID(),
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'durable turn' }] }
      }
    })
    await tick()
    projection = drainProjection(projection)
    const afterMessageHistoryRevision = projection.session.historyRevision
    expect(Number(afterMessageHistoryRevision)).toBeGreaterThan(Number(emptyHistoryRevision))
    expect(projection.session.idleRevision).toBe(afterMessageHistoryRevision)

    await tick()
    const desktopRenamed = agentSessionService.update(sessionId, { name: 'Desktop Manual Title' })
    await tick()
    projection = drainProjection(projection)
    expect(projection.session.title).toBe('Desktop Manual Title')
    expect(projection.session.idleRevision).toBe(String(Date.parse(desktopRenamed.updatedAt)))
    expect(projection.session.idleRevision).not.toBe(afterMessageHistoryRevision)
    expect(projection.session.historyRevision).toBe(afterMessageHistoryRevision)
    await expect(
      call('agent.messages.list', { sessionId, historyRevision: projection.session.historyRevision })
    ).resolves.toMatchObject({ items: [expect.objectContaining({ messageId: saved.id })] })
    expect((await call('agent.sessions.get', { sessionId })).session.historyRevision).toBe(afterMessageHistoryRevision)

    await tick()
    agentSessionService.update(sessionId, { name: 'Auto Naming Title', isNameManuallyEdited: false })
    await tick()
    projection = drainProjection(projection)
    expect(projection.session.title).toBe('Auto Naming Title')
    expect(projection.session.historyRevision).toBe(afterMessageHistoryRevision)
    await expect(
      call('agent.messages.list', { sessionId, historyRevision: projection.session.historyRevision })
    ).resolves.toMatchObject({ items: [expect.objectContaining({ messageId: saved.id })] })

    await tick()
    expect(agentSessionService.updateGeneratedName(sessionId, 'Generated Summary Title')).toBe(true)
    await tick()
    projection = drainProjection(projection)
    expect(projection.session.title).toBe('Generated Summary Title')
    expect(projection.session.historyRevision).toBe(afterMessageHistoryRevision)
    await expect(
      call('agent.messages.list', { sessionId, historyRevision: projection.session.historyRevision })
    ).resolves.toMatchObject({ items: [expect.objectContaining({ messageId: saved.id })] })

    // 3. Structural transcript mutation (message deletion) monotonically advances historyRevision and expires old cursor.
    agentSessionMessageService.deleteSessionMessage(sessionId, saved.id)
    const afterDelete = (await call('agent.sessions.get', { sessionId })).session
    expect(Number(afterDelete.historyRevision)).toBeGreaterThan(Number(afterMessageHistoryRevision))
    await expect(
      call('agent.messages.list', { sessionId, historyRevision: afterMessageHistoryRevision })
    ).rejects.toMatchObject({ data: { reason: 'REVISION_EXPIRED' } })
    await expect(
      call('agent.messages.list', { sessionId, historyRevision: afterDelete.historyRevision })
    ).resolves.toMatchObject({ items: [] })
  })

  it('escapes LIKE wildcards, surfaces trashed sessions with stale pins, evicts orphaned subscriptions, and guards restore against concurrent agent archive', async () => {
    // 1. SQL LIKE wildcard escaping (%, _, \) matches literals only.
    const literal = agentSessionService.create({
      agentId: 'agent-1',
      name: '100% pass_check \\ literal',
      workspace: { type: 'user', workspaceId }
    })
    agentSessionService.create({
      agentId: 'agent-1',
      name: '100X passZcheck / other',
      workspace: { type: 'user', workspaceId }
    })
    expect((await call('agent.sessions.list', { search: '100%' })).items.map((s: any) => s.sessionId)).toEqual([
      literal.id
    ])
    expect((await call('agent.sessions.list', { search: 'pass_check' })).items.map((s: any) => s.sessionId)).toEqual([
      literal.id
    ])
    expect((await call('agent.sessions.list', { search: '\\ literal' })).items.map((s: any) => s.sessionId)).toEqual([
      literal.id
    ])

    // 2. Trashed session with a stale pin row still appears in inTrash: true and projects pinned: false.
    const stalePinSession = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Stale Pin Trash',
      workspace: { type: 'user', workspaceId }
    })
    agentSessionService.delete(stalePinSession.id)
    pinService.pin({ entityType: 'session', entityId: stalePinSession.id })
    const trashPage = await call('agent.sessions.list', { inTrash: true })
    const foundTrash = trashPage.items.find((s: any) => s.sessionId === stalePinSession.id)
    expect(foundTrash).toMatchObject({
      sessionId: stalePinSession.id,
      pinned: false,
      deletedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
    })

    // 3. restoreConversation enforces live owning agent atomically inside the restore commit (no TOCTOU window).
    const restoreRaceSession = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Restore Race',
      workspace: { type: 'user', workspaceId }
    })
    agentSessionService.delete(restoreRaceSession.id)
    const origRestoreWorkspaces = fake.workspaceStorage.restoreWorkspaces
    fake.workspaceStorage.restoreWorkspaces = async <T>(_workspaces: unknown[], commit: () => T) => {
      // Simulate owning agent being archived during the async workspace-restore window.
      dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, 'agent-1')).run()
      return commit()
    }
    try {
      const raceReceipt = await call('agent.sessions.restore', {
        commandId: randomUUID(),
        sessionId: restoreRaceSession.id
      })
      expect(raceReceipt).toMatchObject({
        status: 'rejected',
        error: { reason: 'NOT_FOUND' }
      })
      expect(agentSessionService.getDeletedAt(restoreRaceSession.id)).toBeDefined()
    } finally {
      fake.workspaceStorage.restoreWorkspaces = origRestoreWorkspaces
      dbh.db.update(agentTable).set({ deletedAt: null }).where(eq(agentTable.id, 'agent-1')).run()
    }

    // 4. Permanent agent deletion retaining conversations (orphaning them) evicts active remote subscriptions.
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-orphan-owner',
        type: 'claude-code',
        name: 'Temporary Agent',
        instructions: '',
        model: null,
        orderKey: 'a1'
      })
      .run()
    const orphanedSession = agentSessionService.create({
      agentId: 'agent-orphan-owner',
      name: 'Soon Orphaned',
      workspace: { type: 'user', workspaceId }
    })
    const { subscriptionId } = await subscribeAndActivate(orphanedSession.id)
    notifications.length = 0

    const impact = dbh.db.transaction((tx) =>
      agentService.deleteAgentStateTx(tx, 'agent-orphan-owner', {
        deleteSessions: false,
        permanent: true,
        targetState: 'active'
      })
    )
    agentService.notifyDeleted('agent-orphan-owner', impact)
    await tick()

    expect(notifications).toContainEqual({
      jsonrpc: '2.0',
      method: 'agent.subscriptions.resetRequired',
      params: { subscriptionId, reason: 'RESET_REQUIRED' }
    })
    await expect(call('agent.sessions.subscribe', { sessionId: orphanedSession.id })).rejects.toMatchObject({
      data: { reason: 'NOT_FOUND' }
    })
  })
})
