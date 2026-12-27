import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import type { UIMessageChunk } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { remoteLimits } from '@cherrystudio/remote-protocol'
import {
  type AgentCheckpointPage,
  type AgentEventBatch,
  type AgentProjection,
  applyAgentEvents,
  installAgentCheckpoint
} from '@cherrystudio/remote-protocol/agent'
import type { SecureChannel } from '@cherrystudio/remote-transport'
import { agentTable } from '@data/db/schemas/agent'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import type { StreamListener } from '@main/ai/streamManager'
import { BaseService } from '@main/core/lifecycle'
import type { AiToolApprovalRespondResponse } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { withCherryMeta } from '@shared/data/types/uiParts'

import { COALESCE_WINDOW_MS, type RemoteAgentHub } from '../agentJournal'
import { INLINE_TEXT_LIMIT, PERSISTED_INLINE_TEXT_LIMIT, sha256 } from '../agentQueries'
import { guardDomainResponseDuringGrace, RemoteAccessService } from '../RemoteAccessService'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'

const fake = vi.hoisted(() => {
  const streams = new Map<string, StreamListener[]>()
  const unsettledTopics = new Set<string>()
  const managedPaths = new Map<string, string>()
  return {
    streams,
    unsettledTopics,
    managedPaths,
    manager: {
      withDispatchLock: vi.fn(async (_topic: string, run: () => Promise<unknown>) => run()),
      whenTerminalDispatchSettled: async () => {},
      isWriteQuiesced: false,
      send: vi.fn(),
      hasLiveStream: (topicId: string) => streams.has(topicId),
      hasUnsettledTopicWork: (topicId: string) => streams.has(topicId) || unsettledTopics.has(topicId),
      addListener: (topicId: string, listener: StreamListener) => {
        const listeners = streams.get(topicId)
        if (!listeners) return false
        listeners.push(listener)
        return true
      },
      abortAndDrain: vi.fn(async (_topicId: string, _reason: string, beforeAbort?: () => void) => {
        beforeAbort?.()
      })
    },
    files: {
      publishIntake: vi.fn(),
      getById: vi.fn(),
      createInternalEntry: vi.fn(),
      getUrl: vi.fn(),
      getPhysicalPath: vi.fn((id: string) => {
        const resolved = managedPaths.get(id)
        if (!resolved) throw new Error(`Missing file entry ${id}`)
        return resolved
      })
    },
    runtime: {
      assertSessionWritable() {},
      async prepareBranch() {},
      isSlashCommandPending: () => false,
      getSessionBusyState: () => ({ busy: false }),
      isSessionBusy: () => false,
      isSessionBusyForArchive: () => false,
      respondToolApproval: vi.fn<
        (
          approvalId: string,
          decision: { approved: boolean },
          anchorId?: string,
          topicId?: string
        ) => AiToolApprovalRespondResponse
      >(() => ({ ok: true })),
      cancelSessionForks: async () => {},
      closeSession: async () => {},
      recoverSessionForks: async () => {}
    },
    delivery: { drainSessionQueues: async () => {}, kick() {} }
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    CherryCloudService: {
      getAccountReceipt: () => ({ models: { freshness: 'unknown', error: null } }),
      syncEntitledModelsIfStale: vi.fn(async () => undefined)
    },
    FileManager: fake.files,
    AiStreamManager: fake.manager,
    AgentSessionRuntimeService: fake.runtime,
    AgentSessionDeliveryService: fake.delivery
  } as never)
})

vi.mock('@main/ai/streamManager', () => ({
  startAgentSessionRun: vi.fn(
    async (input: {
      sessionId: string
      userParts: CherryMessagePart[]
      listeners: StreamListener[]
      beforePersist?: () => void
      onPersist?: (tx: DbOrTx, messages: { assistantMessageId: string; userMessageId: string }) => void
    }) => {
      const topicId = `agent-session:${input.sessionId}`
      if (fake.streams.has(topicId)) return { mode: 'not-started', reason: 'busy' }
      const { application: app } = await import('@application')
      app.get('DbService').withWriteTx((tx) => {
        input.beforePersist?.()
        const userMessageId = randomUUID()
        agentSessionMessageService.saveMessagesTx(tx, {
          sessionId: input.sessionId,
          messages: [{ id: userMessageId, role: 'user', data: { parts: input.userParts } }]
        })
        input.onPersist?.(tx, { assistantMessageId: randomUUID(), userMessageId })
      })
      fake.streams.set(topicId, [...input.listeners])
      return { mode: 'started' }
    }
  )
}))

const integrity = { sha256 }
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 3))
const settleDeltas = async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, COALESCE_WINDOW_MS))
  for (let i = 0; i < 5; i++) await tick()
}

function makeChannel(
  remoteIdentity: string,
  notifications: unknown[],
  onWrite?: (value: unknown) => Promise<void> | void
): SecureChannel {
  return {
    remoteIdentity,
    protocolVersion: 1,
    offeredVersions: [1],
    async read() {
      throw new Error('Unused')
    },
    async write(value) {
      if (onWrite) await onWrite(value)
      notifications.push(value)
    },
    async close() {},
    abort() {}
  }
}

