import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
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
  installAgentCheckpoint
} from '@cherrystudio/remote-protocol/agent'
import { type SecureChannel, createDeviceIdentity, deviceIdentityId } from '@cherrystudio/remote-transport'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { type DispatchDecision, toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import type { AiToolApprovalRespondResponse } from '@shared/ai/transport'

import { RemoteAgentHub } from '../agentJournal'
import { sha256 } from '../agentQueries'
import { AttachmentPresenceService } from '../AttachmentPresenceService'
import { RemoteCatalogTracker } from '../RemoteCatalogTracker'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'
import { attachSessionSyncBridge } from '../sessionSyncBridge'

const fake = vi.hoisted(() => {
  const activeSessionIds = new Set<string>()
  const activityListeners = new Set<(event: { topicId: string; active: boolean }) => void>()
  return {
    activeSessionIds,
    reset() {
      activeSessionIds.clear()
      activityListeners.clear()
    },
    fireTopicActivity(topicId: string, active: boolean) {
      const sessionId = topicId.startsWith('agent-session:') ? topicId.slice('agent-session:'.length) : undefined
      if (sessionId && !sessionId.includes('/context/')) {
        if (active) activeSessionIds.add(sessionId)
        else activeSessionIds.delete(sessionId)
      }
      for (const listener of [...activityListeners]) listener({ topicId, active })
    },
    manager: {
      hasLiveStream: (topicId: string) =>
        topicId.startsWith('agent-session:') && activeSessionIds.has(topicId.slice('agent-session:'.length)),
      hasUnsettledTopicWork: (topicId: string) =>
        topicId.startsWith('agent-session:') && activeSessionIds.has(topicId.slice('agent-session:'.length)),
      listActiveAgentSessionIds: () => [...activeSessionIds],
      onTopicActivityChanged: (listener: (event: { topicId: string; active: boolean }) => void) => {
        activityListeners.add(listener)
        return {
          dispose: () => {
            activityListeners.delete(listener)
          }
        }
      },
      addListener: () => false
    },
    runtime: {
      getSessionBusyState: () => ({ busy: false }),
      respondToolApproval: vi.fn(
        (approvalId: string, decision: DispatchDecision, anchorId?: string): AiToolApprovalRespondResponse => {
          const pending = toolApprovalRegistry.peek(approvalId)
          if (!pending) return { ok: false, reason: 'rejected' }
          if (pending.presentation === 'application') return { ok: false, reason: 'rejected' }
          if (pending.presentation === 'message' && anchorId) {
            agentSessionMessageService.applyToolApprovalDecision(
              pending.sessionId,
              anchorId,
              {
                approvalId,
                approved: decision.approved,
                ...(decision.reason !== undefined && { reason: decision.reason }),
                ...(decision.updatedInput !== undefined && { updatedInput: decision.updatedInput })
              },
              'live'
            )
          }
          toolApprovalRegistry.dispatch(approvalId, decision)
          return decision.approved ? { ok: true } : { ok: true, approved: false }
        }
      )
    }
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiStreamManager: fake.manager,
    AgentSessionRuntimeService: fake.runtime
  } as never)
})

const integrity = { sha256 }
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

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

