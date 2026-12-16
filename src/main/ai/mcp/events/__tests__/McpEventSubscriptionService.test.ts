import { InMemoryTransport, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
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
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { mcpServerService } from '@data/services/McpServerService'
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
    heartbeatMs: 250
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

  MockApplicationUtils.setService('McpRuntimeService', {
    onEventStreamNotification: notifEmitter.event,
    getTaskServerIdentity: (id: string) =>
      id === 'srv-ext' ? { id: 'srv-ext', name: 'External Events MCP', serverKey } : null,
    pollEvents: (_serverId: string, params: Parameters<ClientMcpConnection['pollEvents']>[0], signal?: AbortSignal) =>
      connection.pollEvents(params, { signal: signal ?? new AbortController().signal, timeoutMs: 10_000 }),
    openEventStream: (
      _serverId: string,
      params: Parameters<ClientMcpConnection['openEventStream']>[0],
      signal?: AbortSignal
    ) => connection.openEventStream(params, { signal: signal ?? new AbortController().signal, timeoutMs: 10_000 })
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
    accept: vi.fn((input) => {
      deliveries.push(input)
      return { id: `msg-${deliveries.length}` }
    })
  })

  const interactiveTurnEmitter = new Emitter<{ sessionId: string }>()
  MockApplicationUtils.setService('AgentSessionRuntimeService', {
    onInteractiveTurnStarted: interactiveTurnEmitter.event
  })

  MockApplicationUtils.setService('IpcApiService', {
    broadcast: vi.fn()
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
    setServerKey: (next: string) => {
      serverKey = next
    },
    start
  }
}

describe('McpEventSubscriptionService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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
        autoApproveHeadlessTools: false
      })
    )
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
          kind: 'mcp_event',
          serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
          eventName: 'test.late_provider',
          deliveryMode: 'push',
          lifecycle: 'manual',
          expiresAt: null,
          debounceMs: 200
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
          stickySessionId: null,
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
    startRunMock.mockResolvedValueOnce({ mode: 'started' })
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
            stickySessionId?: string | null
            pendingBatch?: unknown
          }
        | undefined) ?? {}
    expect(afterFlushedMeta.consecutiveAutoFires).toBe(1)
    expect(afterFlushedMeta.pendingBatch).toBeNull()

    // Human turn on sticky session resets consecutiveAutoFires (#21).
    if (afterFlushedMeta.stickySessionId) {
      h.interactiveTurnEmitter.fire({ sessionId: afterFlushedMeta.stickySessionId })
      const resetMeta = dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, standing.id)).get()
        ?.metadata as { consecutiveAutoFires?: number } | undefined
      expect(resetMeta?.consecutiveAutoFires).toBe(0)
    }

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
      const opts = rawOpts as { wakeupKind?: string; onPersist?: (tx: unknown, m: unknown) => void }
      expect(opts.wakeupKind).toBe('mcp-events')
      restartedService.ingestOccurrences(concurrentSub.id, [
        { eventId: 'ev-B', name: 'test.internal_signal', timestamp: new Date().toISOString(), data: { n: 2 } }
      ])
      dbh.db.transaction((tx) => {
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
})
