import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable } from '@data/db/schemas/job'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import type { DbType } from '@data/db/types'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { readMcpEventScheduleMetadata } from '@data/services/McpAutomationReadService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { type CoordinatorEvent, onCoordinatorEvent, onPaOutput } from '@main/ai/agentSession/coordinatorEvents'
import { assertCoordinatorReceipt, createTrustedTurn } from '@main/ai/agentSession/paAccess'
import { saveMessageWithDeferredToolMedia } from '@main/ai/agentSession/persistence/AgentSessionMessageWriter'
import { internalEventRegistry } from '@main/ai/mcp/events/internalEventRegistry'
import { McpEventSubscriptionService } from '@main/ai/mcp/events/McpEventSubscriptionService'
import { CHERRY_INTERNAL_EVENTS_SERVER_ID } from '@main/ai/mcp/servers/cherryInternalEvents'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AgentChatContextProvider } from '@main/ai/streamManager/context/AgentChatContextProvider'
import { BaseService, Emitter } from '@main/core/lifecycle'
import type { AgentSessionDeliveryEnvelope } from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ErrorCode } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { createUniqueModelId } from '@shared/data/types/model'

import { inspectCoordinatorAgentTx } from '../paEventWake'

declare module '@main/ai/mcp/events/internalEventRegistry' {
  interface CherryInternalEventRegistry {
    'test.pa_wake_signal': { topic: string; severity: string }
  }
}

const callPermission = { getMode: () => 'default' }

