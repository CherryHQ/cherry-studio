import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { remoteLimits } from '@cherrystudio/remote-protocol'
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
import { pinService } from '@data/services/PinService'
import type { StreamListener } from '@main/ai/streamManager'
import { type DispatchDecision, toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import type { AiToolApprovalRespondResponse } from '@shared/ai/transport'

import { RemoteAgentHub } from '../agentJournal'
import { sha256, wireToolCallId } from '../agentQueries'
import { AttachmentPresenceService } from '../AttachmentPresenceService'
import type { RemoteCatalogTracker } from '../RemoteCatalogTracker'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'
import { attachSessionSyncBridge } from '../sessionSyncBridge'

const fake = vi.hoisted(() => {
  type ActiveFakeStream = {
    runId: string
    awaitingApproval: boolean
    listeners: StreamListener[]
  }
  const activeStreams = new Map<string, ActiveFakeStream>()
  const terminalDispatchTopics = new Set<string>()
  const activityListeners = new Set<(event: { topicId: string; active: boolean }) => void>()
  const abortedTopics: Array<{ topicId: string; reason: string; runId?: string }> = []
  return {
    activeStreams,
    terminalDispatchTopics,
    abortedTopics,
    reset() {
      activeStreams.clear()
      terminalDispatchTopics.clear()
      activityListeners.clear()
      abortedTopics.length = 0
    },
    fireTopicActivity(
      topicId: string,
      active: boolean,
      options?: { runId?: string; awaitingApproval?: boolean; replace?: boolean }
    ) {
      const sessionId = topicId.startsWith('agent-session:') ? topicId.slice('agent-session:'.length) : undefined
      let runId: string | undefined
      if (sessionId && !sessionId.includes('/context/')) {
        if (active) {
          const existing = options?.replace ? undefined : activeStreams.get(sessionId)
          runId = options?.runId ?? existing?.runId ?? randomUUID()
          activeStreams.set(sessionId, {
            runId,
            awaitingApproval: options?.awaitingApproval ?? existing?.awaitingApproval ?? false,
            listeners: existing?.listeners ?? []
          })
        } else {
          activeStreams.delete(sessionId)
        }
      }
      for (const listener of [...activityListeners]) listener({ topicId, active })
      return runId
    },
    setAwaitingApproval(sessionId: string, awaitingApproval: boolean) {
      const stream = activeStreams.get(sessionId)
      if (stream) stream.awaitingApproval = awaitingApproval
    },
    manager: {
      hasLiveStream: (topicId: string) =>
        topicId.startsWith('agent-session:') && activeStreams.has(topicId.slice('agent-session:'.length)),
      hasTerminalDispatchInFlight: (topicId: string) => terminalDispatchTopics.has(topicId),
      hasTerminalPersistenceInFlight: () => false,
      hasUnsettledTopicWork: (topicId: string) =>
        (topicId.startsWith('agent-session:') && activeStreams.has(topicId.slice('agent-session:'.length))) ||
        terminalDispatchTopics.has(topicId),
      getActiveStreamRunId: (topicId: string) =>
        topicId.startsWith('agent-session:')
          ? activeStreams.get(topicId.slice('agent-session:'.length))?.runId
          : undefined,
      listActiveAgentExecutions: () =>
        [...activeStreams.entries()].map(([sessionId, stream]) => ({
          sessionId,
          executionId: stream.runId,
          awaitingApproval: stream.awaitingApproval
        })),
      listActiveAgentSessionIds: () => [...activeStreams.keys()],
      onTopicActivityChanged: (listener: (event: { topicId: string; active: boolean }) => void) => {
        activityListeners.add(listener)
        return {
          dispose: () => {
            activityListeners.delete(listener)
          }
        }
      },
      addListener: (topicId: string, listener: StreamListener) => {
        const sessionId = topicId.startsWith('agent-session:') ? topicId.slice('agent-session:'.length) : undefined
        const stream = sessionId ? activeStreams.get(sessionId) : undefined
        if (!stream) return false
        stream.listeners.push(listener)
        return true
      },
      abortAndDrain: async (topicId: string, reason: string, beforeAbort?: () => void) => {
        beforeAbort?.()
        const sessionId = topicId.startsWith('agent-session:') ? topicId.slice('agent-session:'.length) : undefined
        const stream = sessionId ? activeStreams.get(sessionId) : undefined
        abortedTopics.push({ topicId, reason, runId: stream?.runId })
        if (sessionId && stream) {
          activeStreams.delete(sessionId)
          for (const listener of [...stream.listeners]) {
            await listener.onPaused({ status: 'paused', reason })
          }
          for (const listener of [...activityListeners]) listener({ topicId, active: false })
        }
      }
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
    catalogTracker = hub.catalogTracker
    const bridge = attachSessionSyncBridge(hub)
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
      false
    )

    await call('connection.hello', { protocolVersions: [1] })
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

  it('never sends unsolicited notifications on pull-based attention activity', async () => {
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

  it('exposes a real attempt-unique executionId for desktop-started runs, cancels it via agent.executions.cancel, and rejects stale IDs on replacement runs', async () => {
    const firstRunId = fake.fireTopicActivity(`agent-session:${sessionId}`, true)
    expect(firstRunId).toBeDefined()
    expect(hub.peekJournal(sessionId)).toBeUndefined()

    const list = await call('agent.attention.list', { kinds: ['execution'] })
    // Listing must still not allocate a session journal.
    expect(hub.peekJournal(sessionId)).toBeUndefined()
    expect(list.items).toHaveLength(1)
    expect(list.items[0]).toMatchObject({
      kind: 'execution',
      sessionId,
      executionId: firstRunId,
      status: 'running'
    })
    expect(list.items[0].executionId).not.toBe(`active:${sessionId}`)

    // Cancel the Desktop-started execution directly using the ID returned by agent.attention.list.
    const cancelReceipt = await call('agent.executions.cancel', {
      commandId: randomUUID(),
      sessionId,
      expectedExecutionId: list.items[0].executionId
    })
    expect(cancelReceipt).toMatchObject({
      status: 'applied',
      executionId: firstRunId,
      result: { executionId: firstRunId, disposition: 'cancelled' }
    })
    expect(fake.abortedTopics).toEqual([
      { topicId: `agent-session:${sessionId}`, reason: 'remote-cancel', runId: firstRunId }
    ])

    // A replacement Desktop execution on the same session receives a distinct executionId; cancelling
    // with the previous executionId must return CONFLICT without aborting the replacement.
    const secondRunId = fake.fireTopicActivity(`agent-session:${sessionId}`, true)
    expect(secondRunId).toBeDefined()
    expect(secondRunId).not.toBe(firstRunId)

    const staleCancel = await call('agent.executions.cancel', {
      commandId: randomUUID(),
      sessionId,
      expectedExecutionId: firstRunId
    })
    expect(staleCancel).toMatchObject({
      status: 'rejected',
      error: { reason: 'CONFLICT' }
    })
    expect(fake.abortedTopics).toHaveLength(1)
    expect(fake.activeStreams.get(sessionId)?.runId).toBe(secondRunId)
  })

  it('hands off execution identity across chained queued follow-ups when a journal attached during A, and rejects cancelling A without aborting B', async () => {
    const topicId = `agent-session:${sessionId}`
    const runIdA = fake.fireTopicActivity(topicId, true)!
    expect(runIdA).toBeDefined()

    // Subscribe while execution A is live so a SessionJournal attaches a RemoteAgentListener for A.
    const sub = await call('agent.sessions.subscribe', { sessionId })
    await call('agent.subscriptions.activate', {
      subscriptionId: sub.subscriptionId,
      appliedCursor: sub.checkpoint.cursor
    })
    await tick()

    const journal = hub.peekJournal(sessionId)!
    expect(journal).toBeDefined()
    expect(journal.activeExecutionId).toBe(runIdA)
    const listenerA = fake.activeStreams.get(sessionId)?.listeners.find((l) => l.id === `remote:${runIdA}`)
    expect(listenerA).toBeDefined()

    // Turn A finishes cleanly while Desktop has a queued follow-up (`isTopicDone: false`):
    // persist A's assistant message, deliver terminal `onDone` with `isTopicDone: false`, then
    // start successor Turn B with a fresh UUID without cancelling A.
    const msgAId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1f0aa'
    const savedA = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: msgAId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Turn A done' }] }
      }
    })
    const updatedSession = agentSessionService.getConversationById(sessionId)
    await listenerA!.onDone({
      status: 'success',
      isTopicDone: false,
      anchorMessageId: msgAId,
      persistence: {
        status: 'saved',
        message: {
          messageId: savedA.id,
          messageRevision: String(Date.parse(savedA.updatedAt)),
          historyRevision: String(Date.parse(updatedSession.updatedAt))
        }
      }
    })
    expect(listenerA!.isAlive()).toBe(false)
    expect(journal.activeExecutionId).toBeUndefined()

    fake.fireTopicActivity(topicId, false)
    const runIdB = fake.fireTopicActivity(topicId, true, { replace: true })!
    expect(runIdB).toBeDefined()
    expect(runIdB).not.toBe(runIdA)

    // SessionSyncBridge rebound the open journal to B on activity start.
    expect(journal.activeExecutionId).toBe(runIdB)

    // Attention and session reads must report B, never stale A.
    const attention = await call('agent.attention.list', { kinds: ['execution'] })
    expect(attention.items).toEqual([
      expect.objectContaining({
        kind: 'execution',
        sessionId,
        executionId: runIdB,
        status: 'running'
      })
    ])
    expect((await call('agent.sessions.get', { sessionId })).session.activeExecutionId).toBe(runIdB)

    // Cancelling A must be rejected with CONFLICT while B remains active.
    const cancelA = await call('agent.executions.cancel', {
      commandId: randomUUID(),
      sessionId,
      expectedExecutionId: runIdA
    })
    expect(cancelA).toMatchObject({
      status: 'rejected',
      error: { reason: 'CONFLICT' }
    })
    expect(fake.abortedTopics).toEqual([])
    expect(fake.activeStreams.get(sessionId)?.runId).toBe(runIdB)

    // Even if a successor C replaces B directly without firing B's onDone first, attention and
    // cancel must still use authoritative live runId C and retire stale listener B on poll.
    const runIdC = randomUUID()
    fake.activeStreams.set(sessionId, { runId: runIdC, awaitingApproval: false, listeners: [] })
    const attentionC = await call('agent.attention.list', { kinds: ['execution'] })
    expect(attentionC.items[0].executionId).toBe(runIdC)

    const cancelB = await call('agent.executions.cancel', {
      commandId: randomUUID(),
      sessionId,
      expectedExecutionId: runIdB
    })
    expect(cancelB).toMatchObject({
      status: 'rejected',
      error: { reason: 'CONFLICT' }
    })
    expect(fake.abortedTopics).toEqual([])

    journal.poll()
    expect(journal.activeExecutionId).toBe(runIdC)

    // Cancelling the authoritative live execution C succeeds and aborts C.
    const cancelC = await call('agent.executions.cancel', {
      commandId: randomUUID(),
      sessionId,
      expectedExecutionId: runIdC
    })
    expect(cancelC).toMatchObject({
      status: 'applied',
      executionId: runIdC,
      result: { executionId: runIdC, disposition: 'cancelled' }
    })
    expect(fake.abortedTopics).toEqual([{ topicId, reason: 'remote-cancel', runId: runIdC }])
  })

  it('shortens agent.attention.list pages by UTF-8 byte budget for multibyte summaries without gaps, duplicates, or summary drift', async () => {
    const total = 8
    const expectedApprovalIds: string[] = []
    for (let i = 0; i < total; i++) {
      // 4,000 CJK chars = 12,000 UTF-8 bytes per item, so 8 items (~98 KB) must split across pages even at limit=20.
      const multibyteSession = agentSessionService.create({
        agentId,
        name: `${String(i).padStart(2, '0')}-${'漢'.repeat(3997)}`,
        workspace: { type: 'user', workspaceId }
      })
      const approvalId = `mb-ap-${String(i).padStart(2, '0')}`
      expectedApprovalIds.unshift(approvalId)
      toolApprovalRegistry.register({
        approvalId,
        sessionId: multibyteSession.id,
        toolCallId: `mb-tc-${i}`,
        toolName: 'bash',
        originalInput: { command: `echo ${i}` },
        requestedAt: 1_700_000_000_000 + i * 1000,
        resolve: () => {}
      })
    }

    const seenIds: string[] = []
    let cursor: string | undefined
    let pageCount = 0
    do {
      const requestId = randomUUID()
      const rawResponse = (await connection.rpc.receive(
        {
          jsonrpc: '2.0',
          id: requestId,
          method: 'agent.attention.list',
          params: { limit: 20, ...(cursor !== undefined ? { cursor } : {}) }
        },
        undefined
      )) as { result?: any; error?: unknown }
      expect(rawResponse.error).toBeUndefined()
      const serializedBytes = Buffer.byteLength(JSON.stringify(rawResponse), 'utf8')
      expect(serializedBytes).toBeLessThanOrEqual(remoteLimits.recordBytes)

      const page = rawResponse.result
      if (pageCount === 0) {
        // Must have been shortened below requested limit=20 and total=8 by the byte budget.
        expect(page.items.length).toBeGreaterThan(0)
        expect(page.items.length).toBeLessThan(total)
        expect(page.nextCursor).not.toBeNull()
        expect(page.summary).toEqual({ pendingInteractionCount: total, activeExecutionCount: 0 })
      } else {
        expect(page).not.toHaveProperty('summary')
      }

      for (const item of page.items) {
        seenIds.push(item.interaction.interactionId)
      }
      cursor = page.nextCursor ?? undefined
      pageCount += 1
    } while (cursor !== undefined && pageCount <= total)

    expect(pageCount).toBeGreaterThan(1)
    expect(seenIds).toEqual(expectedApprovalIds)
    expect(new Set(seenIds).size).toBe(total)
  })

  it('invalidates cached attention counts on message deletion, delivery session creation, and local model updates, and keeps non-journal registry approvals answerable across foreground turn completion', async () => {
    // 1. Persisted approval deleted via deleteSessionMessage invalidates catalog sync attention cache.
    const msgId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1f0bb'
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: msgId,
        role: 'assistant',
        status: 'paused',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'bash',
              toolCallId: 'tc-del-msg',
              state: 'approval-requested',
              input: { command: 'echo hi' },
              approval: { id: 'ap-del-msg' }
            }
          ]
        }
      }
    })
    const beforeDelete = await call('agent.catalog.sync', {})
    expect(beforeDelete.pendingInteractionCount).toBe(1)

    agentSessionMessageService.deleteSessionMessage(sessionId, msgId)
    const afterDelete = await call('agent.catalog.sync', {
      catalogEpoch: beforeDelete.catalogEpoch,
      sinceRevision: beforeDelete.catalogRevision
    })
    expect(afterDelete).toMatchObject({
      changed: true,
      domains: ['sessions', 'attention'],
      changedSessionIds: [sessionId],
      pendingInteractionCount: 0
    })

    // 2. Session created via createSessionWithDelivery advances catalog sync.
    const delivered = agentSessionMessageService.createSessionWithDelivery({
      senderAgentId: agentId,
      senderSessionId: sessionId,
      sessionName: 'Delegated Session',
      workspace: { type: 'user', workspaceId },
      content: 'Run delegated work'
    })
    const afterDeliveryCreate = await call('agent.catalog.sync', {
      catalogEpoch: afterDelete.catalogEpoch,
      sinceRevision: afterDelete.catalogRevision
    })
    expect(afterDeliveryCreate).toMatchObject({
      changed: true,
      domains: ['sessions', 'attention'],
      changedSessionIds: [delivered.session.id]
    })

    // 3. Offline local model selection advances catalog sync and updates idleRevision.
    const beforeLocalModel = (await call('agent.sessions.get', { sessionId })).session
    await tick()
    agentSessionService.setLocalModel(sessionId, { kind: 'native', modelId: 'claude-sonnet-4-5' })
    const afterLocalModel = await call('agent.catalog.sync', {
      catalogEpoch: afterDeliveryCreate.catalogEpoch,
      sinceRevision: afterDeliveryCreate.catalogRevision
    })
    expect(afterLocalModel.changed).toBe(true)
    expect(afterLocalModel.domains).toContain('sessions')
    expect(afterLocalModel.changedSessionIds).toContain(sessionId)
    const updatedAfterLocalModel = (await call('agent.sessions.get', { sessionId })).session
    expect(updatedAfterLocalModel.idleRevision).not.toBe(beforeLocalModel.idleRevision)

    // 4. Busy unsubscribed session listing does not allocate SessionJournals.
    const busyRunId = fake.fireTopicActivity(`agent-session:${delivered.session.id}`, true)!
    expect(hub.peekJournal(delivered.session.id)).toBeUndefined()
    const sessionsPage = await call('agent.sessions.list', {})
    expect(sessionsPage.items.find((s: { sessionId: string }) => s.sessionId === delivered.session.id)).toMatchObject({
      activeExecutionId: busyRunId
    })
    expect(hub.peekJournal(delivered.session.id)).toBeUndefined()
    fake.fireTopicActivity(`agent-session:${delivered.session.id}`, false)

    // 5. Subagent/registry approval discovered while foreground turn A is open in a journal remains
    // answerable after foreground turn A finishes.
    const fgTopicId = `agent-session:${sessionId}`
    const fgRunId = fake.fireTopicActivity(fgTopicId, true)!
    const fgJournal = hub.journal(sessionId)
    expect(fgJournal.activeExecutionId).toBe(fgRunId)
    let subagentDecision: DispatchDecision | undefined
    toolApprovalRegistry.register({
      approvalId: 'subagent-stream-ap',
      sessionId,
      contextId: 'ctx-subagent-2',
      toolCallId: 'tc-subagent-stream',
      toolName: 'bash',
      originalInput: { command: 'echo bg' },
      presentation: 'stream',
      resolve: (decision) => {
        subagentDecision = decision
      }
    })
    const discovered = await call('agent.attention.list', { kinds: ['interaction'] })
    expect(discovered.items).toHaveLength(1)
    const subagentItem = discovered.items[0].interaction

    // Foreground turn finishes before user responds to subagent approval.
    fake.fireTopicActivity(fgTopicId, false)
    fgJournal.poll()
    expect(fgJournal.activeExecutionId).toBeUndefined()

    const respondReceipt = await call('agent.interactions.respond', {
      commandId: randomUUID(),
      sessionId,
      interactionId: subagentItem.interactionId,
      expectedRevision: subagentItem.revision,
      expectedExecutionId: subagentItem.executionId,
      inputDigest: subagentItem.inputDigest,
      decision: 'approve'
    })
    expect(respondReceipt).toMatchObject({
      status: 'applied',
      result: { interactionId: 'subagent-stream-ap', decision: 'approve' }
    })
    expect(subagentDecision).toEqual({ approved: true })
  })

  it('does not mark an unsubscribed foreground execution awaiting-approval for unrelated subagent/background approvals', async () => {
    // Subagent/background persisted message approval in the same session while foreground stream runs.
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1f009',
        role: 'assistant',
        status: 'paused',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'bash',
              toolCallId: 'tc-subagent-bg',
              state: 'approval-requested',
              input: { command: 'echo subagent' },
              approval: { id: 'subagent-ap-1' }
            }
          ]
        }
      }
    })
    toolApprovalRegistry.register({
      approvalId: 'subagent-ap-1',
      sessionId,
      contextId: 'ctx-subagent-1',
      toolCallId: 'tc-subagent-bg',
      toolName: 'bash',
      originalInput: { command: 'echo subagent' },
      presentation: 'message',
      resolve: () => {}
    })

    const runId = fake.fireTopicActivity(`agent-session:${sessionId}`, true, { awaitingApproval: false })
    expect(hub.peekJournal(sessionId)).toBeUndefined()

    const runningList = await call('agent.attention.list', {})
    expect(runningList.summary).toEqual({ pendingInteractionCount: 1, activeExecutionCount: 1 })
    const runningExec = runningList.items.find((item: { kind: string }) => item.kind === 'execution')
    expect(runningExec).toMatchObject({
      kind: 'execution',
      sessionId,
      executionId: runId,
      status: 'running',
      pendingInteractionCount: 1
    })

    // Once the foreground execution itself is blocked on its own approval, status flips to awaiting-approval.
    fake.setAwaitingApproval(sessionId, true)
    const awaitingList = await call('agent.attention.list', { kinds: ['execution'] })
    expect(awaitingList.items).toEqual([
      expect.objectContaining({
        kind: 'execution',
        sessionId,
        executionId: runId,
        status: 'awaiting-approval'
      })
    ])
  })

  it('reuses cached attention counts on unchanged agent.catalog.sync polls without rescanning SQLite, registry, or streams', async () => {
    const persistedSpy = vi.spyOn(agentSessionMessageService, 'listPendingApprovalParts')
    const registrySpy = vi.spyOn(toolApprovalRegistry, 'listPending')
    const streamSpy = vi.spyOn(fake.manager, 'listActiveAgentExecutions')

    const initial = await call('agent.catalog.sync', {})
    expect(initial.pendingInteractionCount).toBe(0)
    expect(initial.activeExecutionCount).toBe(0)
    expect(persistedSpy).toHaveBeenCalledTimes(1)
    expect(registrySpy).toHaveBeenCalledTimes(1)
    expect(streamSpy).toHaveBeenCalledTimes(1)

    persistedSpy.mockClear()
    registrySpy.mockClear()
    streamSpy.mockClear()

    // Repeated unchanged polls must hit the revision-invalidated cache with zero rescans.
    for (let i = 0; i < 3; i++) {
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
    }
    expect(persistedSpy).not.toHaveBeenCalled()
    expect(registrySpy).not.toHaveBeenCalled()
    expect(streamSpy).not.toHaveBeenCalled()

    // Non-attention catalog change (session pin) advances catalogRevision without invalidating attention counts.
    pinService.pin({ entityType: 'session', entityId: sessionId })
    const afterPin = await call('agent.catalog.sync', {
      catalogEpoch: initial.catalogEpoch,
      sinceRevision: initial.catalogRevision
    })
    expect(afterPin).toMatchObject({
      changed: true,
      domains: ['sessions'],
      changedSessionIds: [sessionId],
      attentionRevision: initial.attentionRevision,
      pendingInteractionCount: 0,
      activeExecutionCount: 0
    })
    expect(persistedSpy).not.toHaveBeenCalled()
    expect(registrySpy).not.toHaveBeenCalled()
    expect(streamSpy).not.toHaveBeenCalled()

    // Attention-domain mutation invalidates the cache so the next sync recomputes fresh counts.
    toolApprovalRegistry.register({
      approvalId: 'cache-inv-ap-1',
      sessionId,
      toolCallId: 'tc-cache-1',
      toolName: 'bash',
      originalInput: { command: 'ls' },
      resolve: () => {}
    })
    const afterAttention = await call('agent.catalog.sync', {
      catalogEpoch: afterPin.catalogEpoch,
      sinceRevision: afterPin.catalogRevision
    })
    expect(afterAttention).toMatchObject({
      changed: true,
      domains: ['sessions', 'attention'],
      pendingInteractionCount: 1,
      activeExecutionCount: 0
    })
    expect(persistedSpy).toHaveBeenCalledTimes(1)
    expect(registrySpy).toHaveBeenCalledTimes(1)
    expect(streamSpy).toHaveBeenCalledTimes(1)
  })

  it('advances agent.catalog.sync domains on agent and session pin, unpin, reorder, and reorderBatch mutations', async () => {
    const secondAgentId = `agent-pin-${randomUUID()}`
    dbh.db
      .insert(agentTable)
      .values({ id: secondAgentId, type: 'claude-code', name: 'Second Agent', instructions: 'help', orderKey: 'a1' })
      .run()
    const secondSessionId = agentSessionService.create({
      agentId,
      name: 'Second Session',
      workspace: { type: 'user', workspaceId }
    }).id

    let cursor = await call('agent.catalog.sync', {})

    // Pin agents -> agents domain.
    const agentPin1 = pinService.pin({ entityType: 'agent', entityId: agentId })
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({ changed: true, domains: ['agents'] })

    // Idempotent repeat pin produces no catalog bump.
    pinService.pin({ entityType: 'agent', entityId: agentId })
    const afterDuplicatePin = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(afterDuplicatePin).toMatchObject({ changed: false, domains: [] })

    const agentPin2 = pinService.pin({ entityType: 'agent', entityId: secondAgentId })
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({ changed: true, domains: ['agents'] })

    // Reorder agent pins (single + batch) -> agents domain.
    pinService.reorder(agentPin2.id, { before: agentPin1.id })
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({ changed: true, domains: ['agents'] })

    pinService.reorderBatch([{ id: agentPin1.id, anchor: { before: agentPin2.id } }])
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({ changed: true, domains: ['agents'] })

    // Unpin agent -> agents domain.
    pinService.unpin(agentPin2.id)
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({ changed: true, domains: ['agents'] })

    // Pin sessions -> sessions domain with changedSessionIds.
    const sessionPin1 = pinService.pin({ entityType: 'session', entityId: sessionId })
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({
      changed: true,
      domains: ['sessions'],
      changedSessionIds: [sessionId]
    })

    const sessionPin2 = pinService.pin({ entityType: 'session', entityId: secondSessionId })
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({
      changed: true,
      domains: ['sessions'],
      changedSessionIds: [secondSessionId]
    })

    // Reorder session pins (single + batch) -> sessions domain.
    pinService.reorder(sessionPin2.id, { before: sessionPin1.id })
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({
      changed: true,
      domains: ['sessions'],
      changedSessionIds: [secondSessionId]
    })

    pinService.reorderBatch([{ id: sessionPin1.id, anchor: { before: sessionPin2.id } }])
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({
      changed: true,
      domains: ['sessions'],
      changedSessionIds: [sessionId]
    })

    // Unpin session -> sessions domain.
    pinService.unpin(sessionPin1.id)
    cursor = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(cursor).toMatchObject({
      changed: true,
      domains: ['sessions'],
      changedSessionIds: [sessionId]
    })

    // Unrelated entity types (e.g. topic pins) do not bump agent/session catalog revisions.
    pinService.pin({ entityType: 'topic', entityId: randomUUID() })
    const afterTopicPin = await call('agent.catalog.sync', {
      catalogEpoch: cursor.catalogEpoch,
      sinceRevision: cursor.catalogRevision
    })
    expect(afterTopicPin).toMatchObject({ changed: false, domains: [] })
  })

  it('preserves clean terminal completion for a chained execution when successor starts during in-flight terminal dispatch', async () => {
    const topicId = `agent-session:${sessionId}`
    const runId1 = randomUUID()
    const runId2 = randomUUID()
    const journal = hub.journal(sessionId)

    fake.fireTopicActivity(topicId, true, { runId: runId1, replace: true })
    journal.poll()
    expect(journal.activeExecutionId).toBe(runId1)
    const run1Listener = fake.activeStreams.get(sessionId)!.listeners[0]
    expect(run1Listener).toBeDefined()

    const persisted = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: randomUUID(),
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Turn 1 complete' }] }
      }
    })

    // Simulate chained follow-up replacing activeStreams while run-1's terminal dispatch is still running.
    fake.terminalDispatchTopics.add(topicId)
    fake.activeStreams.set(sessionId, { runId: runId2, awaitingApproval: false, listeners: [] })

    const beforeSeq = Number(journal.cursor.seq)
    journal.poll()
    // Must NOT falsely abandon run-1 as failed while its terminal dispatch is still in flight.
    expect(journal.activeExecutionId).toBe(runId1)
    expect(
      journal.eventsAfter(beforeSeq, remoteLimits.recordBytes).filter((e) => e.kind === 'execution.updated')
    ).toEqual([])

    // Run-1's terminal listener delivers clean completion with persisted history; journal then attaches to run-2.
    await run1Listener.onDone?.({
      topicId,
      modelId: 'm1',
      status: 'success',
      isTopicDone: false,
      persistence: {
        status: 'saved',
        message: {
          messageId: persisted.id,
          messageRevision: String(Date.parse(persisted.updatedAt)),
          historyRevision: String(Date.parse(persisted.updatedAt))
        }
      }
    } as never)
    fake.terminalDispatchTopics.delete(topicId)

    const terminalEvents = journal
      .eventsAfter(beforeSeq, remoteLimits.recordBytes)
      .filter((e) => e.kind === 'execution.updated')
    const run1Events = terminalEvents.filter((e) => e.payload.executionId === runId1).map((e) => e.payload)
    expect(run1Events.some((e) => e.status === 'failed')).toBe(false)
    expect(run1Events.at(-1)).toMatchObject({
      executionId: runId1,
      status: 'completed',
      durable: true
    })
    expect(journal.activeExecutionId).toBe(runId2)
    expect(fake.activeStreams.get(sessionId)!.listeners).toHaveLength(1)
  })

  it('lists oversized toolCallId approvals from both persisted messages and the live registry without failing schema validation', async () => {
    const shortId = 'toolu_01ShortClaude'
    const oversizedPersisted = 'p'.repeat(3811)
    const oversizedRegistry = 'r'.repeat(18120)

    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1f010',
        role: 'assistant',
        status: 'paused',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'bash',
              toolCallId: oversizedPersisted,
              state: 'approval-requested',
              input: { command: 'echo persisted' },
              approval: { id: 'oversized-persisted-ap' }
            },
            {
              type: 'dynamic-tool',
              toolName: 'bash',
              toolCallId: shortId,
              state: 'approval-requested',
              input: { command: 'echo short' },
              approval: { id: 'short-persisted-ap' }
            }
          ]
        }
      }
    })
    toolApprovalRegistry.register({
      approvalId: 'oversized-registry-ap',
      sessionId,
      toolCallId: oversizedRegistry,
      toolName: 'bash',
      originalInput: { command: 'echo registry' },
      resolve: () => {}
    })

    const attention = await call('agent.attention.list', { kinds: ['interaction'] })
    const byId = new Map(
      attention.items.map((item: { interaction: { interactionId: string; toolCallId: string } }) => [
        item.interaction.interactionId,
        item.interaction.toolCallId
      ])
    )
    expect(byId.get('oversized-persisted-ap')).toBe(wireToolCallId(oversizedPersisted))
    expect(byId.get('oversized-registry-ap')).toBe(wireToolCallId(oversizedRegistry))
    expect(byId.get('short-persisted-ap')).toBe(shortId)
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
