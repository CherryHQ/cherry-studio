import {
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
  StreamableHTTPClientTransport
} from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'

const startRunMock = vi.hoisted(() =>
  vi.fn<
    (input?: unknown) => Promise<{ mode: 'started' } | { mode: 'not-started'; reason: 'busy' | 'session-invalid' }>
  >(async () => ({
    mode: 'started'
  }))
)

vi.mock('@main/ai/streamManager', () => ({
  startAgentSessionRun: startRunMock
}))

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { CLAUDE_TOOL_GUARD_RULES } from '@main/ai/runtime/claudeCode/guardRules'
import { evaluateToolGuards } from '@main/ai/toolApproval/toolGuards'
import { BaseService, Emitter } from '@main/core/lifecycle'

import { ClientMcpConnection } from '../../connections/ClientMcpConnection'
import type { McpConnectionEvents } from '../../connections/McpConnection'
import {
  classifyDesktopEventSupport,
  EventsServerExtension,
  InMemoryEventBus,
  type McpEventStreamNotification
} from '../../extensions/events'
import { CHERRY_INTERNAL_EVENTS_SERVER_ID } from '../../servers/cherryInternalEvents'
import { internalEventRegistry } from '../internalEventRegistry'
import { MCP_EVENTS_CIRCUIT_BREAKER_LIMIT, McpEventSubscriptionService } from '../McpEventSubscriptionService'

declare module '@main/ai/mcp/events/internalEventRegistry' {
  interface CherryInternalEventRegistry {
    'test.internal_signal': { path: string; kind: string }
    'test.demand_source': { target: string }
    'test.late_provider': { ok: boolean }
  }
}

const dbh = setupTestDatabase()