describe('Remote attention inbox and catalog sync (#30656)', () => {
  const dbh = setupTestDatabase()
  let presence: AttachmentPresenceService | undefined
  let hub: RemoteAgentHub
  let catalogTracker: RemoteCatalogTracker
  let disposeBridge: () => void
  let connection: RemoteConnection
  let notifications: unknown[]
  let deviceId: string
  let agentId: string
  let workspaceId: string
  let sessionId: string
  let hello: { agentAttentionVersion?: number }

  const call = async (method: string, params: unknown): Promise<any> => {
    const response = (await connection.rpc.receive(
      { jsonrpc: '2.0', id: randomUUID(), method, params },
      undefined
    )) as { result?: unknown; error?: unknown }
    if (response.error) {
      throw Object.assign(new Error(`${method}: ${JSON.stringify(response.error)}`), {
        data: (response.error as { data?: unknown }).data,
        error: response.error
      })
    }
    return response.result
  }

  beforeEach(async () => {
    fake.reset()
    toolApprovalRegistry.clear('test-reset')
    fake.runtime.respondToolApproval.mockClear()

    presence ??= new AttachmentPresenceService()
    MockApplicationUtils.setService('AttachmentPresenceService', presence)

    const now = Date.now()
    agentId = `agent-${randomUUID()}`
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Primary Agent', instructions: 'help', orderKey: 'a0' })
      .run()
    workspaceId = dbh.db.transaction((tx) =>
      agentWorkspaceService.findOrCreateByPathTx(tx, `/tmp/ws-${randomUUID()}`)
    ).id
    sessionId = agentSessionService.create({
      agentId,
      name: 'Main Session',
      workspace: { type: 'user', workspaceId }
    }).id

    hub = new RemoteAgentHub()
    catalogTracker = new RemoteCatalogTracker()
    const bridge = attachSessionSyncBridge(hub, catalogTracker)
    disposeBridge = () => bridge.dispose()

    notifications = []
    const peerIdentity = deviceIdentityId(await createDeviceIdentity())
    const pairing = new RemotePairing()
    const tokens = new RemoteTokens()
    connection = new RemoteConnection(
      makeChannel(peerIdentity, notifications),
      pairing,
      tokens,
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop-1', endpoints: [], relay: null }),
      false,
      catalogTracker
    )

    hello = await call('connection.hello', { protocolVersions: [1] })
    const invitation = pairing.create()
    const claim = await call('pairing.claim', {
      invitationId: invitation.invitationId,
      invitationSecret: invitation.invitationSecret,
      deviceName: 'Phone',
      platform: 'ios',
      capabilities: ['agent']
    })
    pairing.decide(claim.claimId, ['agent'])
    const approved = await call('pairing.get', { claimId: claim.claimId })
    deviceId = approved.deviceId
    expect(now).toBeGreaterThan(0)
  })

  afterEach(() => {
    disposeBridge()
    connection.dispose()
    hub.dispose()
    toolApprovalRegistry.clear('test-reset')
    fake.reset()
    vi.restoreAllMocks()
  })

  it('advertises agentAttentionVersion: 1 in connection.hello and never sends unsolicited notifications', async () => {
    expect(hello.agentAttentionVersion).toBe(1)

    let resolvedDecision: DispatchDecision | undefined
    toolApprovalRegistry.register({
      approvalId: 'unsolicited-check',
      sessionId,
      toolCallId: 'tc-1',
      toolName: 'bash',
      originalInput: { command: 'ls' },
      presentation: 'stream',
      resolve: (decision) => {
        resolvedDecision = decision
      }
    })
    await tick()
    // Pull-based v1: no subscription means zero notifications are pushed to the connection.
    expect(notifications).toEqual([])
    expect(resolvedDecision).toBeUndefined()
  })

  it('lists an unsubscribed live approval, responds directly without allocating journals, and drops count without bumping historyRevision', async () => {
    const beforeSession = (await call('agent.sessions.get', { sessionId })).session
    expect(beforeSession.pendingInteractionCount).toBe(0)

    let decision!: DispatchDecision
    const decided = new Promise<DispatchDecision>((resolve) => {
      toolApprovalRegistry.register({
        approvalId: 'live-ap-1',
        sessionId,
        toolCallId: 'tc-live-1',
        toolName: 'bash',
        originalInput: { command: 'echo ' + 'x'.repeat(5000) },
        presentation: 'stream',
        requestedAt: 1_700_000_123_456,
        resolve: (d) => {
          decision = d
          resolve(d)
        }
      })
    })

    // Unsubscribed session: no journal exists yet.
    expect(hub.peekJournal(sessionId)).toBeUndefined()

    const listPage = await call('agent.attention.list', {})
    // Listing must NOT allocate a journal (prevents exhausting MAX_JOURNALS).
    expect(hub.peekJournal(sessionId)).toBeUndefined()
    expect(listPage.summary).toEqual({ pendingInteractionCount: 1, activeExecutionCount: 0 })
    expect(listPage.items).toHaveLength(1)
    const item = listPage.items[0]
    expect(item).toMatchObject({
      kind: 'interaction',
      sessionId,
      agentId,
      sessionTitle: 'Main Session',
      interaction: {
        interactionId: 'live-ap-1',
        toolCallId: 'tc-live-1',
        toolName: 'bash',
        status: 'pending',
        hasForm: true
      }
    })
    // Compact summary only: no inline form or input payload in attention.list items.
    expect(item.interaction).not.toHaveProperty('form')
    expect(item.interaction).not.toHaveProperty('input')

    // Session list batch lookup also reports pendingInteractionCount = 1.
    const sessionsPage = await call('agent.sessions.list', {})
    expect(sessionsPage.items.find((s: { sessionId: string }) => s.sessionId === sessionId)).toMatchObject({
      pendingInteractionCount: 1
    })

    // Directly respond using fields returned by agent.attention.list (even with >4KB input!).
    const receipt = await call('agent.interactions.respond', {
      commandId: randomUUID(),
      sessionId,
      interactionId: item.interaction.interactionId,
      expectedRevision: item.interaction.revision,
      expectedExecutionId: item.interaction.executionId,
      inputDigest: item.interaction.inputDigest,
      decision: 'approve'
    })
    expect(receipt).toMatchObject({
      status: 'applied',
      result: { interactionId: 'live-ap-1', decision: 'approve' }
    })
    await expect(decided).resolves.toEqual({ approved: true })
    expect(decision).toEqual({ approved: true })
    expect(hub.peekJournal(sessionId)).toBeUndefined()

    const afterList = await call('agent.attention.list', {})
    expect(afterList.summary).toEqual({ pendingInteractionCount: 0, activeExecutionCount: 0 })
    expect(afterList.items).toEqual([])

    const afterSession = (await call('agent.sessions.get', { sessionId })).session
    expect(afterSession.pendingInteractionCount).toBe(0)
    expect(afterSession.historyRevision).toBe(beforeSession.historyRevision)
  })

  it('publishes pendingInteractionCount updates to subscribed journals without bumping historyRevision and stays v0-compatible', async () => {
    const sub = await call('agent.sessions.subscribe', { sessionId })
    expect(sub.mode).toBe('checkpoint')
    const pages: AgentCheckpointPage[] = []
    let cursor: string | undefined
    do {
      const page = await call('agent.checkpoints.read', {
        subscriptionId: sub.subscriptionId,
        checkpointId: sub.checkpoint.checkpointId,
        ...(cursor ? { pageCursor: cursor } : {})
      })
      // Every checkpoint page must parse under v0 schema.
      expect(legacyPageSchema.safeParse(page).success).toBe(true)
      pages.push(page)
      cursor = page.nextCursor ?? undefined
    } while (cursor)

    const installed = installAgentCheckpoint(sub.checkpoint, pages, {}, integrity)
    expect(installed.ok).toBe(true)
    const legacyInstalled = installLegacyCheckpoint(sub.checkpoint as never, pages as never, {}, integrity)
    expect(legacyInstalled.ok).toBe(true)

    await call('agent.subscriptions.activate', {
      subscriptionId: sub.subscriptionId,
      appliedCursor: sub.checkpoint.cursor
    })
    await tick()
    notifications.length = 0

    const initialHistoryRevision = (installed as { ok: true; projection: AgentProjection }).projection.session
      .historyRevision

    toolApprovalRegistry.register({
      approvalId: 'sub-ap-1',
      sessionId,
      toolCallId: 'tc-sub-1',
      toolName: 'bash',
      originalInput: { command: 'pwd' },
      presentation: 'stream',
      resolve: () => {}
    })
    await tick()

    toolApprovalRegistry.dispatch('sub-ap-1', { approved: true })
    await tick()

    const batches = notifications
      .filter((msg): msg is { method: string; params: AgentEventBatch } =>
        Boolean(msg && typeof msg === 'object' && (msg as { method?: string }).method === 'agent.events')
      )
      .map((msg) => msg.params)
    expect(batches.length).toBeGreaterThanOrEqual(1)

    const sessionUpdates = batches.flatMap((batch) =>
      batch.events.filter((event) => event.kind === 'session.updated').map((event) => event.payload)
    )
    expect(sessionUpdates.map((payload) => payload.pendingInteractionCount)).toEqual([1, 0])
    for (const payload of sessionUpdates) {
      expect(payload.historyRevision).toBe(initialHistoryRevision)
    }

    // Feed all live batches through v0 schema + reducer to prove strict v0 backward compatibility.
    let legacyProjection = (legacyInstalled as { ok: true; projection: unknown }).projection
    for (const batch of batches) {
      expect(legacyBatchSchema.safeParse(batch).success).toBe(true)
      const applied = applyLegacyEvents(legacyProjection as never, batch as never, {}, integrity)
      expect(applied.ok).toBe(true)
      if (applied.ok) legacyProjection = applied.projection
    }
  })

  it('deduplicates message-presentation approvals across registry and SQLite and excludes application approvals', async () => {
    const messageId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1f001'
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: messageId,
        role: 'assistant',
        status: 'paused',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'bash',
              toolCallId: 'tc-msg-1',
              state: 'approval-requested',
              input: { command: 'rm -i file' },
              approval: { id: 'msg-ap-1' }
            }
          ]
        }
      }
    })
    let msgDecision: DispatchDecision | undefined
    toolApprovalRegistry.register({
      approvalId: 'msg-ap-1',
      sessionId,
      toolCallId: 'tc-msg-1',
      toolName: 'bash',
      originalInput: { command: 'rm -i file' },
      presentation: 'message',
      resolve: (decision) => {
        msgDecision = decision
      }
    })
    toolApprovalRegistry.register({
      approvalId: 'app-ap-1',
      sessionId,
      toolCallId: 'tc-app-1',
      toolName: 'computer_use_app',
      originalInput: { identity: 'com.apple.Terminal' },
      presentation: 'application',
      resolve: () => {}
    })

    const list = await call('agent.attention.list', {})
    expect(list.summary).toEqual({ pendingInteractionCount: 1, activeExecutionCount: 0 })
    expect(
      list.items.map((item: { interaction: { interactionId: string } }) => item.interaction.interactionId)
    ).toEqual(['msg-ap-1'])

    const session = (await call('agent.sessions.get', { sessionId })).session
    expect(session.pendingInteractionCount).toBe(1)

    const sync = await call('agent.catalog.sync', {})
    expect(sync.pendingInteractionCount).toBe(1)

    const item = list.items[0]
    const receipt = await call('agent.interactions.respond', {
      commandId: randomUUID(),
      sessionId,
      interactionId: item.interaction.interactionId,
      expectedRevision: item.interaction.revision,
      expectedExecutionId: item.interaction.executionId,
      inputDigest: item.interaction.inputDigest,
      decision: 'approve'
    })
    expect(receipt.status).toBe('applied')
    expect(msgDecision).toEqual({ approved: true })
    expect((await call('agent.attention.list', {})).summary.pendingInteractionCount).toBe(0)
  })

  it('enforces eligibility predicates, kinds/agentId filters, and pagination summary rules', async () => {
    const otherAgentId = `agent-other-${randomUUID()}`
    const deletedAgentId = `agent-deleted-${randomUUID()}`
    dbh.db
      .insert(agentTable)
      .values([
        { id: otherAgentId, type: 'claude-code', name: 'Other', instructions: 'help', orderKey: 'a1' },
        {
          id: deletedAgentId,
          type: 'claude-code',
          name: 'Deleted',
          instructions: 'help',
          orderKey: 'a2',
          deletedAt: Date.now()
        }
      ])
      .run()

    const otherSessionId = agentSessionService.create({
      agentId: otherAgentId,
      name: 'Other Session',
      workspace: { type: 'user', workspaceId }
    }).id
    const bgSessionId = agentSessionService.create(
      { agentId, name: 'Background Session', workspace: { type: 'user', workspaceId } },
      'background'
    ).id
    const deletedAgentSessionId = `sess-del-agent-${randomUUID()}`
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: deletedAgentSessionId,
        agentId: deletedAgentId,
        workspaceId,
        name: 'Deleted Agent Session',
        type: 'conversation',
        orderKey: 'z1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastActivityAt: Date.now()
      })
      .run()

    toolApprovalRegistry.register({
      approvalId: 'ap-eligible-1',
      sessionId,
      toolCallId: 'tc-1',
      toolName: 'bash',
      originalInput: { command: '1' },
      requestedAt: 1_700_000_001_000,
      resolve: () => {}
    })
    toolApprovalRegistry.register({
      approvalId: 'ap-eligible-2',
      sessionId: otherSessionId,
      toolCallId: 'tc-2',
      toolName: 'bash',
      originalInput: { command: '2' },
      requestedAt: 1_700_000_002_000,
      resolve: () => {}
    })
    toolApprovalRegistry.register({
      approvalId: 'ap-bg',
      sessionId: bgSessionId,
      toolCallId: 'tc-3',
      toolName: 'bash',
      originalInput: { command: '3' },
      resolve: () => {}
    })
    toolApprovalRegistry.register({
      approvalId: 'ap-del-agent',
      sessionId: deletedAgentSessionId,
      toolCallId: 'tc-4',
      toolName: 'bash',
      originalInput: { command: '4' },
      resolve: () => {}
    })

    fake.fireTopicActivity(`agent-session:${sessionId}`, true)
    fake.fireTopicActivity(`agent-session:${bgSessionId}`, true)
    fake.fireTopicActivity(`agent-session:${deletedAgentSessionId}`, true)

    // Page 1 (limit 1) carries full summary; page 2 omits summary.
    const page1 = await call('agent.attention.list', { limit: 1 })
    expect(page1.summary).toEqual({ pendingInteractionCount: 2, activeExecutionCount: 1 })
    expect(page1.items).toHaveLength(1)
    expect(page1.nextCursor).toBe('1')

    const page2 = await call('agent.attention.list', { limit: 2, cursor: page1.nextCursor })
    expect(page2).not.toHaveProperty('summary')
    expect(page2.items).toHaveLength(2)
    expect(page2.nextCursor).toBeNull()

    // Filter by kinds and agentId.
    const onlyExec = await call('agent.attention.list', { kinds: ['execution'] })
    expect(onlyExec.items.map((item: { sessionId: string }) => item.sessionId)).toEqual([sessionId])
    expect(onlyExec.summary).toEqual({ pendingInteractionCount: 2, activeExecutionCount: 1 })

    const onlyOtherAgent = await call('agent.attention.list', { agentId: otherAgentId })
    expect(onlyOtherAgent.summary).toEqual({ pendingInteractionCount: 1, activeExecutionCount: 0 })
    expect(onlyOtherAgent.items).toHaveLength(1)
    expect(onlyOtherAgent.items[0].sessionId).toBe(otherSessionId)
  })

  it('tracks O(1) unchanged sync, incremental deltas, and ring-buffer overflow truncation', async () => {
    const initial = await call('agent.catalog.sync', {})
    expect(initial).toMatchObject({
      catalogEpoch: catalogTracker.epoch,
      changed: true,
      truncated: true,
      domains: ['agents', 'sessions', 'attention'],
      pendingInteractionCount: 0,
      activeExecutionCount: 0
    })

    // O(1) unchanged path.
    const unchanged = await call('agent.catalog.sync', {
      catalogEpoch: initial.catalogEpoch,
      sinceRevision: initial.catalogRevision
    })
    expect(unchanged).toEqual({
      catalogEpoch: initial.catalogEpoch,
      catalogRevision: initial.catalogRevision,
      attentionRevision: initial.attentionRevision,
      changed: false,
      domains: [],
      pendingInteractionCount: 0,
      activeExecutionCount: 0
    })

    // Trigger session rename + live approval + active stream.
    agentSessionService.update(sessionId, { name: 'Renamed Session' })
    toolApprovalRegistry.register({
      approvalId: 'sync-ap-1',
      sessionId,
      toolCallId: 'tc-sync-1',
      toolName: 'bash',
      originalInput: { command: 'ls' },
      resolve: () => {}
    })
    fake.fireTopicActivity(`agent-session:${sessionId}`, true)

    const delta = await call('agent.catalog.sync', {
      catalogEpoch: initial.catalogEpoch,
      sinceRevision: initial.catalogRevision
    })
    expect(delta).toMatchObject({
      catalogEpoch: initial.catalogEpoch,
      changed: true,
      domains: ['sessions', 'attention'],
      changedSessionIds: [sessionId],
      pendingInteractionCount: 1,
      activeExecutionCount: 1
    })
    expect(delta.truncated).toBeUndefined()
    expect(Number(delta.catalogRevision)).toBeGreaterThan(Number(initial.catalogRevision))
    expect(Number(delta.attentionRevision)).toBeGreaterThan(Number(initial.attentionRevision))

    // Agent update bumps agents domain.
    agentService.updateAgent(agentId, { name: 'Updated Agent Name' })
    const agentDelta = await call('agent.catalog.sync', {
      catalogEpoch: delta.catalogEpoch,
      sinceRevision: delta.catalogRevision
    })
    expect(agentDelta).toMatchObject({
      changed: true,
      domains: ['agents']
    })

    // Ring buffer overflow (>256 changes) sets truncated: true and omits changedSessionIds.
    const baseline = agentDelta.catalogRevision
    for (let i = 0; i < 260; i++) {
      catalogTracker.record({ domains: ['sessions'], sessionIds: [`s-${i}`] })
    }
    const overflow = await call('agent.catalog.sync', {
      catalogEpoch: delta.catalogEpoch,
      sinceRevision: baseline
    })
    expect(overflow).toMatchObject({
      changed: true,
      truncated: true,
      domains: ['agents', 'sessions', 'attention']
    })
    expect(overflow.changedSessionIds).toBeUndefined()
  })

  it('rejects agent.attention.list and agent.catalog.sync with GRANT_REVOKED after device revocation', async () => {
    apiGatewayPairedDeviceService.revokeRemoteCapability(deviceId, 'agent')
    await expect(call('agent.attention.list', {})).rejects.toMatchObject({
      data: { reason: 'GRANT_REVOKED' }
    })
    await expect(call('agent.catalog.sync', {})).rejects.toMatchObject({
      data: { reason: 'GRANT_REVOKED' }
    })
  })
})