describe('PA MCP Event Wakeup (Pillar C)', () => {
  const dbh = setupTestDatabase()
  let db: DbType
  let busySessions: Set<string>
  let liveTopics: Set<string>
  let pendingUserSessions: Set<string>
  let activeTurn:
    | { sessionId: string; contextId: string; turnRef: string; headless: boolean; readonlyEventTurn?: boolean }
    | undefined
  let service: McpEventSubscriptionService

  beforeEach(() => {
    db = dbh.db
    busySessions = new Set()
    liveTopics = new Set()
    pendingUserSessions = new Set()
    activeTurn = undefined

    const interactiveTurnEmitter = new Emitter<{ sessionId: string }>()

    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      onInteractiveTurnStarted: interactiveTurnEmitter.event,
      isSessionBusy: (sessionId: string) => busySessions.has(sessionId),
      hasPendingCoordinatorInput: (sessionId: string) => pendingUserSessions.has(sessionId),
      getExecutionHead: () => undefined,
      getLiveAssistantMessageId: (sessionId: string) =>
        activeTurn?.sessionId === sessionId ? activeTurn.turnRef : undefined,
      inspect: (sessionId: string) =>
        activeTurn?.sessionId === sessionId ? { status: 'active', assistantMessageId: activeTurn.turnRef } : undefined,
      getInteractionState: (sessionId: string, contextId: string) => ({
        currentTurn:
          activeTurn?.sessionId === sessionId && activeTurn.contextId === contextId
            ? activeTurn.headless
              ? 'headless'
              : 'interactive'
            : 'none',
        userResponse: activeTurn?.headless ? 'unavailable' : 'stream',
        readonlyEventTurn: activeTurn?.readonlyEventTurn === true,
        autoApproveHeadlessTools: false
      })
    })

    MockApplicationUtils.setService('AiStreamManager', {
      isWriteQuiesced: false,
      hasLiveStream: (topicId: string) => liveTopics.has(topicId),
      hasPendingSessionUser: () => false
    })

    MockApplicationUtils.setService('AgentSessionDeliveryService', {
      isWriteQuiesced: false,
      accept: vi.fn()
    })

    MockApplicationUtils.setService('McpRuntimeService', {
      getTaskServerIdentity: () => null,
      subscribeEvents: vi.fn()
    })

    MockApplicationUtils.setService('McpCatalogService', {
      listEvents: async () => []
    })

    const eventPublisher = internalEventRegistry.registerEvent({
      name: 'test.pa_wake_signal',
      title: 'PA Wake Signal',
      description: 'Test internal event for PA event wakeup',
      delivery: ['push']
    })

    service = new McpEventSubscriptionService()
    MockApplicationUtils.setService('McpEventSubscriptionService', service)

    onTestFinished(async () => {
      await service._doStop()
      eventPublisher.dispose()
      interactiveTurnEmitter.dispose()
      MockApplicationUtils.resetServices()
      BaseService.resetInstances()
    })
  })

  function seedNativeTurn(
    sessionId: string,
    agentId: string,
    sourceRef: string,
    headless: boolean,
    readonlyEventTurn = false
  ) {
    const contextId = uuidv7()
    const storeId = uuidv7()
    const nativeRoot = '4201'
    const turnRef = uuidv7()
    db.insert(agentDurableStoreTable)
      .values({ id: storeId, fileName: `${storeId}.sqlite`, state: 'bound' })
      .run()
    db.insert(agentSessionContextTable)
      .values({
        id: contextId,
        sessionId,
        runtimeKind: 'pi-durable',
        status: 'active',
        nativeThreadId: nativeRoot,
        durableStoreId: storeId
      })
      .run()
    insertAgentSessionMessages(db, {
      sessionId,
      id: turnRef,
      parentId: sourceRef,
      role: 'assistant',
      status: 'pending',
      data: { parts: [] }
    })
    db.update(agentSessionMessageTable)
      .set({ contextId, inputContextId: contextId, replyId: turnRef })
      .where(eq(agentSessionMessageTable.id, sourceRef))
      .run()
    activeTurn = { sessionId, contextId, turnRef, headless, readonlyEventTurn }
    return { ...activeTurn, agentId, nativeRoot, sourceRef, permission: callPermission }
  }

  it('routes Global PA standing/session MCP events to mainSessionId without creating ordinary sessions', async () => {
    await service._doInit()
    await service._doAllReady()

    const binding = personalAssistantService.ensureGlobal()
    const sessionCountBefore = db.select().from(agentSessionTable).all().length

    const events: CoordinatorEvent[] = []
    const dispose = onCoordinatorEvent((ev) => events.push(ev))
    onTestFinished(() => dispose.dispose())

    const sub = await service.createSubscription({
      scope: 'agent',
      agentId: binding.agentId,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Check whether the alert needs user attention.',
      permissionProfile: 'readonly_notify'
    })

    service.ingestOccurrences(sub.id, [
      {
        eventId: 'evt-1',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T05:00:00Z',
        data: { topic: 'deploy', severity: 'high' }
      }
    ])
    await service.flushBatch(sub.id)

    // Never creates a new ordinary session for PA.
    expect(db.select().from(agentSessionTable).all().length).toBe(sessionCountBefore)

    const accepted = agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)
    expect(accepted).toHaveLength(1)
    expect(accepted[0].delivery?.wakeupKind).toBe('mcp-events')
    expect(accepted[0].delivery?.eventSubscriptionId).toBe(sub.id)
    expect(accepted[0].delivery?.readonlyEventTurn).toBe(true)
    expect(accepted[0].delivery?.replyPolicy).toBe('none')
    expect(accepted[0].delivery?.sender).toEqual({ agentId: binding.agentId, sessionId: binding.mainSessionId })
    expect(accepted[0].delivery?.receiver).toEqual({ agentId: binding.agentId, sessionId: binding.mainSessionId })
    expect(accepted[0].delivery?.coordinated).toBeUndefined()

    expect(events).toContainEqual({ kind: 'input', sessionId: binding.mainSessionId, ref: accepted[0].id })

    // Pending batch is cleared and consecutive auto-fires incremented.
    const schedule = db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    const meta = readMcpEventScheduleMetadata(schedule)
    expect(meta.pendingBatch).toBeNull()
    expect(meta.consecutiveAutoFires).toBe(1)
  })

  it('does not spawn an ordinary session for a paused/inactive project coordinator', async () => {
    await service._doInit()
    await service._doAllReady()

    db.insert(agentWorkspaceTable)
      .values({ id: 'ws-proj', name: 'Proj', type: 'user', path: '/tmp/proj', orderKey: 'a1' })
      .run()
    personalAssistantService.enableProject({ workspaceId: 'ws-proj' })
    const projBinding = personalAssistantService.ensureProjectCoordinator('ws-proj')
    expect(inspectCoordinatorAgentTx(db, projBinding.agentId).kind).toBe('active')

    personalAssistantService.updateProject('ws-proj', { expectedRevision: 1, state: 'paused' })
    expect(inspectCoordinatorAgentTx(db, projBinding.agentId).kind).toBe('inactive')

    const sessionCountBefore = db.select().from(agentSessionTable).all().length
    const sub = await service.createSubscription({
      scope: 'agent',
      agentId: projBinding.agentId,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Check project signal.'
    })

    service.ingestOccurrences(sub.id, [
      {
        eventId: 'evt-paused-1',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T05:00:00Z',
        data: { topic: 'ci', severity: 'low' }
      }
    ])
    await service.flushBatch(sub.id)

    expect(db.select().from(agentSessionTable).all().length).toBe(sessionCountBefore)
    expect(agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, projBinding.mainSessionId)).toHaveLength(0)
  })

  it('defers P2 event admission when runtime is busy, P0 user input is pending, or P1 user_work is queued, preserving batch coalescing', async () => {
    await service._doInit()
    await service._doAllReady()

    const binding = personalAssistantService.ensureGlobal()
    const sub = await service.createSubscription({
      scope: 'session',
      agentId: binding.agentId,
      sessionId: binding.mainSessionId,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Watch signals.'
    })

    // 1) Runtime busy defers admission and retains pendingBatch.
    busySessions.add(binding.mainSessionId)
    service.ingestOccurrences(sub.id, [
      {
        eventId: 'evt-a',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T05:00:00Z',
        data: { topic: 'a', severity: 'low' }
      }
    ])
    await service.flushBatch(sub.id)
    expect(agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)).toHaveLength(0)

    // 2) P0 user input pending defers admission and coalesces second event into pendingBatch.
    busySessions.delete(binding.mainSessionId)
    pendingUserSessions.add(binding.mainSessionId)
    service.ingestOccurrences(sub.id, [
      {
        eventId: 'evt-b',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T05:00:01Z',
        data: { topic: 'b', severity: 'high' }
      }
    ])
    await service.flushBatch(sub.id)
    expect(agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)).toHaveLength(0)

    const retainedSchedule = db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, sub.id)).get()!
    const retainedBatch = readMcpEventScheduleMetadata(retainedSchedule).pendingBatch
    expect(retainedBatch?.events.map((e) => e.eventId)).toEqual(['evt-a', 'evt-b'])

    // 3) P1 user_work receipt pending on mainSessionId defers admission.
    pendingUserSessions.delete(binding.mainSessionId)
    const workerReceiptId = uuidv7()
    const workerEnvelope: AgentSessionDeliveryEnvelope = {
      version: 1,
      coordinated: true,
      sender: { sessionId: 'worker-sess', agentId: 'worker-agent' },
      receiver: { sessionId: binding.mainSessionId, agentId: binding.agentId },
      replyPolicy: 'none',
      sourceMessageId: 'worker-reply',
      outcome: 'success',
      error: null,
      statusAt: new Date(0).toISOString()
    }
    saveMessageWithDeferredToolMedia(
      {
        sessionId: binding.mainSessionId,
        message: {
          id: workerReceiptId,
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Worker completed' }] },
          delivery: workerEnvelope,
          deliveryStatus: 'accepted',
          deliverySenderSessionId: 'worker-sess'
        }
      },
      { db }
    )
    await service.flushBatch(sub.id)
    // Still only the P1 worker receipt — event batch did not preempt it.
    expect(agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)).toHaveLength(1)
    expect(agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)[0].id).toBe(
      workerReceiptId
    )

    // 4) Once P1 settles, flushBatch admits the coalesced [evt-a, evt-b] batch.
    db.update(agentSessionMessageTable)
      .set({ deliveryStatus: 'consumed' })
      .where(eq(agentSessionMessageTable.id, workerReceiptId))
      .run()
    await service.flushBatch(sub.id)

    const admitted = agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)
    expect(admitted).toHaveLength(1)
    const bodyText = admitted[0].data.parts?.[0]?.type === 'text' ? admitted[0].data.parts[0].text : ''
    expect(bodyText).toContain('evt-a')
    expect(bodyText).toContain('evt-b')
  })

  it('authorizes verified self-sent mcp-events in assertCoordinatorReceipt & createTrustedTurn while rejecting forged envelopes', async () => {
    await service._doInit()
    await service._doAllReady()

    const binding = personalAssistantService.ensureGlobal()
    const sub = await service.createSubscription({
      scope: 'session',
      agentId: binding.agentId,
      sessionId: binding.mainSessionId,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Check signal.'
    })

    service.ingestOccurrences(sub.id, [
      {
        eventId: 'evt-auth-1',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T05:00:00Z',
        data: { topic: 'auth', severity: 'high' }
      }
    ])
    await service.flushBatch(sub.id)

    const [delivery] = agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)
    expect(() => assertCoordinatorReceipt(binding.mainSessionId, delivery.id)).not.toThrow()

    // Claim the delivery for a live headless Pi turn.
    const live = seedNativeTurn(binding.mainSessionId, binding.agentId, delivery.id, true)
    // Before claiming, createTrustedTurn rejects because status is still 'accepted'.
    expect(createTrustedTurn(live)).toBeUndefined()

    db.transaction((tx) =>
      agentSessionMessageService.claimSessionDeliveryTx(tx, binding.mainSessionId, delivery.id, live.turnRef)
    )

    const trusted = createTrustedTurn(live)
    expect(trusted).toBeDefined()
    expect(trusted?.isEventWake).toBe(true)
    expect(trusted?.eventSubscriptionId).toBe(sub.id)
    expect(trusted?.permission).toBe(callPermission)
    // Interactive mode must be rejected for an mcp-events delivery.
    expect(createTrustedTurn({ ...live, headless: false })).toBeUndefined()

    // Forged coordinated: true on mcp-events must be rejected.
    const forgedCoordId = uuidv7()
    insertAgentSessionMessages(db, {
      id: forgedCoordId,
      sessionId: binding.mainSessionId,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'forged' }] },
      delivery: {
        ...delivery.delivery!,
        coordinated: true
      },
      deliveryStatus: 'accepted',
      deliverySenderSessionId: binding.mainSessionId
    })
    expect(() => assertCoordinatorReceipt(binding.mainSessionId, forgedCoordId)).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )

    // Forged foreign sender on mcp-events must be rejected.
    const forgedForeignId = uuidv7()
    insertAgentSessionMessages(db, {
      id: forgedForeignId,
      sessionId: binding.mainSessionId,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'forged foreign' }] },
      delivery: {
        ...delivery.delivery!,
        sender: { sessionId: 'other-session', agentId: 'other-agent' }
      },
      deliveryStatus: 'accepted',
      deliverySenderSessionId: 'other-session'
    })
    expect(() => assertCoordinatorReceipt(binding.mainSessionId, forgedForeignId)).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )
  })

  it('allows kind="notice" publication on verified mcp-events turn, projects onto conversation(), fires publishPaOutput, and rejects kind="answer"', async () => {
    await service._doInit()
    await service._doAllReady()

    const binding = personalAssistantService.ensureGlobal()
    const sub = await service.createSubscription({
      scope: 'session',
      agentId: binding.agentId,
      sessionId: binding.mainSessionId,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Notify user on high severity.'
    })

    service.ingestOccurrences(sub.id, [
      {
        eventId: 'evt-pub-1',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T05:00:00Z',
        data: { topic: 'ops', severity: 'critical' }
      }
    ])
    await service.flushBatch(sub.id)

    const [delivery] = agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)
    const live = seedNativeTurn(binding.mainSessionId, binding.agentId, delivery.id, true)
    db.transaction((tx) =>
      agentSessionMessageService.claimSessionDeliveryTx(tx, binding.mainSessionId, delivery.id, live.turnRef)
    )
    const origin = createTrustedTurn(live)!
    expect(origin.isEventWake).toBe(true)

    // AssistantPublicationService rejects kind='answer' and kind='progress' on event wake.
    expect(() =>
      assistantPublicationService.authorizeDeclarationTx(db, binding.mainSessionId, delivery.id, { kind: 'answer' })
    ).toThrow(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))
    expect(() =>
      assistantPublicationService.authorizeDeclarationTx(db, binding.mainSessionId, delivery.id, { kind: 'progress' })
    ).toThrow(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))

    // Coordinator send_to_user rejects explicit kind='answer' on event wake.
    const tools = createCoordinatorTools()
    const sendToUser = tools.find((t) => t.name === 'send_to_user')!
    const rejected = await sendToUser.execute(
      origin,
      { message: 'Not a notice', kind: 'answer' },
      new AbortController().signal
    )
    expect(rejected.isError).toBe(true)

    // Omitting optional kind on an event wake defaults cleanly to kind='notice'.
    const outputs: Array<{ sessionId?: string }> = []
    const disposeOut = onPaOutput((ev) => outputs.push(ev))
    onTestFinished(() => disposeOut.dispose())

    const res = await sendToUser.execute(
      origin,
      { message: 'Production alert: ops critical signal' },
      new AbortController().signal
    )
    expect(res.isError).toBeFalsy()
    expect(outputs).toEqual([{ sessionId: binding.mainSessionId }])

    // Persist the committed tool part on the assistant reply and verify conversation() projects it as a notice.
    const parsedOutput = JSON.parse(res.output) as Record<string, unknown>
    saveMessageWithDeferredToolMedia({
      sessionId: binding.mainSessionId,
      message: {
        id: live.turnRef,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'mcp__workspace__send_to_user',
              toolCallId: 'call-notice-1',
              state: 'output-available',
              input: { message: 'Production alert: ops critical signal', kind: 'notice' },
              output: parsedOutput
            }
          ]
        }
      }
    })

    const convo = assistantPublicationService.conversation()
    expect(convo.entries).toHaveLength(1)
    expect(convo.entries[0]).toMatchObject({
      kind: 'notice',
      text: 'Production alert: ops critical signal'
    })
  })

  it('scopes coordinator mcp_events tool (catalog, list, subscribe, unsubscribe) to origin.agentId and blocks elevated subscribe in background turns', async () => {
    await service._doInit()
    await service._doAllReady()

    const binding = personalAssistantService.ensureGlobal()

    // Seed another unrelated agent + subscription to verify strict scoping.
    db.insert(agentTable)
      .values({ id: 'other-agent', type: 'pi-durable', name: 'Other Agent', instructions: '', orderKey: 'a2' })
      .run()
    const otherSession = agentSessionService.create({
      agentId: 'other-agent',
      name: 'Other',
      workspace: { type: 'system' }
    })
    const otherSub = await service.createSubscription({
      scope: 'session',
      agentId: 'other-agent',
      sessionId: otherSession.id,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      instruction: 'Other agent watch'
    })

    // Seed interactive PA turn.
    const userInputId = uuidv7()
    insertAgentSessionMessages(db, {
      id: userInputId,
      sessionId: binding.mainSessionId,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Subscribe to wake signals' }] }
    })
    const interactiveLive = seedNativeTurn(binding.mainSessionId, binding.agentId, userInputId, false)
    const interactiveOrigin = createTrustedTurn(interactiveLive)!

    const mcpEventsTool = createCoordinatorTools().find((t) => t.name === 'mcp_events')!
    const signal = new AbortController().signal

    // 1) catalog
    const catalogRes = await mcpEventsTool.execute(interactiveOrigin, { action: 'catalog' }, signal)
    expect(catalogRes.isError).toBeFalsy()
    const catalogBody = JSON.parse(catalogRes.output) as { events: Array<{ name: string }> }
    expect(catalogBody.events.some((e) => e.name === 'test.pa_wake_signal')).toBe(true)

    // 2) subscribe (defaults to readonly_notify, supports notify_during_quiet_hours, and pins agentId/sessionId)
    const subRes = await mcpEventsTool.execute(
      interactiveOrigin,
      {
        action: 'subscribe',
        server_id: CHERRY_INTERNAL_EVENTS_SERVER_ID,
        event_name: 'test.pa_wake_signal',
        instruction: 'Brief me on high severity.',
        notify_during_quiet_hours: true
      },
      signal
    )
    expect(subRes.isError).toBeFalsy()
    const createdSub = (
      JSON.parse(subRes.output) as {
        subscription: { id: string; agentId: string; sessionId: string; permissionProfile: string }
      }
    ).subscription
    expect(createdSub.agentId).toBe(binding.agentId)
    expect(createdSub.sessionId).toBe(binding.mainSessionId)
    expect(createdSub.permissionProfile).toBe('readonly_notify')
    const { getPaEventSubscriptionState } = await import('@data/services/paQuietHours')
    expect(getPaEventSubscriptionState(db, createdSub.id).notifyDuringQuietHours).toBe(true)

    // 3) list returns only PA's subscription, never other-agent's.
    const listRes = await mcpEventsTool.execute(interactiveOrigin, { action: 'list' }, signal)
    expect(listRes.isError).toBeFalsy()
    const listed = (JSON.parse(listRes.output) as { subscriptions: Array<{ id: string }> }).subscriptions
    expect(listed.map((s) => s.id)).toEqual([createdSub.id])

    // 4) unsubscribe rejects another agent's subscription.
    const crossUnsub = await mcpEventsTool.execute(
      interactiveOrigin,
      { action: 'unsubscribe', subscription_id: otherSub.id },
      signal
    )
    expect(crossUnsub.isError).toBe(true)

    // 5) background event-wake turn cannot subscribe with permission_profile='elevated'.
    service.ingestOccurrences(createdSub.id, [
      {
        eventId: 'evt-bg-1',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T05:00:00Z',
        data: { topic: 'bg', severity: 'low' }
      }
    ])
    // Mark previous assistant turn completed so runtime/session isn't busy, then flush.
    db.update(agentSessionMessageTable)
      .set({ status: 'success' })
      .where(eq(agentSessionMessageTable.id, interactiveLive.turnRef))
      .run()
    activeTurn = undefined
    await service.flushBatch(createdSub.id)

    const [wakeDelivery] = agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)
    const bgLive = seedNativeTurn(binding.mainSessionId, binding.agentId, wakeDelivery.id, true, true)
    db.transaction((tx) =>
      agentSessionMessageService.claimSessionDeliveryTx(tx, binding.mainSessionId, wakeDelivery.id, bgLive.turnRef)
    )
    const bgOrigin = createTrustedTurn(bgLive)!

    const elevatedBg = await mcpEventsTool.execute(
      bgOrigin,
      {
        action: 'subscribe',
        server_id: CHERRY_INTERNAL_EVENTS_SERVER_ID,
        event_name: 'test.pa_wake_signal',
        instruction: 'Try elevating in background',
        permission_profile: 'elevated'
      },
      signal
    )
    expect(elevatedBg.isError).toBe(true)

    // 6) read-only event wake cannot unsubscribe; interactive turn unsubscribes own subscription cleanly.
    const readonlyUnsub = await mcpEventsTool.execute(
      bgOrigin,
      { action: 'unsubscribe', subscription_id: createdSub.id },
      signal
    )
    expect(readonlyUnsub.isError).toBe(true)
    expect(service.listSubscriptions({ agentId: binding.agentId })).toHaveLength(1)

    // Restore interactive turn to unsubscribe cleanly.
    db.update(agentSessionMessageTable)
      .set({ status: 'pending' })
      .where(eq(agentSessionMessageTable.id, interactiveLive.turnRef))
      .run()
    activeTurn = {
      sessionId: interactiveLive.sessionId,
      contextId: interactiveLive.contextId,
      turnRef: interactiveLive.turnRef,
      headless: false,
      readonlyEventTurn: false
    }
    const unsubRes = await mcpEventsTool.execute(
      interactiveOrigin,
      { action: 'unsubscribe', subscription_id: createdSub.id },
      signal
    )
    expect(unsubRes.isError).toBeFalsy()
    expect(service.listSubscriptions({ agentId: binding.agentId })).toHaveLength(0)

    // 7) failed notify_during_quiet_hours persistence rolls back the newly created subscription.
    const dbService = application.get('DbService')
    const writeSpy = vi.spyOn(dbService, 'withWriteTx').mockImplementationOnce(() => {
      throw new Error('simulated app_state write failure')
    })
    try {
      const rollbackRes = await mcpEventsTool.execute(
        interactiveOrigin,
        {
          action: 'subscribe',
          server_id: CHERRY_INTERNAL_EVENTS_SERVER_ID,
          event_name: 'test.pa_wake_signal',
          instruction: 'Should roll back on state failure',
          notify_during_quiet_hours: true
        },
        signal
      )
      expect(rollbackRes.isError).toBe(true)
      expect(service.listSubscriptions({ agentId: binding.agentId })).toHaveLength(0)
    } finally {
      writeSpy.mockRestore()
    }
  })

  it('ignores resource-locked paused project receipts when admitting Global PA MCP event batches', async () => {
    await service._doInit()
    await service._doAllReady()

    const binding = personalAssistantService.ensureGlobal()
    const ws = agentWorkspaceService.findOrCreateByPath('/tmp/pa-event-paused-project')
    personalAssistantService.enableProject({ workspaceId: ws.id })

    // Create a coordinated worker delivery on the project, then pause the project so its completion receipt is resource-locked.
    const sourceInputId = uuidv7()
    const sourceReplyId = uuidv7()
    saveMessageWithDeferredToolMedia(
      {
        sessionId: binding.mainSessionId,
        message: {
          id: sourceInputId,
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Run work in paused project' }] }
        }
      },
      { db }
    )
    saveMessageWithDeferredToolMedia(
      {
        sessionId: binding.mainSessionId,
        parentId: sourceInputId,
        message: {
          id: sourceReplyId,
          role: 'assistant',
          status: 'success',
          data: { parts: [] }
        }
      },
      { db }
    )
    db.update(agentSessionMessageTable)
      .set({ replyId: sourceReplyId })
      .where(eq(agentSessionMessageTable.id, sourceInputId))
      .run()
    const workerAgentId = uuidv7()
    db.insert(agentTable)
      .values({
        id: workerAgentId,
        type: 'pi-durable',
        name: 'Paused Project Worker Agent',
        instructions: '',
        orderKey: 'a3',
        createdAt: Date.now(),
        updatedAt: Date.now()
      })
      .run()
    const workerSession = agentSessionService.create({
      agentId: workerAgentId,
      workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: ws.id },
      name: 'Paused Project Worker'
    })
    const requestDeliveryId = uuidv7()
    const nowIso = new Date().toISOString()
    const workerIdentity = { agentId: workerAgentId, sessionId: workerSession.id }
    const coordIdentity = { agentId: binding.agentId, sessionId: binding.mainSessionId }
    const snap = { agentName: 'PA', sessionName: 'Session' }
    saveMessageWithDeferredToolMedia(
      {
        sessionId: workerSession.id,
        deliveryReplyAnchor: sourceReplyId,
        message: {
          id: requestDeliveryId,
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Do project work' }] },
          delivery: {
            version: 1,
            sender: coordIdentity,
            receiver: workerIdentity,
            senderSnapshot: snap,
            receiverSnapshot: snap,
            replyPolicy: 'completion',
            sourceMessageId: null,
            outcome: 'success',
            error: null,
            statusAt: nowIso,
            coordinated: true
          },
          deliveryStatus: 'consumed',
          deliveryInReplyTo: null,
          deliverySenderSessionId: binding.mainSessionId
        }
      },
      { db }
    )
    db.insert(assistantWorkTable)
      .values({
        deliveryId: requestDeliveryId,
        workRef: 'work-paused-proj',
        revision: 1,
        ownerSessionId: binding.mainSessionId,
        sourceId: sourceInputId,
        item: 1,
        fingerprint: 'fp-paused-proj',
        sessionId: workerSession.id,
        agentId: workerAgentId,
        workspaceId: ws.id,
        title: 'Paused project work',
        createdAt: Date.now()
      })
      .run()

    const workerReplyId = uuidv7()
    saveMessageWithDeferredToolMedia(
      {
        sessionId: workerSession.id,
        parentId: requestDeliveryId,
        message: {
          id: workerReplyId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Done' }] }
        }
      },
      { db }
    )
    db.update(agentSessionMessageTable)
      .set({ replyId: workerReplyId })
      .where(eq(agentSessionMessageTable.id, requestDeliveryId))
      .run()

    // Pause the project BEFORE the completion receipt is processed.
    personalAssistantService.updateProject(ws.id, { expectedRevision: 1, state: 'paused' })

    const receiptId = uuidv7()
    saveMessageWithDeferredToolMedia(
      {
        sessionId: binding.mainSessionId,
        parentId: sourceReplyId,
        deliveryReplyAnchor: sourceReplyId,
        message: {
          id: receiptId,
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Worker completed' }] },
          delivery: {
            version: 1,
            sender: workerIdentity,
            receiver: coordIdentity,
            senderSnapshot: snap,
            receiverSnapshot: snap,
            replyPolicy: 'none',
            sourceMessageId: workerReplyId,
            outcome: 'success',
            error: null,
            statusAt: nowIso,
            coordinated: true
          },
          deliveryStatus: 'accepted',
          deliveryInReplyTo: requestDeliveryId,
          deliverySenderSessionId: workerSession.id
        }
      },
      { db }
    )

    // Sanity check: the paused project's receipt is genuinely resource-locked by assertCoordinatorClaimTx.
    expect(() => personalAssistantService.assertCoordinatorClaimTx(db, binding.mainSessionId, receiptId)).toThrow(
      expect.objectContaining({ code: ErrorCode.RESOURCE_LOCKED })
    )

    const sub = await service.createSubscription({
      scope: 'agent',
      agentId: binding.agentId,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Check global signal despite paused project receipt.',
      permissionProfile: 'readonly_notify'
    })
    service.ingestOccurrences(sub.id, [
      {
        eventId: 'evt-paused-proj-1',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T06:00:00Z',
        data: { topic: 'global', severity: 'high' }
      }
    ])
    await service.flushBatch(sub.id)

    const deliveries = agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)
    expect(deliveries.some((msg) => msg.delivery?.wakeupKind === 'mcp-events')).toBe(true)
  })

  it('preserves autoApproveHeadlessTools on elevated PA MCP event wakeups in AgentChatContextProvider while keeping readonly_notify false', async () => {
    await service._doInit()
    await service._doAllReady()

    const modelId = createUniqueModelId('pa-event-provider', 'model-1')
    db.insert(userProviderTable)
      .values({ providerId: 'pa-event-provider', name: 'PA Event', isEnabled: true, orderKey: 'a0' })
      .run()
    db.insert(userModelTable)
      .values({
        id: modelId,
        providerId: 'pa-event-provider',
        modelId: 'model-1',
        name: 'model-1',
        orderKey: 'a0',
        capabilities: [],
        supportsStreaming: true
      })
      .run()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', modelId)
    onTestFinished(() => MockMainPreferenceServiceUtils.resetMocks())

    const binding = personalAssistantService.ensureGlobal()
    const origDriver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      connect: vi.fn(),
      validateSession: vi.fn().mockResolvedValue(undefined)
    })
    onTestFinished(() => {
      if (origDriver) runtimeDriverRegistry.register(origDriver)
    })

    const elevatedSub = await service.createSubscription({
      scope: 'agent',
      agentId: binding.agentId,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Handle elevated event',
      permissionProfile: 'elevated'
    })
    service.ingestOccurrences(elevatedSub.id, [
      {
        eventId: 'evt-elevated-1',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T07:00:00Z',
        data: { topic: 'elevated', severity: 'high' }
      }
    ])
    await service.flushBatch(elevatedSub.id)

    const [elevatedDelivery] = agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)
    const provider = new AgentChatContextProvider()
    const elevatedCtx = await provider.validateDispatch({
      topicId: buildAgentSessionTopicId(binding.mainSessionId),
      trigger: 'submit-message',
      userMessageParts: [],
      agentDeliveryMessage: elevatedDelivery,
      headless: true
    })
    expect(elevatedCtx.autoApproveHeadlessTools).toBe(true)
    expect(elevatedCtx.readonlyEventTurn).toBeUndefined()

    db.update(agentSessionMessageTable)
      .set({ deliveryStatus: 'consumed' })
      .where(eq(agentSessionMessageTable.id, elevatedDelivery.id))
      .run()

    const readonlySub = await service.createSubscription({
      scope: 'agent',
      agentId: binding.agentId,
      serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
      eventName: 'test.pa_wake_signal',
      lifecycle: 'persistent',
      debounceMs: 200,
      instruction: 'Handle readonly event',
      permissionProfile: 'readonly_notify'
    })
    service.ingestOccurrences(readonlySub.id, [
      {
        eventId: 'evt-readonly-1',
        name: 'test.pa_wake_signal',
        timestamp: '2026-12-28T07:01:00Z',
        data: { topic: 'readonly', severity: 'low' }
      }
    ])
    await service.flushBatch(readonlySub.id)

    const [readonlyDelivery] = agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, binding.mainSessionId)
    const readonlyCtx = await provider.validateDispatch({
      topicId: buildAgentSessionTopicId(binding.mainSessionId),
      trigger: 'submit-message',
      userMessageParts: [],
      agentDeliveryMessage: readonlyDelivery,
      headless: true
    })
    expect(readonlyCtx.autoApproveHeadlessTools).toBeUndefined()
    expect(readonlyCtx.readonlyEventTurn).toBe(true)
  })
})