describe('remote agent reliability regressions', () => {
  setupTestDatabase()
  let service: RemoteAccessService
  let hub: RemoteAgentHub
  let connection: RemoteConnection
  let sessionId: string
  let deviceId: string
  const notifications: unknown[] = []
  let writeHook: ((value: unknown) => Promise<void> | void) | undefined

  const call = async (method: string, params: unknown): Promise<any> => {
    const response = (await connection.rpc.receive(
      { jsonrpc: '2.0', id: randomUUID(), method, params },
      undefined
    )) as { result?: unknown; error?: unknown }
    if (response.error)
      throw Object.assign(new Error(), response.error, { message: `${method}: ${JSON.stringify(response.error)}` })
    return response.result
  }

  const installCheckpoint = async (
    subscriptionId: string,
    descriptor: { checkpointId: string; pageCount: number },
    content: Record<string, Uint8Array> = {}
  ) => {
    const pages: AgentCheckpointPage[] = []
    for (let cursor: string | undefined; pages.length < descriptor.pageCount;) {
      const page: AgentCheckpointPage = await call('agent.checkpoints.read', {
        subscriptionId,
        checkpointId: descriptor.checkpointId,
        ...(cursor ? { pageCursor: cursor } : {})
      })
      pages.push(page)
      cursor = page.nextCursor ?? undefined
    }
    const installed = installAgentCheckpoint(descriptor as never, pages, content, integrity)
    if (!installed.ok) throw new Error(`Checkpoint rejected: ${installed.reason}`)
    return installed
  }

  const subscribeActive = async (): Promise<{ subscriptionId: string; projection: AgentProjection }> => {
    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    const projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: projection.cursor
    })
    return { subscriptionId: subscribed.subscriptionId, projection }
  }

  const drain = async (projection: AgentProjection): Promise<AgentProjection> => {
    await settleDeltas()
    for (const notification of notifications.splice(0) as Array<{ method: string; params: AgentEventBatch }>) {
      expect(notification.method).toBe('agent.events')
      const applied = applyAgentEvents(projection, notification.params, {}, integrity)
      if (!applied.ok) throw new Error(`Reducer rejected batch: ${applied.reason}`)
      projection = applied.projection
      await call('agent.subscriptions.ack', {
        subscriptionId: notification.params.subscriptionId,
        cursor: applied.cursor
      })
    }
    return projection
  }

  const emit = (chunk: UIMessageChunk, anchorMessageId: string) => {
    for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? [])
      listener.onChunk(chunk, undefined, anchorMessageId)
  }

  beforeEach(async () => {
    fake.streams.clear()
    fake.unsettledTopics.clear()
    fake.managedPaths.clear()
    fake.runtime.respondToolApproval.mockReset().mockReturnValue({ ok: true })
    notifications.length = 0
    writeHook = undefined
    service = new RemoteAccessService()
    hub = service['hub']
    await service._doInit()
    await application.get('DbService').getDb().insert(agentTable).values({
      id: 'agent-1',
      type: 'claude-code',
      name: 'Agent',
      instructions: '',
      model: null,
      orderKey: 'a0'
    })
    const workspace = application
      .get('DbService')
      .getDb()
      .transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, path.join('/tmp', 'remote-reliability-test')))
    sessionId = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Reliability Chat',
      workspace: { type: 'user', workspaceId: workspace.id }
    }).id
    const { device } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Phone',
      platform: 'ios',
      peerIdentity: 'phone',
      capabilities: ['agent']
    })
    deviceId = device.id
    connection = new RemoteConnection(
      makeChannel('phone', notifications, (value) => writeHook?.(value)),
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop', endpoints: [] })
    )
    await call('connection.hello', { protocolVersions: [1] })
    await call('connection.authenticate', { deviceId })
  })

  afterEach(async () => {
    connection.dispose()
    await service._doStop()
    BaseService.resetInstances()
    vi.useRealTimers()
  })

  it('gates all agent notifications at write time during refreshGraceMs, replays buffered events and resetRequired on refresh, and enforces revocation/expiry', async () => {
    const { subscriptionId, projection: initialProjection } = await subscribeActive()
    let projection = initialProjection
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'stream across refresh boundary',
      expectedIdleRevision: session.idleRevision
    })
    const anchor = randomUUID()
    emit({ type: 'text-start', id: 't1' }, anchor)
    projection = await drain(projection)

    // Token expires while a prior write is queued: agent.events already queued must NOT leak at write time.
    const baseNow = Date.now()
    const nearExpiry = baseNow + remoteLimits.tokenMs - 1_000
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(nearExpiry)
    let releaseBlocker: (() => void) | undefined
    writeHook = () =>
      new Promise<void>((resolve) => {
        releaseBlocker = resolve
        writeHook = undefined
      })
    try {
      const blocker = connection.send({ jsonrpc: '2.0', id: 'inflight', result: { ok: true } })
      emit({ type: 'text-delta', id: 't1', delta: 'queued-before-expiry ' }, anchor)
      await settleDeltas()
      // Move clock into the 30s refreshGraceMs window BEFORE releasing the blocked write chain.
      nowSpy.mockReturnValue(baseNow + remoteLimits.tokenMs + 5_000)
      releaseBlocker?.()
      await blocker
      await tick()
      expect(notifications).toEqual([{ jsonrpc: '2.0', id: 'inflight', result: { ok: true } }])
      notifications.length = 0

      // New agent RPC rejects with TOKEN_EXPIRED, and connection.send() delivers that error reply during grace.
      const errorResponse = await connection.rpc.receive(
        { jsonrpc: '2.0', id: 'req-1', method: 'agent.sessions.get', params: { sessionId } },
        undefined
      )
      expect(errorResponse).toMatchObject({ error: { data: { reason: 'TOKEN_EXPIRED' } } })
      await expect(connection.send(errorResponse)).resolves.toBeUndefined()
      expect(notifications.pop()).toEqual(errorResponse)

      // Additional domain events during grace stay paused without advancing lastSent.
      emit({ type: 'text-delta', id: 't1', delta: 'grace-window text' }, anchor)
      await settleDeltas()
      expect(notifications).toHaveLength(0)

      // Refresh extends authorization and delivers ALL unsent events cleanly.
      const refreshed = await call('connection.refresh', {})
      expect(refreshed.accessToken).toEqual(expect.any(String))
      projection = await drain(projection)
      expect(projection.parts[`${anchor}:text:t1`]).toMatchObject({
        content: { text: 'queued-before-expiry grace-window text' }
      })

      // Now expire token again and evict replay window so sweep() triggers resetRequired during grace.
      nowSpy.mockReturnValue(Date.parse(refreshed.expiresAt) + 5_000)
      emit({ type: 'text-delta', id: 't1', delta: 'evicted-while-paused' }, anchor)
      await settleDeltas()
      hub.journal(sessionId).trimReplay(0)
      connection.sweep()
      await tick()
      // resetRequired MUST NOT leak onto the wire during the grace window.
      expect(notifications).toHaveLength(0)

      // Once connection.refresh succeeds, the held resetRequired notification is delivered immediately.
      const refreshedAgain = await call('connection.refresh', {})
      await tick()
      expect(notifications).toEqual([
        {
          jsonrpc: '2.0',
          method: 'agent.subscriptions.resetRequired',
          params: { subscriptionId, reason: 'RESET_REQUIRED' }
        }
      ])
      notifications.length = 0

      // Past expiresAt + refreshGraceMs, connection.send() rejects with TOKEN_EXPIRED.
      nowSpy.mockReturnValue(Date.parse(refreshedAgain.expiresAt) + remoteLimits.refreshGraceMs + 1)
      await expect(connection.send({ jsonrpc: '2.0', method: 'connection.ping', params: {} })).rejects.toMatchObject({
        data: { reason: 'TOKEN_EXPIRED' }
      })

      // Revocation inside the grace window still blocks send() immediately.
      nowSpy.mockReturnValue(Date.parse(refreshedAgain.expiresAt) + 1_000)
      apiGatewayPairedDeviceService.revokeRemoteCapability(deviceId, 'agent')
      await expect(connection.send({ jsonrpc: '2.0', method: 'connection.ping', params: {} })).rejects.toMatchObject({
        data: { reason: 'GRANT_REVOKED' }
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('does not advance lastSent or skip sequence numbers when a live event send fails transiently', async () => {
    let { projection } = await subscribeActive()
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'weak network',
      expectedIdleRevision: session.idleRevision
    })
    const anchor = randomUUID()
    emit({ type: 'text-start', id: 't1' }, anchor)
    projection = await drain(projection)
    const seqBeforeDrop = Number(projection.cursor.seq)

    let failCount = 1
    writeHook = () => {
      if (failCount > 0) {
        failCount -= 1
        throw new Error('transient write failure')
      }
    }

    emit({ type: 'text-delta', id: 't1', delta: 'first-batch ' }, anchor)
    await settleDeltas()
    expect(notifications).toHaveLength(0)

    await call('connection.refresh', {})
    projection = await drain(projection)
    expect(Number(projection.cursor.seq)).toBeGreaterThan(seqBeforeDrop)
    expect(projection.parts[`${anchor}:text:t1`]).toMatchObject({ content: { text: 'first-batch ' } })

    emit({ type: 'text-delta', id: 't1', delta: 'second-batch' }, anchor)
    projection = await drain(projection)
    expect(projection.parts[`${anchor}:text:t1`]).toMatchObject({ content: { text: 'first-batch second-batch' } })
  })

  it('waits for unsettled terminal work before abandoning on poll(), and recovers cleanly from listener throws or vanished streams', async () => {
    const topicId = `agent-session:${sessionId}`
    let { projection } = await subscribeActive()
    const { session } = await call('agent.sessions.get', { sessionId })
    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'async trace flush window',
      expectedIdleRevision: session.idleRevision
    })
    const anchor = randomUUID()
    emit({ type: 'text-start', id: 't1' }, anchor)
    emit({ type: 'text-delta', id: 't1', delta: 'done answer' }, anchor)

    // Simulate stream status turning terminal (hasLiveStream=false) while async terminal dispatch is still unsettled.
    const listeners = fake.streams.get(topicId) ?? []
    fake.streams.delete(topicId)
    fake.unsettledTopics.add(topicId)
    hub.journal(sessionId).poll()
    expect(hub.journal(sessionId).activeExecutionId).toBe(receipt.executionId)

    // Real terminal callback arrives before unsettled work finishes -> must settle as completed, NOT interrupted.
    await tick()
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: anchor,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'done answer' }] }
      }
    })
    for (const listener of listeners) {
      await listener.onDone({
        status: 'success',
        isTopicDone: true,
        persistence: {
          status: 'saved',
          message: {
            messageId: saved.id,
            messageRevision: String(Date.parse(saved.updatedAt)),
            historyRevision: String(Date.parse(agentSessionService.getConversationById(sessionId).updatedAt))
          }
        }
      })
    }
    fake.unsettledTopics.delete(topicId)
    projection = await drain(projection)
    expect(projection.executions[receipt.executionId]).toMatchObject({ status: 'completed', durable: true })

    // If onTerminal throws (missing message identity), execution abandons cleanly so follow-up sends never wedge.
    const failingSend = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'early failure',
      expectedIdleRevision: projection.session.idleRevision
    })
    const failListeners = fake.streams.get(topicId) ?? []
    fake.streams.delete(topicId)
    for (const listener of failListeners) {
      await listener.onError({
        status: 'error',
        isTopicDone: true,
        error: { name: 'Error', message: 'Upstream crashed before message creation', stack: null }
      })
    }
    expect(hub.journal(sessionId).activeExecutionId).toBeUndefined()
    projection = await drain(projection)
    expect(projection.executions[failingSend.executionId!]).toMatchObject({ status: 'interrupted', durable: false })

    // If a live stream vanishes with no unsettled work and no terminal callback, poll() abandons it cleanly.
    const orphanSend = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'orphan stream',
      expectedIdleRevision: projection.session.idleRevision
    })
    fake.streams.delete(topicId)
    hub.journal(sessionId).poll()
    expect(hub.journal(sessionId).activeExecutionId).toBeUndefined()
    projection = await drain(projection)
    expect(projection.executions[orphanSend.executionId!]).toMatchObject({ status: 'interrupted', durable: false })
  })

  it('coalesces rapid Local Agent part-append deltas and flushes cleanly before part-finish', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('rapid deltas', 'agent-1', () => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const sink = fake.streams.get(`agent-session:${sessionId}`)?.[0]?.content
    if (!sink) throw new Error('Missing content sink')

    const answerId = randomUUID()
    sink.snapshot({ id: answerId, role: 'assistant', parts: [] }, 'messages')
    sink.part({ type: 'part-open', messageId: answerId, partId: 'p1', pos: 0, kind: 'text' })

    const seqBefore = Number(journal.cursor.seq)
    for (let i = 0; i < 100; i++) sink.part({ type: 'part-append', partId: 'p1', text: 'tok ' })
    expect(Number(journal.cursor.seq)).toBe(seqBefore)

    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS)
    const afterTimer = journal.eventsAfter(seqBefore, Infinity)
    expect(afterTimer.filter((event) => event.kind === 'part.append')).toHaveLength(1)
    expect(afterTimer[0]).toMatchObject({ kind: 'part.append', payload: { text: 'tok '.repeat(100) } })

    sink.part({ type: 'part-append', partId: 'p1', text: 'tail 🌍' })
    sink.part({ type: 'part-finish', partId: 'p1' })
    const partId = journal.projection.messages[answerId].partIds[0]
    expect(journal.projection.parts[partId]).toMatchObject({
      state: 'completed',
      content: { text: `${'tok '.repeat(100)}tail 🌍` }
    })
  })

  it('serves live >INLINE_TEXT_LIMIT parts via agent.content.read even after activate() and replay eviction', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('long turn', 'agent-1', () => {})
    const anchor = randomUUID()
    const longText = 'A'.repeat(INLINE_TEXT_LIMIT + 1024)
    const longToolOut = 'B'.repeat(INLINE_TEXT_LIMIT + 1500)

    emit({ type: 'text-start', id: 't1' }, anchor)
    emit({ type: 'text-delta', id: 't1', delta: longText }, anchor)
    emit({ type: 'text-end', id: 't1' }, anchor)
    emit({ type: 'tool-input-available', toolCallId: 'c1', toolName: 'read', input: { file: 'big.ts' } }, anchor)
    emit({ type: 'tool-output-available', toolCallId: 'c1', output: longToolOut }, anchor)

    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    expect(subscribed.mode).toBe('checkpoint')
    const installed = await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: installed.cursor
    })
    await new Promise((resolve) => setImmediate(resolve))
    journal.trimReplay(0)

    for (const [part, expected] of [
      [installed.projection.parts[`${anchor}:text:t1`], longText],
      [installed.projection.parts[`${anchor}:tool:c1:out`], JSON.stringify(longToolOut)]
    ] as const) {
      const ref = (part as { content: { ref: { contentId: string; revision: string; sha256: string } } }).content.ref
      const read = await call('agent.content.read', {
        sessionId,
        contentId: ref.contentId,
        revision: ref.revision,
        offset: '0',
        maxBytes: 24_576
      })
      expect(Buffer.from(read.dataBase64, 'base64').toString('utf8')).toBe(expected)
      expect(read.sha256).toBe(ref.sha256)
    }
  })

  it('keeps historyRevision and idleRevision aligned across fast local turns, >50-deep message mutations, post-pause persists, and delivery mutations', async () => {
    // Seed 55 historical messages so the earliest message sits outside the newest-50 window.
    const oldestId = randomUUID()
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: oldestId,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolCallId: 'call-deep',
              toolName: 'Bash',
              input: { command: 'ls' },
              state: 'approval-requested',
              approval: { id: 'deep-approval' }
            }
          ]
        }
      }
    })
    for (let i = 0; i < 54; i++) {
      agentSessionMessageService.saveMessage({
        sessionId,
        message: {
          id: randomUUID(),
          role: i % 2 === 0 ? 'user' : 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: `msg-${i}` }] }
        }
      })
    }

    let { projection } = await subscribeActive()
    const beforeDeep = projection.session.historyRevision

    // 1. Mutate message #1 (>50 messages deep) — must emit history.committed and keep idleRevision === historyRevision.
    await tick()
    expect(
      agentSessionMessageService.applyToolApprovalDecision(
        sessionId,
        oldestId,
        { approvalId: 'deep-approval', approved: true },
        'undelivered'
      )
    ).toBe(true)
    projection = await drain(projection)
    expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(beforeDeep))
    expect(projection.session.idleRevision).toBe(projection.session.historyRevision)
    await expect(
      call('agent.messages.list', { sessionId, historyRevision: projection.session.historyRevision })
    ).resolves.toMatchObject({ items: expect.any(Array) })

    // 2. Fast out-of-band saveMessage + post-pause replaceMessageParts + publishDeliveryChanges all notify automatically.
    const pausedId = randomUUID()
    await tick()
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: pausedId,
        role: 'assistant',
        status: 'paused',
        data: { parts: [{ type: 'text', text: 'First paused persist' }] }
      }
    })
    projection = await drain(projection)
    const afterSave = projection.session.historyRevision
    expect(projection.session.idleRevision).toBe(afterSave)

    await tick()
    agentSessionMessageService.replaceMessageParts(sessionId, pausedId, [
      { type: 'text', text: 'After deny reconciliation' }
    ])
    projection = await drain(projection)
    expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(afterSave))
    expect(projection.session.idleRevision).toBe(projection.session.historyRevision)

    await tick()
    const beforeDelivery = projection.session.historyRevision
    application.get('DbService').withWriteTx((tx) => {
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId,
        messages: [
          { id: randomUUID(), role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'delivery' }] } }
        ]
      })
    })
    agentSessionMessageService.publishDeliveryChanges([saved])
    projection = await drain(projection)
    expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(beforeDelivery))
    expect(projection.session.idleRevision).toBe(projection.session.historyRevision)

    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'Immediate follow-up',
      expectedIdleRevision: projection.session.idleRevision
    })
    expect(receipt).toMatchObject({ status: 'applied' })
  })

  it('settles live approvals, projects output-denied, and marks unanswered cancelled approvals expired instead of approved', async () => {
    let { projection } = await subscribeActive()
    const { session } = await call('agent.sessions.get', { sessionId })
    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'run tools',
      expectedIdleRevision: session.idleRevision
    })
    const listener = fake.streams.get(`agent-session:${sessionId}`)?.[0]
    if (!listener?.content) throw new Error('Missing listener')
    const anchor = randomUUID()

    listener.content.snapshot(
      {
        id: anchor,
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'call-1',
            toolName: 'Bash',
            input: { command: 'pnpm test' },
            state: 'approval-requested',
            approval: { id: 'approval-desktop' }
          }
        ]
      },
      'messages'
    )
    listener.onChunk(
      { type: 'tool-approval-request', toolCallId: 'call-1', approvalId: 'approval-desktop' },
      undefined,
      anchor
    )
    projection = await drain(projection)
    expect(projection.interactions['approval-desktop']).toMatchObject({ status: 'pending' })
    expect(projection.executions[receipt.executionId]).toMatchObject({ status: 'awaiting-approval' })

    // Desktop resolves approval -> interaction becomes approved and execution resumes running immediately.
    listener.onApprovalResolved?.('approval-desktop', 'call-1', true)
    projection = await drain(projection)
    expect(projection.interactions['approval-desktop']).toMatchObject({ status: 'approved' })
    expect(projection.executions[receipt.executionId]).toMatchObject({ status: 'running' })

    // Second approval is pending when the turn is cancelled and PersistenceBackend turns it into output-error without approved: true.
    listener.onChunk(
      { type: 'tool-approval-request', toolCallId: 'call-cancelled', approvalId: 'approval-cancelled' },
      undefined,
      anchor
    )
    projection = await drain(projection)
    expect(projection.interactions['approval-cancelled']).toMatchObject({ status: 'pending' })

    const deniedPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'call-denied',
      toolName: 'Bash',
      input: { command: 'rm -rf /tmp/foo' },
      state: 'output-denied',
      approval: { id: 'approval-deny', approved: false, reason: 'Blocked by policy' }
    }
    const cancelledPendingPart = {
      type: 'dynamic-tool',
      toolCallId: 'call-cancelled',
      toolName: 'Bash',
      input: { command: 'sleep 10' },
      state: 'output-error',
      errorText: 'Cancelled by user',
      approval: { id: 'approval-cancelled' }
    } as unknown as CherryMessagePart

    await tick()
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: anchor, role: 'assistant', status: 'paused', data: { parts: [deniedPart, cancelledPendingPart] } }
    })
    const current = agentSessionMessageService.getSessionMessage(sessionId, saved.id)
    fake.streams.delete(`agent-session:${sessionId}`)
    await listener.onPaused({
      status: 'paused',
      isTopicDone: true,
      finalMessage: { id: anchor, role: 'assistant', parts: [deniedPart, cancelledPendingPart] },
      persistence: {
        status: 'saved',
        message: {
          messageId: current.id,
          messageRevision: String(Date.parse(current.updatedAt)),
          historyRevision: String(Date.parse(agentSessionService.getConversationById(sessionId).updatedAt))
        }
      }
    })
    projection = await drain(projection)
    // Unanswered approval turned output-error on cancel MUST be expired, NOT approved.
    expect(projection.interactions['approval-cancelled']).toMatchObject({ status: 'expired' })

    const persisted = await call('agent.parts.list', {
      sessionId,
      messageId: current.id,
      messageRevision: String(Date.parse(current.updatedAt))
    })
    expect(persisted.items).toMatchObject([
      { kind: 'tool-input', toolCallId: 'call-denied', state: 'completed' },
      { kind: 'tool-output', toolCallId: 'call-denied', state: 'failed', content: { text: '"Blocked by policy"' } },
      { kind: 'tool-input', toolCallId: 'call-cancelled', state: 'completed' },
      { kind: 'tool-output', toolCallId: 'call-cancelled', state: 'failed', content: { text: '"Cancelled by user"' } }
    ])
  })

  it('settles undelivered approval cards and retires abandoned AskUserQuestion cards as expired instead of approved', async () => {
    const approvalAnchor = randomUUID()
    const questionAnchor = randomUUID()
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: approvalAnchor,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolCallId: 'call-abandoned',
              toolName: 'Bash',
              input: { command: 'ls' },
              state: 'approval-requested',
              approval: { id: 'abandoned-card' }
            }
          ]
        }
      }
    })
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: questionAnchor,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolCallId: 'call-abandoned-question',
              toolName: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    question: 'Which environment?',
                    header: 'Env',
                    options: [{ label: 'Staging', description: 'Staging env' }],
                    multiSelect: false
                  }
                ]
              },
              state: 'approval-requested',
              approval: { id: 'abandoned-question' }
            }
          ]
        }
      }
    })

    let { projection } = await subscribeActive()
    const beforeRevision = projection.session.historyRevision

    const { interaction: approvalCard } = await call('agent.interactions.get', {
      sessionId,
      interactionId: 'abandoned-card'
    })
    await tick()
    fake.runtime.respondToolApproval.mockImplementationOnce((approvalId, decision, anchorId, topicId) => {
      expect(topicId).toBe(`agent-session:${sessionId}`)
      agentSessionMessageService.applyToolApprovalDecision(
        sessionId,
        anchorId!,
        { approvalId, approved: decision.approved },
        'undelivered'
      )
      return { ok: false, reason: 'undelivered' }
    })
    expect(
      await call('agent.interactions.respond', {
        commandId: randomUUID(),
        sessionId,
        interactionId: 'abandoned-card',
        expectedRevision: approvalCard.revision,
        expectedExecutionId: approvalCard.executionId,
        inputDigest: approvalCard.inputDigest,
        decision: 'approve'
      })
    ).toMatchObject({ status: 'applied', result: { interactionId: 'abandoned-card', decision: 'approve' } })
    projection = await drain(projection)
    expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(beforeRevision))

    // Abandoned AskUserQuestion must NOT receive topicId (no undelivered approved:true write) and must retire to expired.
    const { interaction: questionCard } = await call('agent.interactions.get', {
      sessionId,
      interactionId: 'abandoned-question'
    })
    const beforeQuestionRev = projection.session.historyRevision
    await tick()
    fake.runtime.respondToolApproval.mockImplementationOnce((_approvalId, _decision, _anchorId, topicId) => {
      expect(topicId).toBeUndefined()
      return { ok: false, reason: 'rejected' }
    })
    expect(
      await call('agent.interactions.respond', {
        commandId: randomUUID(),
        sessionId,
        interactionId: 'abandoned-question',
        expectedRevision: questionCard.revision,
        expectedExecutionId: questionCard.executionId,
        inputDigest: questionCard.inputDigest,
        response: { kind: 'answer', answers: { 'Which environment?': 'Staging' } }
      })
    ).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })

    const listed = await call('agent.interactions.list', { sessionId })
    expect(
      listed.items.find((item: { interactionId: string }) => item.interactionId === 'abandoned-question')
    ).toMatchObject({
      status: 'expired'
    })
    projection = await drain(projection)
    expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(beforeQuestionRev))
  })

  it('inlines medium persisted history parts up to PERSISTED_INLINE_TEXT_LIMIT while safely externalizing oversized or escaped payloads', async () => {
    const mediumText = 'M'.repeat(12_000)
    const hugeText = 'H'.repeat(PERSISTED_INLINE_TEXT_LIMIT + 100)
    const escapedText = '\u0000'.repeat(10_000)
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: randomUUID(),
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            { type: 'text', text: mediumText },
            { type: 'text', text: hugeText },
            { type: 'text', text: escapedText }
          ]
        }
      }
    })

    const current = agentSessionMessageService.getSessionMessage(sessionId, saved.id)
    const parts = await call('agent.parts.list', {
      sessionId,
      messageId: current.id,
      messageRevision: String(Date.parse(current.updatedAt))
    })
    expect(parts.items).toHaveLength(3)
    expect(parts.items[0]).toMatchObject({ kind: 'text', content: { text: mediumText } })
    expect(parts.items[1]).toMatchObject({ kind: 'text', content: { ref: expect.any(Object) } })
    expect(parts.items[2]).toMatchObject({ kind: 'text', content: { ref: expect.any(Object) } })

    for (const [part, expected] of [
      [parts.items[1], hugeText],
      [parts.items[2], escapedText]
    ] as const) {
      const ref = part.content.ref
      const read = await call('agent.content.read', {
        sessionId,
        contentId: ref.contentId,
        revision: ref.revision,
        offset: '0',
        maxBytes: 24_576
      })
      expect(Buffer.from(read.dataBase64, 'base64').toString('utf8')).toBe(expected)
      expect(read.sha256).toBe(ref.sha256)
    }
  })

  it('serves any managed fileEntryId file part without remoteAttachment and degrades dangling files safely to metadata-only', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'remote-managed-files-'))
    try {
      const desktopEntryId = randomUUID()
      const emptyEntryId = randomUUID()
      const liveEntryId = randomUUID()
      const missingEntryId = randomUUID()
      const unknownEntryId = randomUUID()

      const desktopPath = path.join(root, 'desktop-upload.bin')
      const emptyPath = path.join(root, 'empty.txt')
      const livePath = path.join(root, 'agent-output.txt')
      const desktopBytes = Buffer.from('Desktop attachment payload 🌍 '.repeat(1200))
      const liveBytes = Buffer.from('Agent generated file content')
      await writeFile(desktopPath, desktopBytes)
      await writeFile(emptyPath, Buffer.alloc(0))
      await writeFile(livePath, liveBytes)

      fake.managedPaths.set(desktopEntryId, desktopPath)
      fake.managedPaths.set(emptyEntryId, emptyPath)
      fake.managedPaths.set(liveEntryId, livePath)
      fake.managedPaths.set(missingEntryId, path.join(root, 'deleted-on-disk.txt'))
      // unknownEntryId intentionally absent from FileManager (throws on getPhysicalPath).

      const saved = agentSessionMessageService.saveMessage({
        sessionId,
        message: {
          id: randomUUID(),
          role: 'user',
          status: 'success',
          data: {
            parts: [
              withCherryMeta(
                {
                  type: 'file',
                  mediaType: 'application/octet-stream',
                  filename: 'desktop-upload.bin',
                  url: 'file:///ignored'
                },
                { fileEntryId: desktopEntryId }
              ),
              withCherryMeta(
                { type: 'file', mediaType: 'text/plain', filename: 'empty.txt', url: 'file:///ignored' },
                { fileEntryId: emptyEntryId }
              ),
              withCherryMeta(
                { type: 'file', mediaType: 'application/pdf', filename: 'missing.pdf', url: 'file:///ignored' },
                { fileEntryId: missingEntryId }
              ),
              withCherryMeta(
                { type: 'file', mediaType: 'image/png', filename: 'unknown.png', url: 'file:///ignored' },
                { fileEntryId: unknownEntryId }
              )
            ]
          }
        }
      })

      const parts = await call('agent.parts.list', {
        sessionId,
        messageId: saved.id,
        messageRevision: String(Date.parse(saved.updatedAt))
      })
      expect(parts.items).toHaveLength(4)
      expect(parts.items[0]).toMatchObject({
        kind: 'file',
        name: 'desktop-upload.bin',
        ref: {
          contentId: `${saved.id}:0`,
          byteLength: String(desktopBytes.length),
          mediaType: 'application/octet-stream',
          sha256: sha256(desktopBytes)
        }
      })
      expect(parts.items[1]).toMatchObject({
        kind: 'file',
        name: 'empty.txt',
        ref: {
          contentId: `${saved.id}:1`,
          byteLength: '0',
          mediaType: 'text/plain',
          sha256: sha256(new Uint8Array())
        }
      })
      // Dangling/missing physical files degrade cleanly to metadata-only data/file without throwing.
      expect(parts.items[2]).toMatchObject({ kind: 'data', name: 'file' })
      expect(parts.items[3]).toMatchObject({ kind: 'data', name: 'file' })

      // Multi-chunk read of Desktop-attached file without remoteAttachment matches exact bytes and sha256.
      const chunks: Buffer[] = []
      const ref = parts.items[0].ref
      for (let offset = '0'; ;) {
        const read = await call('agent.content.read', {
          sessionId,
          contentId: ref.contentId,
          revision: ref.revision,
          offset,
          maxBytes: 16_384
        })
        expect(read.sha256).toBe(ref.sha256)
        chunks.push(Buffer.from(read.dataBase64, 'base64'))
        if (read.eof) break
        offset = read.nextOffset
      }
      expect(chunks.length).toBeGreaterThan(1)
      expect(Buffer.concat(chunks)).toEqual(desktopBytes)

      // 0-byte managed file reads cleanly with eof=true.
      const emptyRef = parts.items[1].ref
      expect(
        await call('agent.content.read', {
          sessionId,
          contentId: emptyRef.contentId,
          revision: emptyRef.revision,
          offset: '0',
          maxBytes: 1024
        })
      ).toMatchObject({ dataBase64: '', nextOffset: '0', eof: true, sha256: emptyRef.sha256 })

      // Deleting the file after listing returns NOT_FOUND (never bogus metadata JSON).
      await unlink(desktopPath)
      await expect(
        call('agent.content.read', {
          sessionId,
          contentId: ref.contentId,
          revision: ref.revision,
          offset: '0',
          maxBytes: 1024
        })
      ).rejects.toMatchObject({ data: { reason: 'NOT_FOUND' } })

      // List-edit-read on a managed attachment without changing message.updatedAt rejects old ContentRef with REVISION_EXPIRED.
      const updatedLiveBytes = Buffer.from('Agent generated file content v2 - updated')
      const beforeEditParts = await call('agent.parts.list', {
        sessionId,
        messageId: saved.id,
        messageRevision: String(Date.parse(saved.updatedAt))
      })
      const liveSaved = agentSessionMessageService.saveMessage({
        sessionId,
        message: {
          id: randomUUID(),
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              withCherryMeta(
                { type: 'file', mediaType: 'text/plain', filename: 'agent-output.txt', url: 'file:///ignored' },
                { fileEntryId: liveEntryId }
              )
            ]
          }
        }
      })
      expect(beforeEditParts.items).toHaveLength(4)
      const latestSession = await call('agent.sessions.get', { sessionId })
      const latestMessages = await call('agent.messages.list', {
        sessionId,
        historyRevision: latestSession.session.historyRevision
      })
      const liveMessageSummary = latestMessages.items.find(
        (item: { messageId: string }) => item.messageId === liveSaved.id
      )
      expect(liveMessageSummary).toBeDefined()
      const listedBeforeEdit = await call('agent.parts.list', {
        sessionId,
        messageId: liveSaved.id,
        messageRevision: liveMessageSummary.revision
      })
      const originalRef = listedBeforeEdit.items[0].ref
      await writeFile(livePath, updatedLiveBytes)
      await expect(
        call('agent.content.read', {
          sessionId,
          contentId: originalRef.contentId,
          revision: originalRef.revision,
          offset: '0',
          maxBytes: 1024
        })
      ).rejects.toMatchObject({ data: { reason: 'REVISION_EXPIRED' } })
      const listedAfterEdit = await call('agent.parts.list', {
        sessionId,
        messageId: liveSaved.id,
        messageRevision: liveMessageSummary.revision
      })
      const updatedRef = listedAfterEdit.items[0].ref
      expect(updatedRef.revision).not.toBe(originalRef.revision)
      const reread = await call('agent.content.read', {
        sessionId,
        contentId: updatedRef.contentId,
        revision: updatedRef.revision,
        offset: '0',
        maxBytes: 1024
      })
      expect(Buffer.from(reread.dataBase64, 'base64')).toEqual(updatedLiveBytes)
      expect(reread.sha256).toBe(sha256(updatedLiveBytes))

      // Live Agent-managed file part without remoteAttachment also projects and reads cleanly.
      const liveV3Bytes = Buffer.from('Agent generated file content v3 - live')
      await writeFile(livePath, liveV3Bytes)
      const journal = hub.journal(sessionId)
      await journal.startRun('live file', 'agent-1', () => {})
      const listener = fake.streams.get(`agent-session:${sessionId}`)?.[0]
      const anchor = randomUUID()
      listener?.content?.snapshot(
        {
          id: anchor,
          role: 'assistant',
          parts: [
            withCherryMeta(
              { type: 'file', mediaType: 'text/plain', filename: 'agent-output.txt', url: 'file:///ignored' },
              { fileEntryId: liveEntryId }
            )
          ]
        },
        'messages'
      )
      const livePartId = journal.projection.messages[anchor].partIds[0]
      const livePart = journal.projection.parts[livePartId]
      expect(livePart).toMatchObject({
        kind: 'file',
        name: 'agent-output.txt',
        ref: {
          contentId: livePartId,
          byteLength: String(liveV3Bytes.length),
          mediaType: 'text/plain',
          sha256: sha256(liveV3Bytes)
        }
      })
      const liveRead = await call('agent.content.read', {
        sessionId,
        contentId: (livePart as { ref: { contentId: string; revision: string } }).ref.contentId,
        revision: (livePart as { ref: { contentId: string; revision: string } }).ref.revision,
        offset: '0',
        maxBytes: 1024
      })
      expect(Buffer.from(liveRead.dataBase64, 'base64')).toEqual(liveV3Bytes)
      expect(liveRead.sha256).toBe(sha256(liveV3Bytes))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('defers idleRevision publication after projection abandonment until live runtime work settles', async () => {
    let { projection } = await subscribeActive()
    const journal = hub.journal(sessionId)
    const { executionId } = (await journal.startRun('projection error mid-stream', 'agent-1', () => {})) as {
      started: true
      executionId: string
    }
    projection = await drain(projection)

    // Runtime stream is still active when a projection throw abandons execution.
    expect(fake.streams.has(`agent-session:${sessionId}`)).toBe(true)
    journal.abandonExecution(executionId, new Error('Projection crashed mid-stream'))
    journal.publishSession(true)
    projection = await drain(projection)
    expect(projection.executions[executionId]).toMatchObject({ status: 'interrupted', durable: false })
    // Must NOT advertise idleRevision while the underlying stream is still unsettled.
    expect(projection.session.idleRevision).toBeUndefined()

    // Once the runtime finishes and settles, poll() commits history and publishes the true idleRevision.
    fake.streams.delete(`agent-session:${sessionId}`)
    const finalMessage = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: randomUUID(),
        role: 'assistant',
        status: 'error',
        data: { parts: [{ type: 'text', text: 'partial persisted' }] }
      }
    })
    journal.poll()
    projection = await drain(projection)
    const expectedRevision = String(Date.parse(agentSessionService.getConversationById(sessionId).updatedAt))
    expect(projection.session.historyRevision).toBe(expectedRevision)
    expect(projection.session.idleRevision).toBe(expectedRevision)
    const listed = await call('agent.messages.list', { sessionId, historyRevision: projection.session.historyRevision })
    expect(listed.items.some((item: { messageId: string }) => item.messageId === finalMessage.id)).toBe(true)
  })

  it('turns successful domain responses and upload ACKs queued before expiry or completed during grace into TOKEN_EXPIRED without dropping the socket', async () => {
    const baseNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + remoteLimits.tokenMs - 500)
    try {
      const request = { jsonrpc: '2.0', id: 'req-grace', method: 'agent.sessions.get', params: { sessionId } }
      const resolvedBeforeSend = await connection.rpc.receive(request, undefined)

      // Hold an earlier write in the queue while token is fresh, then expire into grace before releasing it.
      let releaseBlocker: (() => void) | undefined
      writeHook = () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve
          writeHook = undefined
        })
      const blocker = connection.send({ jsonrpc: '2.0', id: 'inflight-before-grace', result: { ok: true } })
      const queuedResponseWrite = connection.sendWithGraceGuard(resolvedBeforeSend, () =>
        guardDomainResponseDuringGrace(connection, request, resolvedBeforeSend)
      )

      const uploadId = randomUUID()
      const writeSpy = vi.spyOn(hub.uploads, 'write').mockResolvedValueOnce({
        uploadId,
        writerEpoch: '0',
        committedOffset: '5'
      } as never)
      const queuedUpload = connection.receiveUpload({
        kind: 'upload',
        requestId: 'up-grace-1',
        uploadId,
        writerEpoch: '0',
        offset: '0',
        bytes: Buffer.from('hello')
      })
      await tick()

      // Advance into the 30s refreshGraceMs window while both writes are still sitting in the queue.
      nowSpy.mockReturnValue(baseNow + remoteLimits.tokenMs + 2_000)
      releaseBlocker?.()
      await Promise.all([blocker, queuedResponseWrite, queuedUpload])
      writeSpy.mockRestore()

      expect(notifications).toEqual([
        { jsonrpc: '2.0', id: 'inflight-before-grace', result: { ok: true } },
        {
          jsonrpc: '2.0',
          id: 'req-grace',
          error: {
            code: 1000,
            message: 'Device token expired',
            data: { reason: 'TOKEN_EXPIRED', message: 'Device token expired' }
          }
        },
        {
          jsonrpc: '2.0',
          method: 'agent.uploads.ack',
          params: {
            ok: false,
            requestId: 'up-grace-1',
            error: { reason: 'TOKEN_EXPIRED', message: 'Device token expired' }
          }
        }
      ])

      // Socket stayed open across both grace-window refusals, so connection.refresh succeeds immediately.
      const refreshed = await call('connection.refresh', {})
      expect(refreshed.accessToken).toEqual(expect.any(String))
    } finally {
      nowSpy.mockRestore()
    }
  })
})