function setupHarness(options?: { maxBufferPerEvent?: number }) {
  const notifEmitter = new Emitter<{ serverId: string; notification: McpEventStreamNotification }>()
  const bus = new InMemoryEventBus(options?.maxBufferPerEvent ?? 200)
  bus.registerEvent({
    name: 'push.item',
    delivery: ['push', 'poll'],
    heartbeatMs: 250,
    defaultPollIntervalMs: 1_000
  })
  bus.registerEvent({
    name: 'poll.only',
    delivery: ['poll'],
    defaultPollIntervalMs: 200
  })

  const serverExt = new EventsServerExtension(bus)
  const [upstream, peer] = InMemoryTransport.createLinkedPair()
  const serverHandle = serveStdio(
    () => new McpServer({ name: 'events-srv', version: '1.0.0' }, { extensions: [serverExt] }),
    { transport: peer, legacy: 'reject' }
  )

  const events: McpConnectionEvents = {
    toolsChanged: vi.fn(),
    promptsChanged: vi.fn(),
    resourcesChanged: vi.fn(),
    resourceUpdated: vi.fn(),
    taskUpdated: vi.fn(),
    eventsChanged: vi.fn(),
    eventStreamNotification: (notification) => notifEmitter.fire({ serverId: 'srv-ext', notification }),
    log: vi.fn()
  }

  const connection = new ClientMcpConnection(
    { name: 'cherry-test', version: '1.0.0' },
    {
      capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
      versionNegotiation: { mode: { pin: '2026-07-28' } }
    },
    events
  )

  const deliveries: Array<{
    senderAgentId: string
    senderSessionId: string
    receiverSessionId: string
    content: string
    replyPolicy?: string
  }> = []
  let serverKey = 'key-ext-1'

  const pollEventsSpy = vi.fn(
    (_serverId: string, params: Parameters<ClientMcpConnection['pollEvents']>[0], signal?: AbortSignal) =>
      connection.pollEvents(params, { signal: signal ?? new AbortController().signal, timeoutMs: 10_000 })
  )
  const openEventStreamSpy = vi.fn(
    (_serverId: string, params: Parameters<ClientMcpConnection['openEventStream']>[0], signal?: AbortSignal) =>
      connection.openEventStream(params, { signal: signal ?? new AbortController().signal, timeoutMs: 10_000 })
  )

  MockApplicationUtils.setService('McpRuntimeService', {
    onEventStreamNotification: notifEmitter.event,
    getTaskServerIdentity: (id: string) =>
      id === 'srv-ext' ? { id: 'srv-ext', name: 'External Events MCP', serverKey } : null,
    pollEvents: pollEventsSpy,
    openEventStream: openEventStreamSpy
  })

  MockApplicationUtils.setService('McpCatalogService', {
    listEvents: async (serverId: string) => {
      if (serverId !== 'srv-ext') return []
      return (await connection.listEvents()).map((d) => ({
        ...d,
        desktopSupport: classifyDesktopEventSupport(d)
      }))
    }
  })

  MockApplicationUtils.setService('AgentSessionDeliveryService', {
    accept: vi.fn((input) =>
      dbh.db.transaction((tx) => {
        input.beforePersist?.(tx)
        const accepted = { id: `msg-${deliveries.length + 1}` }
        input.onPersist?.(tx, accepted)
        deliveries.push(input)
        return accepted
      })
    )
  })

  const interactiveTurnEmitter = new Emitter<{ sessionId: string }>()
  MockApplicationUtils.setService('AgentSessionRuntimeService', {
    onInteractiveTurnStarted: interactiveTurnEmitter.event,
    getExecutionHead: () => undefined
  })

  const service = new McpEventSubscriptionService()

  onTestFinished(async () => {
    await service._doStop()
    interactiveTurnEmitter.dispose()
    notifEmitter.dispose()
    await connection.close().catch(() => undefined)
    serverExt.close()
    await serverHandle.close().catch(() => undefined)
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  const start = async () => {
    await connection.connect(upstream)
    await service._doInit()
    await service._doAllReady()
  }

  return {
    service,
    bus,
    deliveries,
    interactiveTurnEmitter,
    notifEmitter,
    pollEventsSpy,
    openEventStreamSpy,
    setServerKey: (next: string) => {
      serverKey = next
    },
    start
  }
}

describe('McpEventSubscriptionService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    startRunMock.mockImplementation(async (rawOpts) => {
      const opts = rawOpts as
        | { beforePersist?: (tx: unknown) => void; onPersist?: (tx: unknown, m: unknown) => void }
        | undefined
      if (opts?.beforePersist || opts?.onPersist) {
        dbh.db.transaction((tx) => {
          opts.beforePersist?.(tx)
          opts.onPersist?.(tx, { assistantMessageId: 'a-default', userMessageId: 'u-default' })
        })
      }
      return { mode: 'started' }
    })
    BaseService.resetInstances()
    const now = Date.now()
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-1', type: 'pi-durable', name: 'Agent 1', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', type: 'user', name: 'Workspace', path: '/tmp', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'sess-1', agentId: 'agent-1', workspaceId: 'ws-1', name: 'Session 1', orderKey: 's0' })
      .run()
    dbh.db
      .insert(mcpServerTable)
      .values({
        id: 'srv-ext',
        name: 'External Events MCP',
        type: 'streamableHttp',
        baseUrl: 'https://events.example/mcp',
        isActive: true,
        createdAt: now,
        updatedAt: now
      })
      .run()
  })

  it('coalesces push stream bursts, deduplicates eventId, and completes once watches on fire', async () => {
    const h = setupHarness()
    await h.start()

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'once',
      debounceMs: 200,
      instruction: 'Handle burst'
    })
    expect(sub.deliveryMode).toBe('push')

    await new Promise((resolve) => setTimeout(resolve, 40))
    h.bus.emit('push.item', { seq: 1 }, { eventId: 'dup-id' })
    h.bus.emit('push.item', { seq: 1 }, { eventId: 'dup-id' })
    h.bus.emit('push.item', { seq: 2 }, { eventId: 'unique-id' })

    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1), { timeout: 3_000 })
    const delivery = h.deliveries[0]
    expect(delivery.receiverSessionId).toBe('sess-1')
    expect(delivery.content).toContain('count=2')
    expect(delivery.content).toContain('unique-id')

    const scheduleRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    expect((scheduleRow?.metadata as { status?: string } | undefined)?.status).toBe('completed')
    expect(scheduleRow?.enabled).toBe(false)
    const runJobs = dbh.db.select().from(jobTable).where(eq(jobTable.scheduleId, sub.id)).all()
    expect(runJobs).toHaveLength(1)
    expect(runJobs[0]).toMatchObject({ type: 'mcp.event', status: 'completed' })
  })

  it('drains hasMore poll batches with truncated warning surfaced into the wakeup envelope', async () => {
    const h = setupHarness({ maxBufferPerEvent: 60 })
    await h.start()

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'poll.only',
      lifecycle: 'manual',
      debounceMs: 200,
      instruction: 'Process poll updates'
    })
    expect(sub.deliveryMode).toBe('poll')

    // Pause before seeding stale cursor='0' so no initial cursor-less poll races ahead.
    expect(h.service.pauseSubscription(sub.id)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const pollRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    dbh.db
      .update(jobScheduleTable)
      .set({ metadata: { ...pollRow?.metadata, cursor: '0' } })
      .where(eq(jobScheduleTable.id, sub.id))
      .run()

    // Emit 65 events with buffer cap 60 -> 5 evicted (truncated=true), 60 remain (>50 limit -> hasMore=true).
    for (let i = 1; i <= 65; i++) {
      h.bus.emit('poll.only', { item: i }, { eventId: `p${i}` })
    }

    expect(h.service.resumeSubscription(sub.id)).toBe(true)

    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1), { timeout: 4_000 })
    expect(h.deliveries[0].content).toContain('WARNING: truncated=true')
    expect(h.deliveries[0].content).toContain('count=60')
  })

  it('opens circuit breaker after 15 consecutive unattended fires and resets on resume', async () => {
    const h = setupHarness()
    await h.start()

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'manual',
      debounceMs: 200,
      instruction: 'Continuous check'
    })

    const subRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    dbh.db
      .update(jobScheduleTable)
      .set({
        metadata: {
          ...subRow?.metadata,
          consecutiveAutoFires: MCP_EVENTS_CIRCUIT_BREAKER_LIMIT
        }
      })
      .where(eq(jobScheduleTable.id, sub.id))
      .run()

    h.service.ingestOccurrences(sub.id, [{ eventId: 'trip-1', name: 'push.item', timestamp: '2026-12-16T00:00:00Z' }])
    await h.service.flushBatch(sub.id)

    expect(h.deliveries).toHaveLength(0)
    const tripped = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    expect((tripped?.metadata as { status?: string } | undefined)?.status).toBe('circuit_open')
    expect(tripped?.enabled).toBe(false)

    expect(h.service.resumeSubscription(sub.id)).toBe(true)
    const resumed = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    const resumedMeta = (resumed?.metadata as { status?: string; consecutiveAutoFires?: number } | undefined) ?? {}
    expect(resumedMeta.status).toBe('active')
    expect(resumedMeta.consecutiveAutoFires).toBe(0)
  })

  it('pauses active subscriptions on killAll and clears cursors when server is disabled or reconfigured', async () => {
    const h = setupHarness()
    await h.start()

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'manual',
      debounceMs: 200,
      instruction: 'Watch'
    })
    const subRowBeforeReconfig = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    dbh.db
      .update(jobScheduleTable)
      .set({ metadata: { ...subRowBeforeReconfig?.metadata, cursor: '42' } })
      .where(eq(jobScheduleTable.id, sub.id))
      .run()

    h.setServerKey('key-ext-2')
    mcpServerService.update('srv-ext', { baseUrl: 'https://changed.example/mcp' })

    const updatedSchedule = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    const updatedMeta = (updatedSchedule?.metadata as { status?: string; cursor?: string | null } | undefined) ?? {}
    expect(updatedMeta.status).toBe('paused')
    expect(updatedMeta.cursor).toBeNull()

    expect(h.service.resumeSubscription(sub.id)).toBe(true)
    expect(h.service.killAll()).toBe(1)
    const afterKill = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    expect((afterKill?.metadata as { status?: string } | undefined)?.status).toBe('paused')

    // Deleting the external mcp_server via McpServerService fires onChanged to pause the schedule and clear its cursor.
    expect(h.service.resumeSubscription(sub.id)).toBe(true)
    const beforeDelete = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    dbh.db
      .update(jobScheduleTable)
      .set({ metadata: { ...beforeDelete?.metadata, cursor: '99' } })
      .where(eq(jobScheduleTable.id, sub.id))
      .run()
    mcpServerService.delete('srv-ext')
    const afterDelete = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    const afterDeleteMeta = (afterDelete?.metadata as { status?: string; cursor?: string | null } | undefined) ?? {}
    expect(afterDeleteMeta.status).toBe('paused')
    expect(afterDeleteMeta.cursor).toBeNull()
  })

  it('dispatches persistent cherry-events triggers through startAgentSessionRun with readonly_notify default', async () => {
    const publisher = internalEventRegistry.registerEvent({
      name: 'test.internal_signal',
      delivery: ['push', 'poll'],
      heartbeatMs: 30_000
    })
    onTestFinished(() => publisher.dispose())

    const h = setupHarness()
    await h.start()

    await h.service.createSubscription({
      scope: 'agent',
      agentId: 'agent-1',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Check workspace diff',
      permissionProfile: 'readonly_notify'
    })

    publisher.emit({ path: '/tmp/foo.ts', kind: 'change' })
    await vi.waitFor(() => expect(startRunMock).toHaveBeenCalledTimes(1), { timeout: 3_000 })

    expect(startRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        headless: true,
        autoApproveHeadlessTools: false,
        readonlyEventTurn: true
      })
    )
    const nonReuseCall = startRunMock.mock.calls[0]?.[0] as { sessionId?: string } | undefined
    const nonReuseSession = nonReuseCall?.sessionId
      ? dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, nonReuseCall.sessionId)).get()
      : undefined
    expect(nonReuseSession?.type).toBe('conversation')
    expect(nonReuseSession?.taskId).toBeNull()
  })

  it('rejects invalid demand-driven internal event arguments without persisting and auto-attaches late providers', async () => {
    const sourceDisp = internalEventRegistry.registerEventSource(
      {
        name: 'test.demand_source',
        delivery: ['push'],
        heartbeatMs: 30_000
      },
      {
        validateArguments: (args) => {
          if (!args || typeof args.target !== 'string') throw new Error('target must be a string')
        },
        activate: () => ({ dispose: () => {} })
      }
    )
    onTestFinished(() => sourceDisp.dispose())

    const h = setupHarness()
    await h.start()

    await expect(
      h.service.createSubscription({
        scope: 'session',
        agentId: 'agent-1',
        sessionId: 'sess-1',
        serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
        eventName: 'test.demand_source',
        arguments: { target: 123 },
        lifecycle: 'manual',
        instruction: 'Invalid args check'
      })
    ).rejects.toThrow(/target must be a string/)
    expect(dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.type, 'mcp.event')).all()).toHaveLength(0)

    const now = Date.now()
    dbh.db
      .insert(jobScheduleTable)
      .values({
        id: 'late-provider-sub',
        type: 'mcp.event',
        name: 'session:test.late_provider:seeded',
        trigger: {
          kind: 'external',
          driver: 'mcp_event',
          config: {
            serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
            eventName: 'test.late_provider',
            deliveryMode: 'push',
            lifecycle: 'manual',
            expiresAt: null,
            debounceMs: 200
          }
        },
        jobInputTemplate: {
          scope: 'session',
          agentId: 'agent-1',
          sessionId: 'sess-1',
          serverName: 'Cherry Studio Events',
          instruction: 'Wait for late provider',
          reuseSession: false,
          permissionProfile: 'readonly_notify'
        },
        enabled: true,
        catchUpPolicy: { kind: 'skip-missed' },
        metadata: {
          status: 'active',
          lastError: null,
          consecutiveAutoFires: 0,
          serverKey: 'cherry-events:v1',
          cursor: null,
          recentEventIds: [],
          pendingBatch: null
        },
        createdAt: now,
        updatedAt: now
      })
      .run()

    h.service.recoverActiveSubscriptions()
    expect(h.deliveries).toHaveLength(0)

    const latePub = internalEventRegistry.registerEvent({
      name: 'test.late_provider',
      delivery: ['push'],
      heartbeatMs: 30_000
    })
    onTestFinished(() => latePub.dispose())

    latePub.emit({ ok: true })
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1), { timeout: 3_000 })
    expect(h.deliveries[0].content).toContain('"ok":true')
  })

  it('validates external inputSchema required & additionalProperties before persisting', async () => {
    const h = setupHarness()
    h.bus.registerEvent({
      name: 'component.updated',
      delivery: ['poll'],
      inputSchema: {
        type: 'object',
        required: ['ids'],
        additionalProperties: false,
        properties: {
          ids: { type: 'array' }
        }
      }
    })
    await h.start()

    await expect(
      h.service.createSubscription({
        scope: 'session',
        agentId: 'agent-1',
        sessionId: 'sess-1',
        serverId: 'srv-ext',
        eventName: 'component.updated',
        lifecycle: 'manual',
        instruction: 'Missing required ids'
      })
    ).rejects.toThrow(/requires argument\(s\): ids/)

    await expect(
      h.service.createSubscription({
        scope: 'session',
        agentId: 'agent-1',
        sessionId: 'sess-1',
        serverId: 'srv-ext',
        eventName: 'component.updated',
        arguments: { ids: ['agents/mcp-expert'], extra: true },
        lifecycle: 'manual',
        instruction: 'Unknown argument'
      })
    ).rejects.toThrow(/does not accept unknown argument\(s\): extra/)

    expect(dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.type, 'mcp.event')).all()).toHaveLength(0)
  })

  it('pauses poll subscriptions immediately on permanent JSON-RPC errors and clamps TTL sleep to expiresAt', async () => {
    const h = setupHarness()
    h.bus.registerEvent({
      name: 'poll.only',
      delivery: ['poll'],
      defaultPollIntervalMs: 900_000
    })
    await h.start()

    const pollSpy = vi
      .spyOn(application.get('McpRuntimeService'), 'pollEvents')
      .mockRejectedValueOnce(
        new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid arguments for component.updated')
      )

    const erroredSub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'poll.only',
      lifecycle: 'manual',
      instruction: 'Handle permanent RPC error'
    })

    await vi.waitFor(
      () => {
        const stored = h.service.listSubscriptions({ agentId: 'agent-1' }).find((s) => s.id === erroredSub.id)
        expect(stored?.status).toBe('paused')
        expect(stored?.lastError).toContain('Invalid arguments')
      },
      { timeout: 3_000 }
    )
    expect(pollSpy).toHaveBeenCalledTimes(1)

    pollSpy.mockResolvedValue({
      events: [],
      cursor: 'seq:20',
      truncated: false,
      hasMore: false,
      nextPollMs: 900_000
    })

    const ttlSub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'poll.only',
      lifecycle: 'ttl',
      ttlMs: 120,
      instruction: 'Expire promptly despite 15m nextPollMs'
    })

    await vi.waitFor(
      () => {
        const stored = h.service.listSubscriptions({ agentId: 'agent-1' }).find((s) => s.id === ttlSub.id)
        expect(stored?.status).toBe('completed')
      },
      { timeout: 3_000 }
    )
  })

  it('passes real listener and skips fire counting when busy, enforces readonly permissions, persists pendingBatchJson, enforces TTL timers, and trips circuit on 15th fire unless reset by human turn', async () => {
    const pub = internalEventRegistry.registerEvent({
      name: 'test.internal_signal',
      delivery: ['push', 'poll'],
      heartbeatMs: 30_000
    })
    onTestFinished(() => pub.dispose())

    // Pre-existing historical occurrence before watch creation must NOT replay to fresh internal watch (#16).
    pub.emit({ path: '/tmp/before.ts', kind: 'old' })

    const h = setupHarness()
    await h.start()

    // #17: missing ttlMs for ttl lifecycle must throw.
    await expect(
      h.service.createSubscription({
        scope: 'session',
        agentId: 'agent-1',
        sessionId: 'sess-ttl-err',
        serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
        eventName: 'test.internal_signal',
        lifecycle: 'ttl',
        instruction: 'Missing TTL'
      })
    ).rejects.toThrow(/positive/i)

    // Quiet internal ttl watch still expires on schedule (#17).
    const quietTtl = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-quiet-ttl',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'ttl',
      ttlMs: 120,
      instruction: 'Quiet TTL expiry'
    })
    await vi.waitFor(
      () =>
        expect(h.service.listSubscriptions({ agentId: 'agent-1' }).find((s) => s.id === quietTtl.id)?.status).toBe(
          'completed'
        ),
      { timeout: 2_000 }
    )

    // #2: Session readonly_notify watch on pi-durable falls back to default (with autoApproveHeadlessTools: false),
    // while claude-code receives 'plan' to enforce hard read-only guards.
    const sessWatch = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-rw',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'once',
      debounceMs: 60,
      instruction: 'Watch read-only',
      permissionProfile: 'readonly_notify'
    })
    pub.emit({ path: '/tmp/after.ts', kind: 'new' })
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1), { timeout: 2_000 })
    expect(h.deliveries[0]).toMatchObject({
      wakeupKind: 'mcp-events',
      autoApproveHeadlessTools: false,
      permissionModeOverride: 'default'
    })
    expect(h.deliveries[0].content).not.toContain('/tmp/before.ts')
    expect(h.service.listSubscriptions({ sessionId: 'sess-rw' })[0]?.status).toBe('completed')
    void sessWatch

    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-claude', type: 'claude-code', name: 'Claude Agent', instructions: '', orderKey: 'a1' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'sess-claude', agentId: 'agent-claude', workspaceId: 'ws-1', name: 'Claude Sess', orderKey: 's1' })
      .run()
    await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-claude',
      sessionId: 'sess-claude',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'once',
      debounceMs: 60,
      instruction: 'Watch read-only on Claude',
      permissionProfile: 'readonly_notify'
    })
    pub.emit({ path: '/tmp/claude.ts', kind: 'new' })
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(2), { timeout: 2_000 })
    expect(h.deliveries[1]).toMatchObject({
      wakeupKind: 'mcp-events',
      autoApproveHeadlessTools: false,
      permissionModeOverride: 'plan'
    })

    // B1 runtime contract check: real Claude guard evaluator blocks Write in plan mode while allowing Read.
    const headlessPlan = {
      permissionMode: 'plan' as const,
      builtinRole: undefined,
      mountedServers: new Set<string>(),
      pluginDirectories: new Map<string, string>(),
      cwd: '/tmp/workspace',
      agentDataPath: '/tmp/agent-data',
      interaction: { currentTurn: 'headless' as const, userResponse: 'unavailable' as const },
      isDisabled: () => false
    }
    await expect(
      evaluateToolGuards(CLAUDE_TOOL_GUARD_RULES, {
        ...headlessPlan,
        toolName: 'Write',
        input: { file_path: '/tmp/workspace/out.txt', content: 'blocked' }
      })
    ).resolves.toMatchObject({ effect: 'deny' })
    await expect(
      evaluateToolGuards(CLAUDE_TOOL_GUARD_RULES, {
        ...headlessPlan,
        toolName: 'Read',
        input: { file_path: '/tmp/workspace/out.txt' }
      })
    ).resolves.toBeUndefined()

    // #1 + #9 + #21: Standing trigger passes non-empty listeners, does not count busy rejections,
    // resets streak on interactive turn, persists pendingBatchJson across restart, and opens circuit on 15th fire.
    const standing = await h.service.createSubscription({
      scope: 'agent',
      agentId: 'agent-1',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'persistent',
      debounceMs: 60,
      instruction: 'Standing trigger',
      reuseSession: true
    })

    startRunMock.mockResolvedValueOnce({ mode: 'not-started', reason: 'busy' })
    h.service.ingestOccurrences(standing.id, [
      { eventId: 'ev-busy-1', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { n: 1 } }
    ])
    await vi.waitFor(() => expect(startRunMock).toHaveBeenCalledTimes(1), { timeout: 2_000 })
    const call0 = startRunMock.mock.calls[0]?.[0] as { listeners?: unknown[] } | undefined
    expect(Array.isArray(call0?.listeners) && call0.listeners.length >= 1).toBe(true)

    const afterBusySchedule = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, standing.id)).get()
    const afterBusyMeta =
      (afterBusySchedule?.metadata as
        | { consecutiveAutoFires?: number; pendingBatch?: { events: Array<{ eventId: string }> } | null }
        | undefined) ?? {}
    expect(afterBusyMeta.consecutiveAutoFires).toBe(0)
    expect(afterBusyMeta.pendingBatch?.events.map((e) => e.eventId)).toEqual(['ev-busy-1'])

    // Recovering active subscriptions on a fresh service instance flushes durable pendingBatch across restart (#9).
    await h.service._doStop()
    BaseService.resetInstances()
    const restartedService = new McpEventSubscriptionService()
    onTestFinished(() => restartedService._doStop())
    await restartedService._doInit()
    await restartedService._doAllReady()
    await vi.waitFor(() => expect(startRunMock).toHaveBeenCalledTimes(2), { timeout: 2_000 })

    const afterFlushedSchedule = dbh.db
      .select()
      .from(jobScheduleTable)
      .where(eq(jobScheduleTable.id, standing.id))
      .get()
    const afterFlushedMeta =
      (afterFlushedSchedule?.metadata as
        | {
            consecutiveAutoFires?: number
            pendingBatch?: unknown
          }
        | undefined) ?? {}
    expect(afterFlushedMeta.consecutiveAutoFires).toBe(1)
    expect(afterFlushedMeta.pendingBatch).toBeNull()

    // Human turn on FK-bound sticky session resets consecutiveAutoFires (#21).
    const stickySession = agentSessionService.getByTaskScheduleId(standing.id)
    expect(stickySession?.id).toBeTruthy()
    h.interactiveTurnEmitter.fire({ sessionId: stickySession!.id })
    const resetMeta = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, standing.id)).get()
      ?.metadata as { consecutiveAutoFires?: number } | undefined
    expect(resetMeta?.consecutiveAutoFires).toBe(0)

    // 14 prior fires -> 15th fire trips circuit_open IMMEDIATELY (#21).
    const preTripRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, standing.id)).get()
    dbh.db
      .update(jobScheduleTable)
      .set({
        metadata: {
          ...preTripRow?.metadata,
          consecutiveAutoFires: MCP_EVENTS_CIRCUIT_BREAKER_LIMIT - 1
        }
      })
      .where(eq(jobScheduleTable.id, standing.id))
      .run()
    restartedService.ingestOccurrences(standing.id, [
      { eventId: 'ev-15', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { n: 15 } }
    ])
    await restartedService.flushBatch(standing.id)
    const trippedSchedule = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, standing.id)).get()
    const trippedMeta = trippedSchedule?.metadata as { consecutiveAutoFires?: number; status?: string } | undefined
    expect(trippedMeta?.consecutiveAutoFires).toBe(MCP_EVENTS_CIRCUIT_BREAKER_LIMIT)
    expect(trippedMeta?.status).toBe('circuit_open')
    expect(trippedSchedule?.enabled).toBe(false)

    // B2 & B3 & #17: standing trigger preserves events ingested during async admission, aborts when paused
    // beforePersist, passes wakeupKind='mcp-events', and bounds oversized pendingBatch payloads (#15).
    const concurrentSub = await restartedService.createSubscription({
      scope: 'agent',
      agentId: 'agent-1',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'persistent',
      debounceMs: 60,
      instruction: 'Handle bursts safely'
    })

    // #15: ingesting > 100 events caps pendingBatch and marks truncated=true.
    const bulkEvents = Array.from({ length: 120 }, (_, i) => ({
      eventId: `bulk-${i}`,
      name: 'test.internal_signal',
      timestamp: new Date().toISOString(),
      data: { i }
    }))
    restartedService.ingestOccurrences(concurrentSub.id, bulkEvents)
    const afterBulk = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, concurrentSub.id)).get()
    const afterBulkMeta =
      (afterBulk?.metadata as { pendingBatch?: { events: unknown[]; truncated: boolean } | null } | undefined) ?? {}
    expect(afterBulkMeta.pendingBatch?.events.length).toBeLessThanOrEqual(100)
    expect(afterBulkMeta.pendingBatch?.truncated).toBe(true)

    // Reset pending batch to single event ev-A, then inject ev-B during async startAgentSessionRun preparation.
    dbh.db
      .update(jobScheduleTable)
      .set({
        metadata: {
          ...afterBulk?.metadata,
          pendingBatch: { events: [{ eventId: 'ev-A', data: { n: 1 } }], truncated: false }
        }
      })
      .where(eq(jobScheduleTable.id, concurrentSub.id))
      .run()
    startRunMock.mockImplementationOnce(async (rawOpts) => {
      const opts = rawOpts as {
        wakeupKind?: string
        beforePersist?: (tx: unknown) => void
        onPersist?: (tx: unknown, m: unknown) => void
      }
      expect(opts.wakeupKind).toBe('mcp-events')
      restartedService.ingestOccurrences(concurrentSub.id, [
        { eventId: 'ev-B', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { n: 2 } }
      ])
      dbh.db.transaction((tx) => {
        opts.beforePersist?.(tx)
        opts.onPersist?.(tx, { assistantMessageId: 'a1', userMessageId: 'u1' })
      })
      return { mode: 'started' }
    })
    await restartedService.flushBatch(concurrentSub.id)
    const afterRaceSchedule = dbh.db
      .select()
      .from(jobScheduleTable)
      .where(eq(jobScheduleTable.id, concurrentSub.id))
      .get()
    const afterRaceMeta =
      (afterRaceSchedule?.metadata as { pendingBatch?: { events: Array<{ eventId: string }> } | null } | undefined) ??
      {}
    expect(afterRaceMeta.pendingBatch?.events.map((e) => e.eventId)).toEqual(['ev-B'])

    // B3: Pausing subscription during async branch preparation aborts inside beforePersist without admitting a run.
    let beforePersistCalls = 0
    startRunMock.mockImplementationOnce(async (rawOpts) => {
      const opts = rawOpts as { beforePersist?: (tx: unknown) => void }
      restartedService.pauseSubscription(concurrentSub.id, 'User paused mid-flight')
      beforePersistCalls++
      dbh.db.transaction((tx) => {
        opts.beforePersist?.(tx)
      })
      return { mode: 'started' }
    })
    await restartedService.flushBatch(concurrentSub.id)
    expect(beforePersistCalls).toBe(1)

    // Verify job run rows were recorded and deleteSubscription removes the job_schedule row.
    expect(
      dbh.db.select().from(jobTable).where(eq(jobTable.scheduleId, standing.id)).all().length
    ).toBeGreaterThanOrEqual(1)
    expect(restartedService.deleteSubscription(standing.id)).toBe(true)
    expect(dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, standing.id)).all()).toHaveLength(0)
  })

  it('commits and rolls back session-watch deliveries atomically with real AgentSessionDeliveryService', async () => {
    const h = setupHarness()
    await h.start()

    const realDelivery = new AgentSessionDeliveryService()
    MockApplicationUtils.setService('AgentSessionDeliveryService', realDelivery)
    MockApplicationUtils.setService('AiStreamManager', { isWriteQuiesced: false })

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 5_000,
      instruction: 'Deliver atomically'
    })

    // First batch commits message and clears pendingBatch atomically.
    h.service.ingestOccurrences(sub.id, [
      { eventId: 'real-ev-1', name: 'push.item', timestamp: new Date().toISOString(), data: { seq: 1 } }
    ])
    await h.service.flushBatch(sub.id)
    const hold = realDelivery.pause('stop-background-kick')
    onTestFinished(() => hold.dispose())

    expect(
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(and(eq(agentSessionMessageTable.sessionId, 'sess-1'), eq(agentSessionMessageTable.role, 'user')))
        .all()
    ).toHaveLength(1)
    const afterCommit = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    expect((afterCommit.metadata as { pendingBatch?: unknown }).pendingBatch).toBeNull()

    // Second batch aborts inside DB tx after message insert: both message and job_schedule update roll back.
    h.service.ingestOccurrences(sub.id, [
      { eventId: 'real-ev-2', name: 'push.item', timestamp: new Date().toISOString(), data: { seq: 2 } }
    ])
    dbh.sqlite.exec(`
      CREATE TRIGGER fail_event_schedule_rollback
      BEFORE UPDATE ON job_schedule
      WHEN NEW.id = '${sub.id}'
      BEGIN
        SELECT RAISE(ABORT, 'simulated-event-tx-failure');
      END;
    `)
    await h.service.flushBatch(sub.id)

    expect(
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(and(eq(agentSessionMessageTable.sessionId, 'sess-1'), eq(agentSessionMessageTable.role, 'user')))
        .all()
    ).toHaveLength(1)
    const afterRollback = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    const rolledBackBatch = (afterRollback.metadata as { pendingBatch?: { events: Array<{ eventId: string }> } | null })
      .pendingBatch
    expect(rolledBackBatch?.events.map((e) => e.eventId)).toEqual(['real-ev-2'])

    dbh.sqlite.exec('DROP TRIGGER fail_event_schedule_rollback;')
  })

  it('serializes overlapping standing flushBatch calls so each batch is delivered at most once', async () => {
    const publisher = internalEventRegistry.registerEvent({
      name: 'test.internal_signal',
      delivery: ['push'],
      heartbeatMs: 30_000
    })
    onTestFinished(() => publisher.dispose())

    const h = setupHarness()
    await h.start()

    const sub = await h.service.createSubscription({
      scope: 'agent',
      agentId: 'agent-1',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'persistent',
      debounceMs: 5_000,
      instruction: 'Serialize overlapping flushes'
    })

    h.service.ingestOccurrences(sub.id, [
      { eventId: 'overlap-ev-1', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { seq: 1 } }
    ])

    let releaseFirstRun!: () => void
    let runsStarted = 0
    startRunMock.mockImplementationOnce(async (rawOpts) => {
      runsStarted++
      await new Promise<void>((resolve) => {
        releaseFirstRun = resolve
      })
      const opts = rawOpts as { beforePersist?: (tx: unknown) => void; onPersist?: (tx: unknown, m: unknown) => void }
      dbh.db.transaction((tx) => {
        opts.beforePersist?.(tx)
        opts.onPersist?.(tx, { assistantMessageId: 'a-ol', userMessageId: 'u-ol' })
      })
      return { mode: 'started' }
    })

    const flush1 = h.service.flushBatch(sub.id)
    await vi.waitFor(() => expect(runsStarted).toBe(1), { timeout: 2_000 })

    // Second concurrent flush starts while first is suspended; mutex blocks double-delivery.
    const flush2 = h.service.flushBatch(sub.id)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(runsStarted).toBe(1)

    // Ingest new event mid-flight and let both flushes finish.
    h.service.ingestOccurrences(sub.id, [
      { eventId: 'overlap-ev-2', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { seq: 2 } }
    ])
    releaseFirstRun()
    await Promise.all([flush1, flush2])

    // Flush 1 delivered overlap-ev-1; flush 2 observed pendingBatch === overlap-ev-2 and delivered it once.
    expect(startRunMock).toHaveBeenCalledTimes(2)
    const afterAll = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    expect((afterAll.metadata as { pendingBatch?: unknown }).pendingBatch).toBeNull()
  })

  it('clears cursor, recentEventIds, and pendingBatch when serverKey changes on resume', async () => {
    const h = setupHarness()
    await h.start()

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 10_000,
      instruction: 'Reset stale replay state on server replacement'
    })

    h.service.ingestOccurrences(
      sub.id,
      [
        {
          eventId: 'stale-ev-1',
          name: 'push.item',
          timestamp: new Date().toISOString(),
          data: { seq: 1 }
        }
      ],
      { cursor: 'cursor-old-1' }
    )
    const beforePause = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    const beforePauseMeta = beforePause.metadata as {
      serverKey?: string | null
      cursor?: string | null
      recentEventIds?: string[]
      pendingBatch?: { events: unknown[] } | null
    }
    expect(beforePauseMeta.serverKey).toBe('key-ext-1')
    expect(beforePauseMeta.cursor).toBe('cursor-old-1')
    expect(beforePauseMeta.recentEventIds).toEqual(['stale-ev-1'])
    expect(beforePauseMeta.pendingBatch?.events).toHaveLength(1)

    h.service.pauseSubscription(sub.id, 'Maintenance')
    // Seed a leftover pendingBatch on the paused row to prove resume on serverKey change clears all 3 fields.
    const pausedRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    dbh.db
      .update(jobScheduleTable)
      .set({
        metadata: {
          ...pausedRow.metadata,
          pendingBatch: { events: [{ eventId: 'stale-ev-1', data: { seq: 1 } }], truncated: false }
        }
      })
      .where(eq(jobScheduleTable.id, sub.id))
      .run()

    h.setServerKey('key-ext-2')
    h.service.resumeSubscription(sub.id)

    const afterResume = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    const afterMeta = afterResume.metadata as {
      serverKey?: string | null
      cursor?: string | null
      recentEventIds?: string[]
      pendingBatch?: unknown
    }
    expect(afterMeta.serverKey).toBe('key-ext-2')
    expect(afterMeta.cursor).toBeNull()
    expect(afterMeta.recentEventIds).toEqual([])
    expect(afterMeta.pendingBatch).toBeNull()
  })

  it('falls back dual-mode push/poll subscriptions to poll on permanent push error and delivers polled events', async () => {
    const h = setupHarness()
    await h.start()

    h.openEventStreamSpy.mockImplementationOnce(async () => {
      h.bus.emit('push.item', { seq: 99 }, { eventId: 'polled-fallback-ev' })
      throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'events/stream disabled')
    })

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 30,
      instruction: 'Fallback to polling'
    })
    expect(sub.deliveryMode).toBe('push')

    await vi.waitFor(
      () => {
        const updated = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
        const trigger = updated?.trigger as { kind?: string; driver?: string; config?: { deliveryMode?: string } }
        const meta = updated?.metadata as { cursor?: string | null } | undefined
        expect(trigger.config?.deliveryMode).toBe('poll')
        expect(meta?.cursor).toBeTruthy()
      },
      { timeout: 3_000 }
    )

    h.bus.emit('push.item', { seq: 100 }, { eventId: 'polled-fallback-ev-2' })
    await vi.waitFor(() => expect(h.deliveries.length).toBeGreaterThanOrEqual(1), { timeout: 3_000 })
    expect(h.deliveries[0].content).toContain('polled-fallback-ev')
  })

  it('binds reuseSession subscriptions via agentSession FK and rebinds cleanly when deleted', async () => {
    const publisher = internalEventRegistry.registerEvent({
      name: 'test.internal_signal',
      delivery: ['push'],
      heartbeatMs: 30_000
    })
    onTestFinished(() => publisher.dispose())

    const h = setupHarness()
    await h.start()

    const standing = await h.service.createSubscription({
      scope: 'agent',
      agentId: 'agent-1',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'persistent',
      debounceMs: 30,
      instruction: 'Sticky FK test',
      reuseSession: true
    })

    h.service.ingestOccurrences(standing.id, [
      { eventId: 'fk-ev-1', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { n: 1 } }
    ])
    await h.service.flushBatch(standing.id)

    const rawRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, standing.id)).get()!
    expect(Object.hasOwn(rawRow.metadata ?? {}, 'stickySessionId')).toBe(false)

    const firstSticky = agentSessionService.getByTaskScheduleId(standing.id)
    expect(firstSticky?.id).toBeTruthy()

    // Second fire reuses the exact same session ID.
    h.service.ingestOccurrences(standing.id, [
      { eventId: 'fk-ev-2', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { n: 2 } }
    ])
    await h.service.flushBatch(standing.id)
    expect(startRunMock).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: firstSticky!.id }))

    // Deleting the sticky session causes the next fire to create and bind a fresh session.
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, firstSticky!.id))
      .run()

    h.service.ingestOccurrences(standing.id, [
      { eventId: 'fk-ev-3', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { n: 3 } }
    ])
    await h.service.flushBatch(standing.id)

    const reboundSticky = agentSessionService.getByTaskScheduleId(standing.id)
    expect(reboundSticky?.id).toBeTruthy()
    expect(reboundSticky?.id).not.toBe(firstSticky!.id)
  })

  it('pauses event ingestion/flushes and drains in-flight work during backup/restore quiescence', async () => {
    const publisher = internalEventRegistry.registerEvent({
      name: 'test.internal_signal',
      delivery: ['push'],
      heartbeatMs: 30_000
    })
    onTestFinished(() => publisher.dispose())

    const h = setupHarness()
    await h.start()

    const standing = await h.service.createSubscription({
      scope: 'agent',
      agentId: 'agent-1',
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.internal_signal',
      lifecycle: 'persistent',
      debounceMs: 5_000,
      instruction: 'Pause & drain test'
    })

    h.service.ingestOccurrences(standing.id, [
      { eventId: 'pause-ev-1', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { n: 1 } }
    ])

    let runStarted = false
    let releaseRun!: () => void
    startRunMock.mockImplementationOnce(async (rawOpts) => {
      runStarted = true
      await new Promise<void>((resolve) => {
        releaseRun = resolve
      })
      const opts = rawOpts as { beforePersist?: (tx: unknown) => void; onPersist?: (tx: unknown, m: unknown) => void }
      dbh.db.transaction((tx) => {
        opts.beforePersist?.(tx)
        opts.onPersist?.(tx, { assistantMessageId: 'a-p', userMessageId: 'u-p' })
      })
      return { mode: 'started' }
    })

    const inFlightFlush = h.service.flushBatch(standing.id)
    await vi.waitFor(() => expect(runStarted).toBe(true), { timeout: 2_000 })

    const hold = h.service.pause('restore-test')
    const shortDrain = await h.service.drainInFlight({ timeoutMs: 25 })
    expect(shortDrain.settled).toBe(false)

    // Subsequent ingestions while paused must not mutate the database.
    h.service.ingestOccurrences(standing.id, [
      {
        eventId: 'ignored-while-paused',
        name: 'test.internal_signal',
        timestamp: new Date().toISOString(),
        data: { n: 2 }
      }
    ])

    releaseRun()
    const fullDrain = await h.service.drainInFlight({ timeoutMs: 1_000 })
    expect(fullDrain.settled).toBe(true)
    await inFlightFlush

    const afterPaused = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, standing.id)).get()!
    expect((afterPaused.metadata as { pendingBatch?: unknown }).pendingBatch).toBeNull()
    hold.dispose()
  })

  it('retains push stream events replayed immediately after notifications/events/active over SSE on resume', async () => {
    const h = setupHarness()
    const sseControllers: Array<ReadableStreamDefaultController<Uint8Array>> = []
    const encoder = new TextEncoder()
    const sseConnections: ClientMcpConnection[] = []
    const sseNotifEmitter = new Emitter<{ serverId: string; notification: McpEventStreamNotification }>()
    const sseOpenSpy = vi.fn(
      (_serverId: string, params: Parameters<ClientMcpConnection['openEventStream']>[0], signal?: AbortSignal) =>
        sseConn.openEventStream(params, { signal: signal ?? new AbortController().signal, timeoutMs: 10_000 })
    )

    const sseConn = new ClientMcpConnection(
      { name: 'cherry-sse-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      {
        toolsChanged: vi.fn(),
        promptsChanged: vi.fn(),
        resourcesChanged: vi.fn(),
        resourceUpdated: vi.fn(),
        taskUpdated: vi.fn(),
        eventsChanged: vi.fn(),
        eventStreamNotification: (notification) => sseNotifEmitter.fire({ serverId: 'srv-ext', notification }),
        log: vi.fn()
      }
    )
    sseConnections.push(sseConn)

    const ssePayload = (method: string, params: Record<string, unknown>) =>
      `data: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`

    await sseConn.connect(
      new StreamableHTTPClientTransport(new URL('http://events-sse.test/mcp'), {
        fetch: async (_input, init) => {
          const methodInit = init?.method?.toUpperCase() ?? 'GET'
          if (methodInit !== 'POST' || typeof init?.body !== 'string') {
            return new Response(null, { status: 405 })
          }
          const rpc = JSON.parse(init.body) as { id?: string | number; method?: string; params?: { cursor?: string } }
          if (rpc.id === undefined) {
            return new Response(null, { status: 202 })
          }
          if (rpc.method === 'server/discover') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                supportedVersions: ['2026-07-28'],
                capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } }
              }
            })
          }
          if (rpc.method === 'initialize') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                protocolVersion: '2026-07-28',
                capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
                serverInfo: { name: 'sse-srv', version: '1.0.0' }
              }
            })
          }
          if (rpc.method === 'events/list') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                resultType: 'complete',
                events: [{ name: 'push.item', delivery: ['push', 'poll'], heartbeatMs: 5_000 }]
              }
            })
          }
          if (rpc.method === 'events/stream') {
            const meta = { 'io.modelcontextprotocol/subscriptionId': rpc.id }
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                sseControllers.push(controller)
                init?.signal?.addEventListener(
                  'abort',
                  () => {
                    try {
                      controller.close()
                    } catch {
                      // Stream may already be closed.
                    }
                  },
                  { once: true }
                )
                if (!rpc.params?.cursor) {
                  controller.enqueue(
                    encoder.encode(
                      ssePayload('notifications/events/active', {
                        cursor: '1',
                        truncated: false,
                        heartbeatMs: 5_000,
                        _meta: meta
                      })
                    )
                  )
                } else {
                  controller.enqueue(
                    encoder.encode(
                      [
                        ssePayload('notifications/events/active', {
                          cursor: '3',
                          truncated: false,
                          heartbeatMs: 5_000,
                          _meta: meta
                        }),
                        ssePayload('notifications/events/event', {
                          eventId: 'replayed-ev-2',
                          name: 'push.item',
                          timestamp: new Date().toISOString(),
                          cursor: '2',
                          data: { seq: 2 },
                          _meta: meta
                        }),
                        ssePayload('notifications/events/event', {
                          eventId: 'replayed-ev-3',
                          name: 'push.item',
                          timestamp: new Date().toISOString(),
                          cursor: '3',
                          data: { seq: 3 },
                          _meta: meta
                        })
                      ].join('')
                    )
                  )
                }
              }
            })
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
          }
          return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { resultType: 'complete' } })
        }
      })
    )

    onTestFinished(async () => {
      for (const c of sseControllers) {
        try {
          c.close()
        } catch {
          // Ignore already closed streams.
        }
      }
      sseNotifEmitter.dispose()
      for (const conn of sseConnections) await conn.close().catch(() => undefined)
    })

    MockApplicationUtils.setService('McpRuntimeService', {
      onEventStreamNotification: sseNotifEmitter.event,
      getTaskServerIdentity: (id: string) =>
        id === 'srv-ext' ? { id: 'srv-ext', name: 'External Events MCP', serverKey: 'key-ext-1' } : null,
      pollEvents: h.pollEventsSpy,
      openEventStream: sseOpenSpy
    })
    MockApplicationUtils.setService('McpCatalogService', {
      listEvents: async () =>
        (await sseConn.listEvents()).map((d) => ({ ...d, desktopSupport: classifyDesktopEventSupport(d) }))
    })

    await h.service._doInit()
    await h.service._doAllReady()

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Replay buffered push events over SSE'
    })

    await vi.waitFor(
      () => {
        expect(sseOpenSpy).toHaveBeenCalledTimes(1)
        const row = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
        expect((row?.metadata as { cursor?: string | null } | undefined)?.cursor).toBe('1')
      },
      { timeout: 3_000 }
    )

    expect(h.service.pauseSubscription(sub.id)).toBe(true)
    expect(h.service.resumeSubscription(sub.id)).toBe(true)

    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1), { timeout: 3_000 })
    expect(h.deliveries[0].content).toContain('count=2')
    expect(h.deliveries[0].content).toContain('replayed-ev-2')
    expect(h.deliveries[0].content).toContain('replayed-ev-3')

    const resumedRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    expect((resumedRow?.metadata as { cursor?: string | null } | undefined)?.cursor).toBe('3')
  })

  it('preserves surviving replayed push events alongside truncated=true warning over SSE on resume', async () => {
    const h = setupHarness()
    const sseControllers: Array<ReadableStreamDefaultController<Uint8Array>> = []
    const encoder = new TextEncoder()
    const sseNotifEmitter = new Emitter<{ serverId: string; notification: McpEventStreamNotification }>()
    const sseOpenSpy = vi.fn(
      (_serverId: string, params: Parameters<ClientMcpConnection['openEventStream']>[0], signal?: AbortSignal) =>
        sseConn.openEventStream(params, { signal: signal ?? new AbortController().signal, timeoutMs: 10_000 })
    )

    const sseConn = new ClientMcpConnection(
      { name: 'cherry-sse-trunc-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      {
        toolsChanged: vi.fn(),
        promptsChanged: vi.fn(),
        resourcesChanged: vi.fn(),
        resourceUpdated: vi.fn(),
        taskUpdated: vi.fn(),
        eventsChanged: vi.fn(),
        eventStreamNotification: (notification) => sseNotifEmitter.fire({ serverId: 'srv-ext', notification }),
        log: vi.fn()
      }
    )

    const ssePayload = (method: string, params: Record<string, unknown>) =>
      `data: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`

    await sseConn.connect(
      new StreamableHTTPClientTransport(new URL('http://events-sse-trunc.test/mcp'), {
        fetch: async (_input, init) => {
          const methodInit = init?.method?.toUpperCase() ?? 'GET'
          if (methodInit !== 'POST' || typeof init?.body !== 'string') {
            return new Response(null, { status: 405 })
          }
          const rpc = JSON.parse(init.body) as { id?: string | number; method?: string; params?: { cursor?: string } }
          if (rpc.id === undefined) return new Response(null, { status: 202 })
          if (rpc.method === 'server/discover') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                supportedVersions: ['2026-07-28'],
                capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } }
              }
            })
          }
          if (rpc.method === 'initialize') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                protocolVersion: '2026-07-28',
                capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
                serverInfo: { name: 'sse-srv', version: '1.0.0' }
              }
            })
          }
          if (rpc.method === 'events/list') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                resultType: 'complete',
                events: [{ name: 'push.item', delivery: ['push', 'poll'], heartbeatMs: 5_000 }]
              }
            })
          }
          if (rpc.method === 'events/stream') {
            const meta = { 'io.modelcontextprotocol/subscriptionId': rpc.id }
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                sseControllers.push(controller)
                init?.signal?.addEventListener(
                  'abort',
                  () => {
                    try {
                      controller.close()
                    } catch {
                      // Stream may already be closed.
                    }
                  },
                  { once: true }
                )
                if (!rpc.params?.cursor) {
                  controller.enqueue(
                    encoder.encode(
                      ssePayload('notifications/events/active', {
                        cursor: '1',
                        truncated: false,
                        heartbeatMs: 5_000,
                        _meta: meta
                      })
                    )
                  )
                } else {
                  controller.enqueue(
                    encoder.encode(
                      [
                        ssePayload('notifications/events/active', {
                          cursor: '4',
                          truncated: true,
                          heartbeatMs: 5_000,
                          _meta: meta
                        }),
                        ssePayload('notifications/events/event', {
                          eventId: 'trunc-ev-3',
                          name: 'push.item',
                          timestamp: new Date().toISOString(),
                          cursor: '3',
                          data: { seq: 3 },
                          _meta: meta
                        }),
                        ssePayload('notifications/events/event', {
                          eventId: 'trunc-ev-4',
                          name: 'push.item',
                          timestamp: new Date().toISOString(),
                          cursor: '4',
                          data: { seq: 4 },
                          _meta: meta
                        })
                      ].join('')
                    )
                  )
                }
              }
            })
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
          }
          return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { resultType: 'complete' } })
        }
      })
    )

    onTestFinished(async () => {
      for (const c of sseControllers) {
        try {
          c.close()
        } catch {
          // Ignore already closed streams.
        }
      }
      sseNotifEmitter.dispose()
      await sseConn.close().catch(() => undefined)
    })

    MockApplicationUtils.setService('McpRuntimeService', {
      onEventStreamNotification: sseNotifEmitter.event,
      getTaskServerIdentity: (id: string) =>
        id === 'srv-ext' ? { id: 'srv-ext', name: 'External Events MCP', serverKey: 'key-ext-1' } : null,
      pollEvents: h.pollEventsSpy,
      openEventStream: sseOpenSpy
    })
    MockApplicationUtils.setService('McpCatalogService', {
      listEvents: async () =>
        (await sseConn.listEvents()).map((d) => ({ ...d, desktopSupport: classifyDesktopEventSupport(d) }))
    })

    await h.service._doInit()
    await h.service._doAllReady()

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Replay truncated push events over SSE'
    })

    await vi.waitFor(
      () => {
        expect(sseOpenSpy).toHaveBeenCalledTimes(1)
        const row = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
        expect((row?.metadata as { cursor?: string | null } | undefined)?.cursor).toBe('1')
      },
      { timeout: 3_000 }
    )

    expect(h.service.pauseSubscription(sub.id)).toBe(true)
    expect(h.service.resumeSubscription(sub.id)).toBe(true)

    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1), { timeout: 3_000 })
    expect(h.deliveries[0].content).toContain('WARNING: truncated=true')
    expect(h.deliveries[0].content).toContain('count=2')
    expect(h.deliveries[0].content).toContain('trunc-ev-3')
    expect(h.deliveries[0].content).toContain('trunc-ev-4')

    const resumedRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    expect((resumedRow?.metadata as { cursor?: string | null } | undefined)?.cursor).toBe('4')
  })

  it('processes early events and immediate termination arriving before openEventStream resolves, and discards buffers from failed opens', async () => {
    const h = setupHarness()
    await h.start()

    const closeSpy = vi.fn()
    h.openEventStreamSpy
      .mockImplementationOnce(async () => {
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'active',
            streamId: 'shared-stream-id',
            cursor: '9',
            truncated: false,
            heartbeatMs: 30_000
          }
        })
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'event',
            streamId: 'shared-stream-id',
            cursor: '9',
            event: {
              eventId: 'early-failed-ev',
              name: 'push.item',
              timestamp: new Date().toISOString(),
              data: { seq: 9 }
            }
          }
        })
        throw new Error('stream open failed')
      })
      .mockImplementationOnce(async () => {
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'active',
            streamId: 'shared-stream-id',
            cursor: '10',
            truncated: false,
            heartbeatMs: 30_000
          }
        })
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'event',
            streamId: 'shared-stream-id',
            cursor: '10',
            event: {
              eventId: 'early-term-ev',
              name: 'push.item',
              timestamp: new Date().toISOString(),
              data: { seq: 10 }
            }
          }
        })
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'terminated',
            streamId: 'shared-stream-id',
            code: -32023,
            message: 'ended'
          }
        })
        return {
          streamId: 'shared-stream-id',
          cursor: '10',
          truncated: false,
          heartbeatMs: 30_000,
          close: closeSpy,
          done: new Promise<void>(() => {})
        }
      })

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Process early events and immediate termination'
    })

    await vi.waitFor(
      () => {
        expect(h.openEventStreamSpy).toHaveBeenCalledTimes(2)
        expect(closeSpy).toHaveBeenCalled()
        expect(h.pollEventsSpy).toHaveBeenCalled()
        expect(h.deliveries).toHaveLength(1)
      },
      { timeout: 5_000 }
    )
    expect(h.deliveries[0].content).toContain('early-term-ev')
    expect(h.deliveries[0].content).not.toContain('early-failed-ev')

    const updated = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    const trigger = updated.trigger as { config?: { deliveryMode?: string } }
    expect(trigger.config?.deliveryMode).toBe('poll')
  })

  it('preserves subsequent activation frames reporting truncated=true in the same SSE read on resume', async () => {
    const h = setupHarness()
    const sseControllers: Array<ReadableStreamDefaultController<Uint8Array>> = []
    const encoder = new TextEncoder()
    const sseNotifEmitter = new Emitter<{ serverId: string; notification: McpEventStreamNotification }>()
    const sseOpenSpy = vi.fn(
      (_serverId: string, params: Parameters<ClientMcpConnection['openEventStream']>[0], signal?: AbortSignal) =>
        sseConn.openEventStream(params, { signal: signal ?? new AbortController().signal, timeoutMs: 10_000 })
    )

    const sseConn = new ClientMcpConnection(
      { name: 'cherry-sse-subseq-active-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      {
        toolsChanged: vi.fn(),
        promptsChanged: vi.fn(),
        resourcesChanged: vi.fn(),
        resourceUpdated: vi.fn(),
        taskUpdated: vi.fn(),
        eventsChanged: vi.fn(),
        eventStreamNotification: (notification) => sseNotifEmitter.fire({ serverId: 'srv-ext', notification }),
        log: vi.fn()
      }
    )

    const ssePayload = (method: string, params: Record<string, unknown>) =>
      `data: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`

    await sseConn.connect(
      new StreamableHTTPClientTransport(new URL('http://events-sse-subseq.test/mcp'), {
        fetch: async (_input, init) => {
          const methodInit = init?.method?.toUpperCase() ?? 'GET'
          if (methodInit !== 'POST' || typeof init?.body !== 'string') {
            return new Response(null, { status: 405 })
          }
          const rpc = JSON.parse(init.body) as { id?: string | number; method?: string; params?: { cursor?: string } }
          if (rpc.id === undefined) return new Response(null, { status: 202 })
          if (rpc.method === 'server/discover') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                supportedVersions: ['2026-07-28'],
                capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } }
              }
            })
          }
          if (rpc.method === 'initialize') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                protocolVersion: '2026-07-28',
                capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
                serverInfo: { name: 'sse-srv', version: '1.0.0' }
              }
            })
          }
          if (rpc.method === 'events/list') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                resultType: 'complete',
                events: [{ name: 'push.item', delivery: ['push', 'poll'], heartbeatMs: 5_000 }]
              }
            })
          }
          if (rpc.method === 'events/stream') {
            const meta = { 'io.modelcontextprotocol/subscriptionId': rpc.id }
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                sseControllers.push(controller)
                init?.signal?.addEventListener(
                  'abort',
                  () => {
                    try {
                      controller.close()
                    } catch {
                      // Stream may already be closed.
                    }
                  },
                  { once: true }
                )
                if (!rpc.params?.cursor) {
                  controller.enqueue(
                    encoder.encode(
                      ssePayload('notifications/events/active', {
                        cursor: 'C1',
                        truncated: false,
                        heartbeatMs: 5_000,
                        _meta: meta
                      })
                    )
                  )
                } else {
                  controller.enqueue(
                    encoder.encode(
                      [
                        ssePayload('notifications/events/active', {
                          cursor: 'C1',
                          truncated: false,
                          heartbeatMs: 5_000,
                          _meta: meta
                        }),
                        ssePayload('notifications/events/active', {
                          cursor: 'C5',
                          truncated: true,
                          heartbeatMs: 5_000,
                          _meta: meta
                        }),
                        ssePayload('notifications/events/event', {
                          eventId: 'subseq-ev-6',
                          name: 'push.item',
                          timestamp: new Date().toISOString(),
                          cursor: 'C6',
                          data: { seq: 6 },
                          _meta: meta
                        })
                      ].join('')
                    )
                  )
                }
              }
            })
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
          }
          return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { resultType: 'complete' } })
        }
      })
    )

    onTestFinished(async () => {
      for (const c of sseControllers) {
        try {
          c.close()
        } catch {
          // Ignore already closed streams.
        }
      }
      sseNotifEmitter.dispose()
      await sseConn.close().catch(() => undefined)
    })

    MockApplicationUtils.setService('McpRuntimeService', {
      onEventStreamNotification: sseNotifEmitter.event,
      getTaskServerIdentity: (id: string) =>
        id === 'srv-ext' ? { id: 'srv-ext', name: 'External Events MCP', serverKey: 'key-ext-1' } : null,
      pollEvents: h.pollEventsSpy,
      openEventStream: sseOpenSpy
    })
    MockApplicationUtils.setService('McpCatalogService', {
      listEvents: async () =>
        (await sseConn.listEvents()).map((d) => ({ ...d, desktopSupport: classifyDesktopEventSupport(d) }))
    })

    await h.service._doInit()
    await h.service._doAllReady()

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Preserve subsequent mid-stream active truncation warning'
    })

    await vi.waitFor(
      () => {
        expect(sseOpenSpy).toHaveBeenCalledTimes(1)
        const row = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
        expect((row?.metadata as { cursor?: string | null } | undefined)?.cursor).toBe('C1')
      },
      { timeout: 3_000 }
    )

    expect(h.service.pauseSubscription(sub.id)).toBe(true)
    expect(h.service.resumeSubscription(sub.id)).toBe(true)

    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1), { timeout: 3_000 })
    expect(h.deliveries[0].content).toContain('WARNING: truncated=true')
    expect(h.deliveries[0].content).toContain('subseq-ev-6')

    const resumedRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
    expect((resumedRow?.metadata as { cursor?: string | null } | undefined)?.cursor).toBe('C6')
  })

  it('commits initial checkpoint and buffered replay atomically, rolls back on SQLite failure, and releases stale streams', async () => {
    const h = setupHarness()
    await h.start()

    const staleCloseSpy = vi.fn()
    const freshCloseSpy = vi.fn()
    const observedCursors: Array<string | null | undefined> = []
    let failAttemptDone = false

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 100,
      instruction: 'Atomic initial replay checkpoint and stale stream cleanup'
    })

    // Seed durable checkpoint cursor='1' while paused.
    expect(h.service.pauseSubscription(sub.id)).toBe(true)
    const seededRow = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    dbh.db
      .update(jobScheduleTable)
      .set({ metadata: { ...seededRow.metadata, cursor: '1', recentEventIds: [], pendingBatch: null } })
      .where(eq(jobScheduleTable.id, sub.id))
      .run()

    onTestFinished(() => {
      try {
        dbh.sqlite.exec('DROP TRIGGER IF EXISTS fail_initial_replay_commit;')
      } catch {
        // Ignore cleanup errors if DB is already closed.
      }
    })

    h.openEventStreamSpy.mockReset()
    h.openEventStreamSpy
      .mockImplementationOnce(async (_serverId, params) => {
        observedCursors.push(params.cursor)
        dbh.sqlite.exec(`
          CREATE TRIGGER fail_initial_replay_commit
          BEFORE UPDATE ON job_schedule
          WHEN NEW.id = '${sub.id}'
          BEGIN
            SELECT RAISE(ABORT, 'simulated-initial-replay-failure');
          END;
        `)
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'active',
            streamId: 'stale-stream-1',
            cursor: '3',
            truncated: false,
            heartbeatMs: 30_000
          }
        })
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'event',
            streamId: 'stale-stream-1',
            cursor: '2',
            event: {
              eventId: 'atom-ev-2',
              name: 'push.item',
              timestamp: new Date().toISOString(),
              data: { seq: 2 }
            }
          }
        })
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'event',
            streamId: 'stale-stream-1',
            cursor: '3',
            event: {
              eventId: 'atom-ev-3',
              name: 'push.item',
              timestamp: new Date().toISOString(),
              data: { seq: 3 }
            }
          }
        })
        failAttemptDone = true
        return {
          streamId: 'stale-stream-1',
          cursor: '3',
          truncated: false,
          heartbeatMs: 30_000,
          close: staleCloseSpy,
          done: new Promise<void>(() => {})
        }
      })
      .mockImplementationOnce(async (_serverId, params) => {
        observedCursors.push(params.cursor)
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'active',
            streamId: 'fresh-stream-2',
            cursor: '3',
            truncated: false,
            heartbeatMs: 30_000
          }
        })
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'event',
            streamId: 'fresh-stream-2',
            cursor: '2',
            event: {
              eventId: 'atom-ev-2',
              name: 'push.item',
              timestamp: new Date().toISOString(),
              data: { seq: 2 }
            }
          }
        })
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'event',
            streamId: 'fresh-stream-2',
            cursor: '3',
            event: {
              eventId: 'atom-ev-3',
              name: 'push.item',
              timestamp: new Date().toISOString(),
              data: { seq: 3 }
            }
          }
        })
        return {
          streamId: 'fresh-stream-2',
          cursor: '3',
          truncated: false,
          heartbeatMs: 30_000,
          close: freshCloseSpy,
          done: new Promise<void>(() => {})
        }
      })

    expect(h.service.resumeSubscription(sub.id)).toBe(true)

    await vi.waitFor(() => expect(failAttemptDone && staleCloseSpy.mock.calls.length > 0).toBe(true), {
      timeout: 3_000
    })

    // Rollback must preserve original cursor='1' and empty pendingBatch so neither event is skipped.
    const afterRollback = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    const rollbackMeta = afterRollback.metadata as {
      cursor?: string | null
      recentEventIds?: string[]
      pendingBatch?: unknown
    }
    expect(rollbackMeta.cursor).toBe('1')
    expect(rollbackMeta.recentEventIds).toEqual([])
    expect(rollbackMeta.pendingBatch).toBeNull()
    expect(h.deliveries).toHaveLength(0)

    // Allow recovery on the next open attempt.
    dbh.sqlite.exec('DROP TRIGGER fail_initial_replay_commit;')

    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1), { timeout: 5_000 })
    expect(observedCursors).toEqual(['1', '1'])
    expect(h.deliveries[0].content).toContain('atom-ev-2')
    expect(h.deliveries[0].content).toContain('atom-ev-3')

    // Stale frames from the failed first stream must not affect or terminate the replacement stream.
    h.notifEmitter.fire({
      serverId: 'srv-ext',
      notification: {
        kind: 'event',
        streamId: 'stale-stream-1',
        cursor: '99',
        event: {
          eventId: 'stale-zombie-ev',
          name: 'push.item',
          timestamp: new Date().toISOString(),
          data: { seq: 99 }
        }
      }
    })
    h.notifEmitter.fire({
      serverId: 'srv-ext',
      notification: {
        kind: 'terminated',
        streamId: 'stale-stream-1',
        code: -32023,
        message: 'stale ended'
      }
    })
    h.notifEmitter.fire({
      serverId: 'srv-ext',
      notification: {
        kind: 'event',
        streamId: 'fresh-stream-2',
        cursor: '4',
        event: {
          eventId: 'fresh-ev-4',
          name: 'push.item',
          timestamp: new Date().toISOString(),
          data: { seq: 4 }
        }
      }
    })

    await vi.waitFor(() => expect(h.deliveries).toHaveLength(2), { timeout: 3_000 })
    expect(freshCloseSpy).not.toHaveBeenCalled()
    expect(h.deliveries[1].content).toContain('fresh-ev-4')
    expect(h.deliveries[1].content).not.toContain('stale-zombie-ev')
  })

  it('bounds early-notification retention across streams, keeps at most one terminal frame, and surfaces overflow', async () => {
    const h = setupHarness()
    await h.start()

    const closeSpy = vi.fn()
    h.openEventStreamSpy.mockReset()
    h.openEventStreamSpy.mockImplementationOnce(async () => {
      // Unactivated unknown stream IDs must be ignored completely.
      h.notifEmitter.fire({
        serverId: 'srv-ext',
        notification: {
          kind: 'event',
          streamId: 'unactivated-bogus',
          cursor: '0',
          event: {
            eventId: 'unactivated-ev',
            name: 'push.item',
            timestamp: new Date().toISOString(),
            data: { seq: 0 }
          }
        }
      })

      // Fill global retention across multiple bogus activated streams (each < 1,000 per-stream limit).
      for (const bogusId of ['bogus-a', 'bogus-b', 'bogus-c']) {
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'active',
            streamId: bogusId,
            cursor: '0',
            truncated: false,
            heartbeatMs: 30_000
          }
        })
        for (let i = 0; i < 650; i++) {
          h.notifEmitter.fire({
            serverId: 'srv-ext',
            notification: {
              kind: 'event',
              streamId: bogusId,
              cursor: String(i),
              event: {
                eventId: `${bogusId}-ev-${i}`,
                name: 'push.item',
                timestamp: new Date().toISOString(),
                data: { i }
              }
            }
          })
        }
      }

      // Now activate the real stream with < 1,000 events so it hits the global cap (2,000) and overflows.
      h.notifEmitter.fire({
        serverId: 'srv-ext',
        notification: {
          kind: 'active',
          streamId: 'bounded-stream-1',
          cursor: '1',
          truncated: false,
          heartbeatMs: 30_000
        }
      })
      for (let i = 1; i <= 120; i++) {
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'event',
            streamId: 'bounded-stream-1',
            cursor: String(i),
            event: {
              eventId: `bounded-ev-${i}`,
              name: 'push.item',
              timestamp: new Date().toISOString(),
              data: { i }
            }
          }
        })
      }
      // Repeated terminated frames on one stream must retain at most one terminal notification.
      for (let i = 0; i < 20; i++) {
        h.notifEmitter.fire({
          serverId: 'srv-ext',
          notification: {
            kind: 'terminated',
            streamId: 'bounded-stream-1',
            code: -32023,
            message: `ended-${i}`
          }
        })
      }

      return {
        streamId: 'bounded-stream-1',
        cursor: '1',
        truncated: false,
        heartbeatMs: 30_000,
        close: closeSpy,
        done: new Promise<void>(() => {})
      }
    })

    // Second open returns normally with no extra events.
    h.openEventStreamSpy.mockImplementationOnce(async () => ({
      streamId: 'bounded-stream-2',
      cursor: '50',
      truncated: false,
      heartbeatMs: 30_000,
      close: vi.fn(),
      done: new Promise<void>(() => {})
    }))

    await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 100,
      instruction: 'Observe global early buffer overflow'
    })

    await vi.waitFor(
      () => {
        expect(closeSpy).toHaveBeenCalled()
        expect(h.deliveries).toHaveLength(1)
      },
      { timeout: 5_000 }
    )
    expect(h.deliveries[0].content).toContain('WARNING: truncated=true')
    expect(h.deliveries[0].content).not.toContain('unactivated-ev')
    expect(h.deliveries[0].content).toContain('bounded-ev-1')
  })

  it('applies abortable reconnect backoff and poll fallback on repeated immediate stream terminations', async () => {
    const h = setupHarness()
    await h.start()

    const attemptTimes: number[] = []
    h.openEventStreamSpy.mockReset()
    h.openEventStreamSpy.mockImplementation(async () => {
      attemptTimes.push(Date.now())
      const streamId = `imm-term-${attemptTimes.length}`
      h.notifEmitter.fire({
        serverId: 'srv-ext',
        notification: {
          kind: 'active',
          streamId,
          cursor: '1',
          truncated: false,
          heartbeatMs: 30_000
        }
      })
      h.notifEmitter.fire({
        serverId: 'srv-ext',
        notification: {
          kind: 'terminated',
          streamId,
          code: -32023,
          message: 'immediate end'
        }
      })
      return {
        streamId,
        cursor: '1',
        truncated: false,
        heartbeatMs: 30_000,
        close: vi.fn(),
        done: new Promise<void>(() => {})
      }
    })

    const sub = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 100,
      instruction: 'Backoff and fallback on repeated immediate terminations'
    })

    await vi.waitFor(
      () => {
        const updated = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()
        const trigger = updated?.trigger as { config?: { deliveryMode?: string } } | undefined
        expect(trigger?.config?.deliveryMode).toBe('poll')
      },
      { timeout: 4_000 }
    )
    expect(attemptTimes).toHaveLength(2)
    expect(attemptTimes[1] - attemptTimes[0]).toBeGreaterThanOrEqual(800)

    expect(h.service.pauseSubscription(sub.id)).toBe(true)
    await expect(h.service.drainInFlight({ timeoutMs: 500 })).resolves.toEqual({ settled: true })

    // Also verify prompt teardown when stopped while sleeping in immediate-termination backoff.
    h.openEventStreamSpy.mockClear()
    attemptTimes.length = 0
    const sub2 = await h.service.createSubscription({
      scope: 'session',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      serverId: 'srv-ext',
      eventName: 'push.item',
      lifecycle: 'persistent',
      debounceMs: 100,
      instruction: 'Abortable immediate-termination backoff'
    })
    await vi.waitFor(() => expect(attemptTimes).toHaveLength(1), { timeout: 2_000 })
    const stopStart = Date.now()
    expect(h.service.pauseSubscription(sub2.id)).toBe(true)
    const drained = await h.service.drainInFlight({ timeoutMs: 500 })
    expect(drained.settled).toBe(true)
    expect(Date.now() - stopStart).toBeLessThan(500)
    expect(attemptTimes).toHaveLength(1)
  })
})
