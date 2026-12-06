import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import type { UIMessageChunk } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as RemoteProtocol from '@cherrystudio/remote-protocol'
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
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle'
import type { AiToolApprovalRespondResponse } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import { COALESCE_WINDOW_MS, type RemoteAgentHub } from '../agentJournal'
import { INLINE_TEXT_LIMIT, PERSISTED_INLINE_TEXT_LIMIT, sha256 } from '../agentQueries'
import { RemoteAccessService } from '../RemoteAccessService'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'

const fake = vi.hoisted(() => {
  const streams = new Map<string, StreamListener[]>()
  return {
    streams,
    replayBudget: undefined as number | undefined,
    addListenerOverride: undefined as undefined | ((topicId: string, listener: StreamListener) => boolean),
    manager: {
      withDispatchLock: vi.fn(async (_topic: string, run: () => Promise<unknown>) => run()),
      whenTerminalDispatchSettled: async () => {},
      isWriteQuiesced: false,
      send: vi.fn(),
      hasLiveStream: (topicId: string) => streams.has(topicId),
      hasUnsettledTopicWork: (topicId: string) => streams.has(topicId),
      addListener: (topicId: string, listener: StreamListener) => {
        if (fake.addListenerOverride) return fake.addListenerOverride(topicId, listener)
        const listeners = streams.get(topicId)
        if (!listeners) return false
        listeners.push(listener)
        return true
      },
      abortAndDrain: vi.fn(async (_topicId: string, _reason: string, beforeAbort?: () => void) => {
        beforeAbort?.()
      })
    },
    runtime: {
      assertSessionWritable() {},
      async prepareBranch() {},
      isSlashCommandPending: () => false,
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

vi.mock('@cherrystudio/remote-protocol', async (importOriginal) => {
  const original = await importOriginal<typeof RemoteProtocol>()
  return {
    ...original,
    remoteLimits: {
      ...original.remoteLimits,
      get globalReplayBytes() {
        return fake.replayBudget ?? original.remoteLimits.globalReplayBytes
      }
    }
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    CherryCloudService: {
      getAccountReceipt: () => ({ models: { freshness: 'unknown', error: null } }),
      syncEntitledModelsIfStale: vi.fn(async () => undefined)
    },
    FileManager: {
      publishIntake: vi.fn(),
      getById: vi.fn(),
      createInternalEntry: vi.fn(),
      getUrl: vi.fn(),
      getPhysicalPath: vi.fn()
    },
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
    fake.replayBudget = undefined
    fake.addListenerOverride = undefined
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

  it('delivers TOKEN_EXPIRED RPC replies and pauses domain events during refreshGraceMs, then resumes on refresh and enforces revocation/expiry', async () => {
    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: projection.cursor
    })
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

    // Move clock into the 30s refreshGraceMs window past expiresAt (simulates clock skew or delayed refresh).
    const baseNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + remoteLimits.tokenMs + 5_000)
    try {
      // New agent RPC rejects with TOKEN_EXPIRED, and connection.send() delivers that error response instead of throwing 1011.
      const errorResponse = await connection.rpc.receive(
        { jsonrpc: '2.0', id: 'req-1', method: 'agent.sessions.get', params: { sessionId } },
        undefined
      )
      expect(errorResponse).toMatchObject({ error: { data: { reason: 'TOKEN_EXPIRED' } } })
      await expect(connection.send(errorResponse)).resolves.toBeUndefined()
      expect(notifications.pop()).toEqual(errorResponse)

      // Domain delivery pauses during the grace window (per remote-agent-access spec) without advancing lastSent.
      emit({ type: 'text-delta', id: 't1', delta: 'grace-window text' }, anchor)
      await settleDeltas()
      expect(notifications).toHaveLength(0)

      // Refresh succeeds within grace window, extends authorization, and resumes buffered domain delivery immediately.
      const refreshed = await call('connection.refresh', {})
      expect(refreshed.accessToken).toEqual(expect.any(String))
      projection = await drain(projection)
      expect(projection.parts[`${anchor}:text:t1`]).toMatchObject({ content: { text: 'grace-window text' } })
      await expect(call('agent.sessions.get', { sessionId })).resolves.toMatchObject({ session: { sessionId } })

      // Past expiresAt + refreshGraceMs, connection.send() rejects with TOKEN_EXPIRED.
      nowSpy.mockReturnValue(Date.parse(refreshed.expiresAt) + remoteLimits.refreshGraceMs + 1)
      await expect(connection.send({ jsonrpc: '2.0', method: 'connection.ping', params: {} })).rejects.toMatchObject({
        data: { reason: 'TOKEN_EXPIRED' }
      })

      // Revocation inside the grace window still blocks send() immediately.
      nowSpy.mockReturnValue(Date.parse(refreshed.expiresAt) + 1_000)
      apiGatewayPairedDeviceService.revokeRemoteCapability(deviceId, 'agent')
      await expect(connection.send({ jsonrpc: '2.0', method: 'connection.ping', params: {} })).rejects.toMatchObject({
        data: { reason: 'GRANT_REVOKED' }
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('does not advance lastSent or silently skip sequence numbers when a live event send fails transiently', async () => {
    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: projection.cursor
    })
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

    // Inject a single transient write failure (e.g. brief socket/token hitch before refresh).
    let failCount = 1
    writeHook = () => {
      if (failCount > 0) {
        failCount -= 1
        throw new Error('transient write failure')
      }
    }

    emit({ type: 'text-delta', id: 't1', delta: 'first-batch ' }, anchor)
    await settleDeltas()
    // Failed batch must NOT have been delivered or skipped.
    expect(notifications).toHaveLength(0)

    // Refreshing the connection resumes from the exact unsent seq without needing another event.
    await call('connection.refresh', {})
    projection = await drain(projection)
    expect(Number(projection.cursor.seq)).toBeGreaterThan(seqBeforeDrop)
    expect(projection.parts[`${anchor}:text:t1`]).toMatchObject({
      content: { text: 'first-batch ' }
    })

    emit({ type: 'text-delta', id: 't1', delta: 'second-batch' }, anchor)
    projection = await drain(projection)
    expect(projection.parts[`${anchor}:text:t1`]).toMatchObject({
      content: { text: 'first-batch second-batch' }
    })
  })

  it('never wedges SessionJournal.execution when addListener fails, throws, or onTerminal lacks an anchor', async () => {
    const topicId = `agent-session:${sessionId}`

    // Case 1: addListener returns false (stream ended in race between hasLiveStream and addListener).
    fake.streams.set(topicId, [])
    fake.addListenerOverride = () => false
    const journal = hub.journal(sessionId)
    expect(journal.activeExecutionId).toBeUndefined()
    fake.streams.delete(topicId)
    expect(journal.disposable).toBe(true)

    // Case 2: addListener throws synchronously.
    fake.streams.set(topicId, [])
    fake.addListenerOverride = () => {
      throw new Error('stream attach boom')
    }
    journal.poll()
    expect(journal.activeExecutionId).toBeUndefined()
    fake.addListenerOverride = undefined
    fake.streams.delete(topicId)
    expect(journal.disposable).toBe(true)

    // Case 3: RemoteAgentListener throws inside onTerminal (e.g., missing assistant message identity).
    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: projection.cursor
    })
    const { session } = await call('agent.sessions.get', { sessionId })
    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'early failure',
      expectedIdleRevision: session.idleRevision
    })
    expect(journal.activeExecutionId).toBe(receipt.executionId)

    const listeners = fake.streams.get(topicId) ?? []
    fake.streams.delete(topicId)
    for (const listener of listeners) {
      await listener.onError({
        status: 'error',
        isTopicDone: true,
        error: { name: 'Error', message: 'Upstream crashed before message creation', stack: null }
      })
    }

    expect(journal.activeExecutionId).toBeUndefined()
    projection = await drain(projection)
    expect(projection.executions[receipt.executionId]).toMatchObject({
      status: 'interrupted',
      durable: false
    })
    expect(projection.session.activeExecutionId).toBeUndefined()
    expect(projection.session.idleRevision).toBeDefined()

    // Session is immediately usable again for new sends (no permanent CONFLICT wedge).
    const nextSend = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'recovered send',
      expectedIdleRevision: projection.session.idleRevision
    })
    expect(nextSend).toMatchObject({ status: 'applied', executionId: expect.any(String) })

    // Case 4: Live stream disappears WITHOUT invoking any terminal callback (listener.current stays true).
    fake.streams.delete(topicId)
    journal.poll()
    expect(journal.activeExecutionId).toBeUndefined()
    projection = await drain(projection)
    expect(projection.executions[nextSend.executionId!]).toMatchObject({
      status: 'interrupted',
      durable: false
    })
    expect(projection.session.idleRevision).toBeDefined()
  })

  it('coalesces rapid Local Agent part-append deltas and flushes cleanly before part-finish and tool calls', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('rapid deltas', 'agent-1', () => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const sink = fake.streams.get(`agent-session:${sessionId}`)?.[0]?.content
    if (!sink) throw new Error('Missing content sink')

    const answerId = randomUUID()
    sink.snapshot({ id: answerId, role: 'assistant', parts: [] }, 'messages')
    sink.part({ type: 'part-open', messageId: answerId, partId: 'p1', pos: 0, kind: 'text' })

    const seqBefore = Number(journal.cursor.seq)
    for (let i = 0; i < 100; i++) {
      sink.part({ type: 'part-append', partId: 'p1', text: 'tok ' })
    }
    // Still inside the 50ms coalescing window and under 2048 chars (400 chars total): zero events emitted yet.
    expect(Number(journal.cursor.seq)).toBe(seqBefore)

    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS)
    const afterTimer = journal.eventsAfter(seqBefore, Infinity)
    expect(afterTimer.filter((event) => event.kind === 'part.append')).toHaveLength(1)
    expect(afterTimer[0]).toMatchObject({ kind: 'part.append', payload: { text: 'tok '.repeat(100) } })

    // Pending tail flushes immediately before part-finish (no timer wait needed).
    sink.part({ type: 'part-append', partId: 'p1', text: 'tail 🌍' })
    sink.part({ type: 'part-finish', partId: 'p1' })
    const partId = journal.projection.messages[answerId].partIds[0]
    expect(journal.projection.parts[partId]).toMatchObject({
      state: 'completed',
      content: { text: `${'tok '.repeat(100)}tail 🌍` }
    })
  })

  it('pins completed >INLINE_TEXT_LIMIT parts and protects active pins across activate() and replay eviction', async () => {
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

    // Subscribe mid-turn, install checkpoint, and activate (which clears subscription.checkpoint).
    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    expect(subscribed.mode).toBe('checkpoint')
    const installed = await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: installed.cursor
    })
    // Wait for afterReply(setImmediate) to clear subscription.checkpoint before reading content.
    await new Promise((resolve) => setImmediate(resolve))

    // Force full replay eviction while the turn is still live.
    journal.trimReplay(0)
    expect(journal.replayBytes).toBe(0)

    const textPart = installed.projection.parts[`${anchor}:text:t1`]
    const toolOutPart = installed.projection.parts[`${anchor}:tool:c1:out`]
    expect(textPart).toMatchObject({ state: 'completed', content: { ref: expect.any(Object) } })
    expect(toolOutPart).toMatchObject({ state: 'completed', content: { ref: expect.any(Object) } })

    const textRef = (textPart as { content: { ref: { contentId: string; revision: string; sha256: string } } }).content
      .ref
    const readText = await call('agent.content.read', {
      sessionId,
      contentId: textRef.contentId,
      revision: textRef.revision,
      offset: '0',
      maxBytes: 24_576
    })
    expect(Buffer.from(readText.dataBase64, 'base64').toString('utf8')).toBe(longText)
    expect(readText.sha256).toBe(textRef.sha256)

    const toolRef = (toolOutPart as { content: { ref: { contentId: string; revision: string; sha256: string } } })
      .content.ref
    const readTool = await call('agent.content.read', {
      sessionId,
      contentId: toolRef.contentId,
      revision: toolRef.revision,
      offset: '0',
      maxBytes: 24_576
    })
    expect(Buffer.from(readTool.dataBase64, 'base64').toString('utf8')).toBe(JSON.stringify(longToolOut))
    expect(readTool.sha256).toBe(toolRef.sha256)

    // Once the turn finishes and durable history removes live messages, retained live pins are freed.
    await tick()
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: anchor, role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: longText }] } }
    })
    const listeners = fake.streams.get(`agent-session:${sessionId}`) ?? []
    fake.streams.delete(`agent-session:${sessionId}`)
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
    journal.trimReplay(0)
    expect(journal.pins.size).toBe(0)
  })

  it('advances historyRevision and emits history.committed when a fast (<1s) out-of-band local turn saves', async () => {
    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: projection.cursor
    })
    const initialRevision = projection.session.historyRevision

    await tick()
    // Simulate a fast (<1s) Desktop-started turn that finishes before sweep/poll ever attaches.
    const savedUser = agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: randomUUID(), role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'fast?' }] } }
    })
    const savedAssistant = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: randomUUID(),
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'fast!' }] }
      }
    })
    hub.publishSession(sessionId)

    projection = await drain(projection)
    expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(initialRevision))
    expect(projection.session.idleRevision).toBe(projection.session.historyRevision)

    // Calling agent.messages.list with the projection's historyRevision succeeds (no REVISION_EXPIRED loop).
    const history = await call('agent.messages.list', {
      sessionId,
      historyRevision: projection.session.historyRevision
    })
    expect(history.items.map((item: { messageId: string }) => item.messageId)).toEqual(
      expect.arrayContaining([savedUser.id, savedAssistant.id])
    )
  })

  it('immediately updates interaction and execution status when Desktop resolves an approval', async () => {
    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: projection.cursor
    })
    const { session } = await call('agent.sessions.get', { sessionId })
    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'run tests',
      expectedIdleRevision: session.idleRevision
    })
    const listener = fake.streams.get(`agent-session:${sessionId}`)?.[0]
    if (!listener?.content) throw new Error('Missing listener')
    const anchor = randomUUID()

    // Local Agent emits tool input via content.snapshot and approval request via onChunk.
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

    // Desktop resolves the approval while the tool is still executing (before any tool output arrives).
    listener.onApprovalResolved?.('approval-desktop', 'call-1', true)
    projection = await drain(projection)
    expect(projection.interactions['approval-desktop']).toMatchObject({ status: 'approved' })
    expect(projection.executions[receipt.executionId]).toMatchObject({ status: 'running' })

    // Also verify late-joining snapshot with state='approval-responded' settles awaiting-approval immediately.
    listener.onChunk(
      { type: 'tool-approval-request', toolCallId: 'call-2', approvalId: 'approval-late' },
      undefined,
      anchor
    )
    projection = await drain(projection)
    expect(projection.executions[receipt.executionId]).toMatchObject({ status: 'awaiting-approval' })
    listener.content.snapshot(
      {
        id: anchor,
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'call-2',
            toolName: 'Bash',
            input: { command: 'echo ok' },
            state: 'approval-responded',
            approval: { id: 'approval-late', approved: true }
          }
        ]
      },
      'messages'
    )
    projection = await drain(projection)
    expect(projection.interactions['approval-late']).toMatchObject({ status: 'approved' })
    expect(projection.executions[receipt.executionId]).toMatchObject({ status: 'running' })
  })

  it('AiStreamManager.resolveToolApproval notifies live listeners via onApprovalResolved', () => {
    const manager = new AiStreamManager({ approvalIdleTimeoutMs: 60_000 })
    const onApprovalResolved = vi.fn()
    const listener: StreamListener = {
      id: 'remote:test',
      onChunk: vi.fn(),
      onApprovalResolved,
      onDone: vi.fn(),
      onPaused: vi.fn(),
      onError: vi.fn(),
      isAlive: () => true
    }
    const exec = {
      modelId: 'provider::model',
      attemptId: 1,
      sourceKind: 'messages' as const,
      buffer: [],
      pendingApprovalToolCallIds: new Set(['call-1']),
      runtimeTiming: { finishApproval: vi.fn() }
    }
    const activeStreams = (manager as unknown as { activeStreams: Map<string, unknown> }).activeStreams
    activeStreams.set('agent-session:s1', {
      status: 'streaming',
      executions: new Map([['provider::model', exec]]),
      listeners: new Map([[listener.id, listener]]),
      lifecycle: { onApprovalPendingChanged: vi.fn() }
    })

    expect(manager.resolveToolApproval('agent-session:s1', 'call-1', 'approval-1', true)).toBe(true)
    expect(onApprovalResolved).toHaveBeenCalledExactlyOnceWith('approval-1', 'call-1', true)
  })

  it('projects output-denied tool parts in both live Local Agent streams and persisted history', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('deny test', 'agent-1', () => {})
    const listener = fake.streams.get(`agent-session:${sessionId}`)?.[0]
    const anchor = randomUUID()
    const deniedPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'call-denied',
      toolName: 'Bash',
      input: { command: 'rm -rf /tmp/foo' },
      state: 'output-denied',
      approval: { id: 'approval-deny', approved: false, reason: 'Blocked by policy' }
    }
    const deniedDefaultPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'call-denied-default',
      toolName: 'Bash',
      input: { command: 'whoami' },
      state: 'output-denied',
      approval: { id: 'approval-deny-2', approved: false }
    }

    listener?.content?.snapshot({ id: anchor, role: 'assistant', parts: [deniedPart, deniedDefaultPart] }, 'messages')
    const liveParts = journal.projection.messages[anchor].partIds.map((id) => journal.projection.parts[id])
    expect(liveParts).toMatchObject([
      { kind: 'tool-input', toolCallId: 'call-denied', state: 'completed' },
      {
        kind: 'tool-output',
        toolCallId: 'call-denied',
        state: 'failed',
        content: { text: JSON.stringify('Blocked by policy') }
      },
      { kind: 'tool-input', toolCallId: 'call-denied-default', state: 'completed' },
      { kind: 'tool-output', toolCallId: 'call-denied-default', state: 'failed', content: { text: '"denied"' } }
    ])

    await tick()
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: anchor, role: 'assistant', status: 'success', data: { parts: [deniedPart, deniedDefaultPart] } }
    })
    const current = agentSessionMessageService.getSessionMessage(sessionId, saved.id)
    const persisted = await call('agent.parts.list', {
      sessionId,
      messageId: current.id,
      messageRevision: String(Date.parse(current.updatedAt))
    })
    expect(persisted.items).toMatchObject([
      { kind: 'tool-input', toolCallId: 'call-denied', state: 'completed' },
      {
        kind: 'tool-output',
        toolCallId: 'call-denied',
        state: 'failed',
        content: { text: JSON.stringify('Blocked by policy') }
      },
      { kind: 'tool-input', toolCallId: 'call-denied-default', state: 'completed' },
      { kind: 'tool-output', toolCallId: 'call-denied-default', state: 'failed', content: { text: '"denied"' } }
    ])
  })

  it('passes topicId to respondToolApproval and accepts undelivered persisted approval cards cleanly', async () => {
    const anchor = randomUUID()
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: anchor,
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
    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: projection.cursor
    })
    const beforeRevision = projection.session.historyRevision

    const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: 'abandoned-card' })
    expect(interaction.status).toBe('pending')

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

    const receipt = await call('agent.interactions.respond', {
      commandId: randomUUID(),
      sessionId,
      interactionId: 'abandoned-card',
      expectedRevision: interaction.revision,
      expectedExecutionId: interaction.executionId,
      inputDigest: interaction.inputDigest,
      decision: 'approve'
    })
    expect(receipt).toMatchObject({
      status: 'applied',
      result: { interactionId: 'abandoned-card', decision: 'approve' }
    })
    expect(fake.runtime.respondToolApproval).toHaveBeenCalledExactlyOnceWith(
      'abandoned-card',
      { approved: true },
      anchor,
      `agent-session:${sessionId}`
    )

    projection = await drain(projection)
    expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(beforeRevision))
  })

  it('rejects approved undelivered persisted question cards honestly so answers are never silently dropped', async () => {
    const anchor = randomUUID()
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: anchor,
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
    const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: 'abandoned-question' })
    expect(interaction.kind).toBe('question')
    expect(interaction.status).toBe('pending')

    await tick()
    fake.runtime.respondToolApproval.mockImplementationOnce((approvalId, decision, anchorId, topicId) => {
      expect(topicId).toBe(`agent-session:${sessionId}`)
      const payload = decision as { approved: boolean; updatedInput?: Record<string, unknown> }
      agentSessionMessageService.applyToolApprovalDecision(
        sessionId,
        anchorId!,
        { approvalId, approved: payload.approved, updatedInput: payload.updatedInput },
        'undelivered'
      )
      return { ok: false, reason: 'undelivered' }
    })

    const receipt = await call('agent.interactions.respond', {
      commandId: randomUUID(),
      sessionId,
      interactionId: 'abandoned-question',
      expectedRevision: interaction.revision,
      expectedExecutionId: interaction.executionId,
      inputDigest: interaction.inputDigest,
      response: { kind: 'answer', answers: { 'Which environment?': 'Staging' } }
    })
    expect(receipt).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })
    const listed = await call('agent.interactions.list', { sessionId })
    expect(listed.items.find((item) => item.interactionId === 'abandoned-question')).toMatchObject({
      status: 'approved'
    })
  })

  it('inlines medium persisted history parts up to PERSISTED_INLINE_TEXT_LIMIT while safely externalizing oversized or escaped payloads', async () => {
    const mediumText = 'M'.repeat(12_000)
    const hugeText = 'H'.repeat(PERSISTED_INLINE_TEXT_LIMIT + 100)
    const escapedText = '\u0000'.repeat(10_000)
    const messageId = randomUUID()
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: messageId,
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
    // 12 KiB ASCII fits comfortably inline without follow-up agent.content.read RPCs.
    expect(parts.items[0]).toMatchObject({ kind: 'text', content: { text: mediumText } })
    // >16,384 chars and escaped >32,768 JSON bytes externalize safely without exceeding PAGE_ITEM_BYTES.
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

  it('publishes updated idleRevision when replaceMessageParts mutates a settled message after pause/deny', async () => {
    const subscription = agentSessionService.onSessionUpdated(({ sessionId: updatedId }) => {
      hub.publishSession(updatedId)
    })
    try {
      const subscribed = await call('agent.sessions.subscribe', { sessionId })
      let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
      await call('agent.subscriptions.activate', {
        subscriptionId: subscribed.subscriptionId,
        appliedCursor: projection.cursor
      })

      const saved = agentSessionMessageService.saveMessage({
        sessionId,
        message: {
          id: randomUUID(),
          role: 'assistant',
          status: 'paused',
          data: { parts: [{ type: 'text', text: 'Before deny reconciliation' }] }
        }
      })
      hub.publishSession(sessionId)
      projection = await drain(projection)
      const beforeRevision = projection.session.idleRevision
      expect(beforeRevision).toBeDefined()

      await tick()
      // Post-turn local runtime reconciliation (e.g. Codex publishRootMessage after approval cancel)
      // updates message parts and touches session.updatedAt after onTerminal already fired.
      agentSessionMessageService.replaceMessageParts(sessionId, saved.id, [
        { type: 'text', text: 'After deny reconciliation' }
      ])

      projection = await drain(projection)
      expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(beforeRevision))
      expect(projection.session.idleRevision).toBe(projection.session.historyRevision)

      const receipt = await call('agent.messages.send', {
        commandId: randomUUID(),
        sessionId,
        text: 'Next turn after denied approval',
        expectedIdleRevision: projection.session.idleRevision
      })
      expect(receipt).toMatchObject({ status: 'applied' })
    } finally {
      subscription.dispose()
    }
  })

  it('publishes updated idleRevision when a post-pause saveMessage re-persists the settled assistant message', async () => {
    const subscription = agentSessionService.onSessionUpdated(({ sessionId: updatedId }) => {
      hub.publishSession(updatedId)
    })
    try {
      const subscribed = await call('agent.sessions.subscribe', { sessionId })
      let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
      await call('agent.subscriptions.activate', {
        subscriptionId: subscribed.subscriptionId,
        appliedCursor: projection.cursor
      })

      const messageId = randomUUID()
      agentSessionMessageService.saveMessage({
        sessionId,
        message: {
          id: messageId,
          role: 'assistant',
          status: 'paused',
          data: { parts: [{ type: 'text', text: 'First paused persist' }] }
        }
      })
      projection = await drain(projection)
      const beforeRevision = projection.session.idleRevision
      expect(beforeRevision).toBeDefined()

      await tick()
      // Simulates AgentSessionRuntimeService closing a paused/denied turn via AgentSessionMessageBackend.persistAssistant
      // right after PersistenceListener + onTerminal already settled the stream.
      agentSessionMessageService.saveMessage(
        {
          sessionId,
          message: {
            id: messageId,
            role: 'assistant',
            status: 'paused',
            data: { parts: [{ type: 'text', text: 'Post-close re-persisted paused message' }] }
          }
        },
        { publishDataChange: true }
      )

      projection = await drain(projection)
      expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(beforeRevision))
      expect(projection.session.idleRevision).toBe(projection.session.historyRevision)

      const receipt = await call('agent.messages.send', {
        commandId: randomUUID(),
        sessionId,
        text: 'Immediate follow-up after post-close persist',
        expectedIdleRevision: projection.session.idleRevision
      })
      expect(receipt).toMatchObject({ status: 'applied' })
    } finally {
      subscription.dispose()
    }
  })
})
