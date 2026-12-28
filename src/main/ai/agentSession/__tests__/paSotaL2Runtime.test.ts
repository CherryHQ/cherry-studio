import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentProviderBindingTable, agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import {
  AgentSessionDeliveryRoutingError,
  agentSessionMessageService as messages
} from '@data/services/AgentSessionMessageService'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { AcpConnection } from '@main/ai/runtime/acp/AcpConnection'
import { ClaudeSdkConnection } from '@main/ai/runtime/claudeCode/ClaudeSdkConnection'
import { CodexSessionHost } from '@main/ai/runtime/codex/CodexSessionHost'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeConnection, AgentRuntimeEvent } from '@main/ai/runtime/types'
import {
  AgentChatContextProvider,
  resolveCoordinatedPermissionModeOverride
} from '@main/ai/streamManager/context/AgentChatContextProvider'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentSessionMessageEntity } from '@shared/data/types/agent'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { dispatchWork, listWorkTargets, steerWork, type WorkReceipt } from '../coordinatorDispatch'
import { readCoordinatorFacts } from '../paAccess'

describe('local harness threadInput.steer on headless turns', () => {
  it('exposes threadInput.steer while keeping compact disabled on headless ClaudeSdkConnection', () => {
    const steerSubmit = vi.fn()
    const compact = vi.fn()
    const instance = Object.create(ClaudeSdkConnection.prototype)
    Object.assign(instance, {
      input: { headless: true, sessionId: 'session-1' },
      closing: false,
      handle: {
        claude: { input: { steer: { submit: steerSubmit } } },
        compact
      }
    })
    expect(instance.threadInput?.steer?.submit).toBeTypeOf('function')
    expect(instance.compact).toBeUndefined()
  })

  it('exposes threadInput.steer while keeping compact disabled on headless CodexSessionHost', () => {
    const steer = vi.fn()
    const compact = vi.fn()
    const instance = Object.create(CodexSessionHost.prototype)
    Object.assign(instance, {
      headless: true,
      active: true,
      context: { id: 'ctx-1' },
      session: { steer, compact, info: { images: false } }
    })
    expect(instance.threadInput?.steer?.submit).toBeTypeOf('function')
    expect(instance.compact).toBeUndefined()
  })

  it('exposes threadInput.steer while keeping compact disabled on headless AcpConnection', () => {
    const submit = vi.fn()
    const compact = vi.fn()
    const instance = Object.create(AcpConnection.prototype)
    Object.assign(instance, {
      headless: true,
      active: true,
      closed: false,
      turnAbort: new AbortController(),
      session: {
        acp: { steer: { whenIdle: 'reject', submit } },
        compact
      }
    })
    expect(instance.threadInput?.steer?.submit).toBeTypeOf('function')
    expect(instance.compact).toBeUndefined()
  })
})

describe('AgentSessionRuntimeService PA SOTA L2 runtime inspection and steering', () => {
  const dbh = setupTestDatabase()
  let tempDirs: string[] = []

  beforeEach(() => {
    BaseService.resetInstances()
    tempDirs = []
    MockApplicationUtils.setService('RuntimeActivityService', {
      begin: () => ({ dispose: () => {} })
    })
    MockApplicationUtils.setService('CacheService', {
      getShared: () => undefined,
      setShared: () => {},
      deleteShared: () => {}
    })
    MockApplicationUtils.setService('ComposerFollowupQueueService', {
      hasQueuedItemsForSession: () => false
    })
    dbh.db
      .insert(agentTable)
      .values({
        id: 'assistant',
        model: seedCoordinatorTargetModel(dbh.db),
        type: 'pi-durable',
        configuration: { builtin_role: 'assistant' },
        name: 'Cherry Assistant',
        instructions: '',
        orderKey: 'a2'
      })
      .run()
  })

  afterEach(() => {
    vi.useRealTimers()
    BaseService.resetInstances()
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  })

  function startHeadlessTurn(
    service: AgentSessionRuntimeService,
    sessionId: string,
    turnRef: string,
    userMessage: AgentSessionMessageEntity,
    connection?: Partial<AgentRuntimeConnection>
  ) {
    service.beginTurn({
      sessionId,
      topicId: buildAgentSessionTopicId(sessionId),
      agentId: 'assistant',
      agentType: 'pi-durable',
      modelId: 'provider::model',
      assistantMessageId: turnRef,
      userMessage,
      headless: true
    })
    const entry = (
      service as unknown as {
        entries: Map<string, { runtimeState: { connection: unknown } }>
      }
    ).entries.get(sessionId)!
    if (connection) {
      entry.runtimeState.connection = {
        kind: 'connected',
        connection,
        target: {},
        occupancy: { background: false, stopping: false, compaction: false }
      }
    }
    return entry
  }

  it('detects stalled headless turns and resets stall timer on runtime activity events', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-28T00:00:00.000Z'))

    const service = new AgentSessionRuntimeService()
    const wsDir = mkdtempSync(join(tmpdir(), 'pa-stall-'))
    tempDirs.push(wsDir)
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'WS1', path: wsDir, type: 'user', orderKey: 'b0' })
      .run()
    const workerSession = sessions.create({
      agentId: 'assistant',
      name: 'Worker',
      workspace: { type: 'user', workspaceId: 'ws-1' }
    })
    dbh.db.insert(agentDurableStoreTable).values({ id: 'stall-store', fileName: 'stall.sqlite', state: 'bound' }).run()
    dbh.db
      .insert(agentSessionContextTable)
      .values({
        id: 'ctx-stall',
        sessionId: workerSession.id,
        runtimeKind: 'pi-durable',
        status: 'active',
        nativeThreadId: 't-stall',
        durableStoreId: 'stall-store'
      })
      .run()
    const userMsg = messages.saveMessage({
      sessionId: workerSession.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Do work' }] } }
    })
    const turnRef = 'reply-stall-1'
    const entry = startHeadlessTurn(service, workerSession.id, turnRef, userMsg, { contextId: 'ctx-stall' })

    expect(service.isDeliveryStalled(workerSession.id, turnRef)).toBe(false)
    vi.advanceTimersByTime(299_999)
    expect(service.isDeliveryStalled(workerSession.id, turnRef)).toBe(false)
    vi.advanceTimersByTime(1)
    expect(service.isDeliveryStalled(workerSession.id, turnRef)).toBe(true)

    // Receiving a runtime event refreshes lastActivityAt.
    ;(service as unknown as { handleRuntimeEvent: (e: unknown, ev: AgentRuntimeEvent) => void }).handleRuntimeEvent(
      entry,
      { type: 'session-info', updatedAt: new Date().toISOString() }
    )
    expect(service.isDeliveryStalled(workerSession.id, turnRef)).toBe(false)

    // Advance past threshold again, then verify compaction and stopping suppress stall detection.
    vi.advanceTimersByTime(300_000)
    expect(service.isDeliveryStalled(workerSession.id, turnRef)).toBe(true)

    ;(service as unknown as { handleRuntimeEvent: (e: unknown, ev: AgentRuntimeEvent) => void }).handleRuntimeEvent(
      entry,
      { type: 'compaction-start', trigger: 'auto' }
    )
    vi.advanceTimersByTime(300_000)
    expect(service.isDeliveryStalled(workerSession.id, turnRef)).toBe(false)

    // Wrong turnRef returns false.
    expect(service.isDeliveryStalled(workerSession.id, 'other-turn')).toBe(false)
  })

  it('counts active ordinary and worker turns by workspaceId or canonical path while skipping coordinators', () => {
    const service = new AgentSessionRuntimeService()
    const realDir = mkdtempSync(join(tmpdir(), 'pa-ws-real-'))
    const linkParent = mkdtempSync(join(tmpdir(), 'pa-ws-link-'))
    const symlinkDir = join(linkParent, 'alias')
    symlinkSync(realDir, symlinkDir)
    const otherDir = mkdtempSync(join(tmpdir(), 'pa-ws-other-'))
    tempDirs.push(realDir, linkParent, otherDir)

    dbh.db
      .insert(agentWorkspaceTable)
      .values([
        { id: 'ws-target', name: 'Target', path: realDir, type: 'user', orderKey: 'b0' },
        { id: 'ws-alias', name: 'Alias', path: symlinkDir, type: 'user', orderKey: 'b1' },
        { id: 'ws-other', name: 'Other', path: otherDir, type: 'user', orderKey: 'b2' }
      ])
      .run()

    const ordinaryDirect = sessions.create({
      agentId: 'assistant',
      name: 'Ordinary Direct',
      workspace: { type: 'user', workspaceId: 'ws-target' }
    })
    const ordinaryViaSymlink = sessions.create({
      agentId: 'assistant',
      name: 'Ordinary Symlink',
      workspace: { type: 'user', workspaceId: 'ws-alias' }
    })
    const workerDirectId = 'worker-direct-1'
    sessions.createTx(
      dbh.db,
      workerDirectId,
      {
        agentId: 'assistant',
        name: 'Worker Direct',
        workspace: { type: 'user', workspaceId: 'ws-target' }
      },
      { type: 'conversation', purpose: 'worker' }
    )
    const workerDirect = sessions.getById(workerDirectId)
    const otherOrdinary = sessions.create({
      agentId: 'assistant',
      name: 'Other',
      workspace: { type: 'user', workspaceId: 'ws-other' }
    })
    pa.enableProject({ workspaceId: 'ws-target' })
    const coord = pa.ensureProjectCoordinator('ws-target')

    for (const s of [
      { id: ordinaryDirect.id, ref: 'r1', headless: false },
      { id: ordinaryViaSymlink.id, ref: 'r2', headless: false },
      { id: workerDirect.id, ref: 'r3', headless: true },
      { id: otherOrdinary.id, ref: 'r4', headless: false },
      { id: coord.mainSessionId, ref: 'r5', headless: false }
    ]) {
      const msg = messages.saveMessage({
        sessionId: s.id,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'hi' }] } }
      })
      service.beginTurn({
        sessionId: s.id,
        topicId: buildAgentSessionTopicId(s.id),
        agentId: 'assistant',
        agentType: 'pi-durable',
        modelId: 'provider::model',
        assistantMessageId: s.ref,
        userMessage: msg,
        headless: s.headless
      })
    }

    expect(service.activeWorkspaceTurnCounts('ws-target')).toEqual({ ordinary: 2, worker: 1 })
    expect(service.activeWorkspaceTurnCounts('ws-other')).toEqual({ ordinary: 1, worker: 0 })
    expect(service.activeWorkspaceTurnCounts('ws-missing')).toEqual({ ordinary: 0, worker: 0 })
  })

  it('steers a live headless delivery without mutating turn.taskIds and reports unsupported/not-running cleanly', async () => {
    const service = new AgentSessionRuntimeService()
    const wsDir = mkdtempSync(join(tmpdir(), 'pa-steer-'))
    tempDirs.push(wsDir)
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'WS1', path: wsDir, type: 'user', orderKey: 'b0' })
      .run()
    const workerSessionId = 'worker-steer-1'
    sessions.createTx(
      dbh.db,
      workerSessionId,
      { agentId: 'assistant', name: 'Worker', workspace: { type: 'user', workspaceId: 'ws-1' } },
      { type: 'conversation', purpose: 'worker' }
    )
    const workerSession = sessions.getById(workerSessionId)
    const deliveryMsg = messages.saveMessage({
      sessionId: workerSession.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Initial task' }] } }
    })
    // Mark as delivery in memory to represent a coordinated delivery turn.
    const deliveryWithEnvelope: AgentSessionMessageEntity = {
      ...deliveryMsg,
      delivery: {
        version: 1,
        coordinated: true,
        replyPolicy: 'completion',
        sender: { sessionId: 'coord', agentId: 'pa' },
        receiver: { sessionId: workerSession.id, agentId: 'assistant' },
        sourceMessageId: null,
        outcome: null,
        error: null,
        inReplyTo: null,
        status: 'delivering',
        turnRef: 'turn-live-1',
        statusAt: new Date().toISOString()
      }
    }

    const steerSubmit = vi.fn(async ({ inputId }: { inputId: string }) => ({
      status: 'acknowledged' as const,
      inputId,
      facts: ['accepted'] as const
    }))
    const entry = startHeadlessTurn(service, workerSession.id, 'turn-live-1', deliveryWithEnvelope, {
      contextId: 'ctx-worker',
      threadInput: {
        steer: {
          whenIdle: 'reject',
          submit: steerSubmit as unknown as NonNullable<AgentRuntimeConnection['threadInput']>['steer'] extends {
            submit: infer S
          }
            ? S
            : never
        }
      }
    })

    const res = await service.steerDelivery(workerSession.id, 'turn-live-1', 'Switch to YAML output')
    expect(res).toEqual({ steered: true })
    expect(steerSubmit).toHaveBeenCalledOnce()
    const callArg = steerSubmit.mock.calls[0][0] as {
      inputId: string
      message: AgentSessionMessageEntity
      systemReminder?: boolean
    }
    expect(callArg.systemReminder).toBe(true)
    expect(callArg.inputId).not.toBe(deliveryMsg.id)
    expect(callArg.message.data.parts).toEqual([{ type: 'text', text: 'Switch to YAML output' }])

    // Simulate runtime emitting steer-boundary for the injected steer inputId: turn.taskIds must stay intact.
    ;(service as unknown as { handleRuntimeEvent: (e: unknown, ev: AgentRuntimeEvent) => void }).handleRuntimeEvent(
      entry,
      { type: 'steer-boundary', inputIds: [callArg.inputId] }
    )
    const live = (
      service as unknown as { liveTurn: (e: unknown) => { taskIds: readonly string[] } | undefined }
    ).liveTurn(entry)
    expect(live?.taskIds).toEqual([deliveryMsg.id])

    // Mismatched turnRef returns not-running.
    expect(await service.steerDelivery(workerSession.id, 'wrong-turn', 'Hello')).toEqual({
      steered: false,
      reason: 'not-running'
    })

    // Missing steer capability returns unsupported.
    entry.runtimeState.connection = {
      kind: 'connected',
      connection: { contextId: 'ctx-worker' },
      target: {},
      occupancy: { background: false, stopping: false, compaction: false }
    }
    expect(await service.steerDelivery(workerSession.id, 'turn-live-1', 'Hello')).toEqual({
      steered: false,
      reason: 'unsupported'
    })
  })
})

describe('PA SOTA L2 coordinator facts, listWorkTargets, steerWork, and policyOverride', () => {
  const dbh = setupTestDatabase()
  let host: ReturnType<typeof seedCoordinatorTurn>
  let steerSpy: ReturnType<typeof vi.fn>
  let countsMap: Map<string, { ordinary: number; worker: number }>
  let stalledTurns: Set<string>

  beforeEach(() => {
    host = seedCoordinatorTurn(dbh.db)
    steerSpy = vi.fn(async () => ({ steered: true as const }))
    countsMap = new Map()
    stalledTurns = new Set()
    const existingRuntime = application.get('AgentSessionRuntimeService')
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      ...existingRuntime,
      steerDelivery: steerSpy,
      activeWorkspaceTurnCounts: (workspaceId: string) => countsMap.get(workspaceId) ?? { ordinary: 0, worker: 0 },
      isDeliveryStalled: (sessionId: string, turnRef: string) => stalledTurns.has(`${sessionId}:${turnRef}`)
    })
    dbh.db
      .insert(agentTable)
      .values({
        id: 'assistant',
        model: seedCoordinatorTargetModel(dbh.db),
        type: 'pi-durable',
        configuration: { builtin_role: 'assistant' },
        name: 'Cherry Assistant',
        instructions: '',
        orderKey: 'a2'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values([
        { id: 'ws-plain', name: 'Plain', path: '/tmp/ws-plain', type: 'user', orderKey: 'b0' },
        { id: 'ws-paused', name: 'Paused', path: '/tmp/ws-paused', type: 'user', orderKey: 'b1' },
        { id: 'ws-active-a', name: 'ActiveA', path: '/tmp/ws-active-a', type: 'user', orderKey: 'b2' },
        { id: 'ws-active-b', name: 'ActiveB', path: '/tmp/ws-active-b', type: 'user', orderKey: 'b3' }
      ])
      .run()
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
  })

  function finishWork(receipt: WorkReceipt) {
    const { sessionId, deliveryId } = receipt
    const reply = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Done' }] } }
    })
    messages.linkReply(sessionId, [deliveryId], reply.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, reply.id))
    const result = messages.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: deliveryId,
      assistantMessageId: reply.id,
      outcome: 'success'
    })
    return { result: result!, reply }
  }

  it('emits <active_work> on the first user input after context rotation and after compaction', async () => {
    const firstTurn = host.next('req-1', 'Start work')
    const openWork = await dispatchWork(firstTurn, { message: 'Open task' })
    const doneWork = await dispatchWork(firstTurn, { message: 'Done task' })
    finishWork(doneWork)

    // Normal next turn in the same context does NOT inject active_work.
    const normalTurn = host.next('req-2', 'Normal follow-up')
    expect(readCoordinatorFacts(host.sessionId, normalTurn.sourceRef).filter((f) => f.kind === 'active_work')).toEqual(
      []
    )

    // Simulate /clear context rotation by creating a second root context and inserting the first user input in it.
    dbh.db
      .insert(agentSessionContextTable)
      .values({
        id: 'native-context-rotated',
        sessionId: host.sessionId,
        runtimeKind: 'pi-durable',
        status: 'active',
        nativeThreadId: '4124',
        durableStoreId: 'native-store'
      })
      .run()
    insertAgentSessionMessages(dbh.db, [
      {
        id: 'post-clear-1',
        sessionId: host.sessionId,
        parentId: 'req-2-reply',
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'What is running?' }] },
        inputContextId: 'native-context-rotated',
        createdAt: Date.now() + 10
      },
      {
        id: 'post-clear-2',
        sessionId: host.sessionId,
        parentId: 'post-clear-1',
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Second turn after clear' }] },
        inputContextId: 'native-context-rotated',
        createdAt: Date.now() + 20
      }
    ])

    const rotatedFacts = readCoordinatorFacts(host.sessionId, 'post-clear-1')
    expect(rotatedFacts).toContainEqual({
      kind: 'active_work',
      workId: openWork.workRef,
      revision: openWork.revision,
      deliveryId: openWork.deliveryId,
      status: 'accepted'
    })
    // Completed work is excluded.
    expect(rotatedFacts.filter((f) => f.kind === 'active_work')).toHaveLength(1)
    // Second input in the rotated context does NOT re-inject active_work.
    expect(readCoordinatorFacts(host.sessionId, 'post-clear-2').filter((f) => f.kind === 'active_work')).toEqual([])

    // Post-compaction: an assistant message containing a completed data-compaction-anchor triggers active_work.
    insertAgentSessionMessages(dbh.db, [
      {
        id: 'compacted-assistant',
        sessionId: host.sessionId,
        parentId: 'post-clear-2',
        role: 'assistant',
        status: 'success',
        contextId: 'native-context-rotated',
        data: {
          parts: [
            { type: 'data-compaction-anchor', id: 'cmp-1', data: { status: 'done', phase: 'agent-session' } },
            { type: 'text', text: 'Summary' }
          ]
        },
        createdAt: Date.now() + 30
      },
      {
        id: 'post-compact-input',
        sessionId: host.sessionId,
        parentId: 'compacted-assistant',
        role: 'user',
        status: 'success',
        inputContextId: 'native-context-rotated',
        data: { parts: [{ type: 'text', text: 'Continue' }] },
        createdAt: Date.now() + 40
      }
    ])
    expect(readCoordinatorFacts(host.sessionId, 'post-compact-input')).toContainEqual({
      kind: 'active_work',
      workId: openWork.workRef,
      revision: openWork.revision,
      deliveryId: openWork.deliveryId,
      status: 'accepted'
    })
  })

  it('emits <sibling_result> for co-ready accepted sibling receipts sharing the same source request', async () => {
    const turn = host.next('batch-req', 'Run two tasks')
    const one = await dispatchWork(turn, { title: 'Task 1', message: 'First task' })
    const two = await dispatchWork(turn, { title: 'Task 2', message: 'Second task' })

    const { result: receipt1 } = finishWork(one)
    const { result: receipt2 } = finishWork(two)

    const factsFor1 = readCoordinatorFacts(host.sessionId, receipt1.id)
    expect(factsFor1).toContainEqual({
      kind: 'result',
      inputId: receipt1.id,
      deliveryId: one.deliveryId,
      workId: one.workRef,
      revision: one.revision,
      status: 'completed'
    })
    expect(factsFor1).toContainEqual({
      kind: 'sibling_result',
      workId: two.workRef,
      revision: two.revision,
      deliveryId: two.deliveryId,
      status: 'completed'
    })
    // Ensure receipt2 also sees receipt1 as co-ready sibling.
    expect(readCoordinatorFacts(host.sessionId, receipt2.id)).toContainEqual({
      kind: 'sibling_result',
      workId: one.workRef,
      revision: one.revision,
      deliveryId: one.deliveryId,
      status: 'completed'
    })
  })

  it('emits <active_workspace> for scoped project inputs and global active projects', () => {
    pa.enableProject({ workspaceId: 'ws-active-a' })
    const paused = pa.enableProject({ workspaceId: 'ws-paused' })
    pa.updateProject('ws-paused', { state: 'paused', expectedRevision: paused.revision })

    countsMap.set('ws-active-a', { ordinary: 1, worker: 2 })
    countsMap.set('ws-paused', { ordinary: 3, worker: 0 })

    // Global unscoped request lists active projects with turns > 0 and skips paused ones.
    const globalTurn = host.next('global-req', 'Status?')
    const globalFacts = readCoordinatorFacts(host.sessionId, globalTurn.sourceRef)
    expect(globalFacts).toContainEqual({
      kind: 'active_workspace',
      workspaceId: 'ws-active-a',
      ordinaryTurns: 1,
      workerTurns: 2
    })
    expect(globalFacts.some((f) => f.kind === 'active_workspace' && f.workspaceId === 'ws-paused')).toBe(false)

    // Scoped project request checks that specific project's workspace.
    const scopedTurn = host.next('scoped-req', 'Check project')
    publications.recordInputTx(dbh.db, scopedTurn.sessionId, scopedTurn.sourceRef, undefined, 'ws-active-a')
    expect(readCoordinatorFacts(host.sessionId, scopedTurn.sourceRef)).toContainEqual({
      kind: 'active_workspace',
      workspaceId: 'ws-active-a',
      ordinaryTurns: 1,
      workerTurns: 2
    })
  })

  it('sorts active projects first with has_instructions, active_turns, and stalled flags in listWorkTargets', async () => {
    const pPaused = pa.enableProject({ workspaceId: 'ws-paused' })
    pa.updateProject('ws-paused', { state: 'paused', expectedRevision: pPaused.revision })
    const pA = pa.enableProject({ workspaceId: 'ws-active-a' })
    pa.updateProject('ws-active-a', { instructions: 'Always run tests', expectedRevision: pA.revision })
    pa.enableProject({ workspaceId: 'ws-active-b' })

    countsMap.set('ws-active-a', { ordinary: 1, worker: 1 })
    const turn = host.next('list-req', 'Show targets')
    const work = await dispatchWork(turn, { message: 'Slow task', workspace_id: 'ws-active-a' })
    const reply = messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.linkReply(work.sessionId, [work.deliveryId], reply.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, work.sessionId, work.deliveryId, reply.id))
    stalledTurns.add(`${work.sessionId}:${reply.id}`)

    const { visible } = listWorkTargets(turn)
    expect(visible.workspaces.map((w) => w.workspace_id)).toEqual([
      'ws-active-a',
      'ws-active-b',
      'ws-plain',
      'ws-paused'
    ])
    expect(visible.workspaces[0]).toMatchObject({
      workspace_id: 'ws-active-a',
      project: 'active',
      has_instructions: true,
      active_turns: { ordinary: 1, worker: 1 }
    })
    expect(visible.workspaces[1]).toMatchObject({
      workspace_id: 'ws-active-b',
      project: 'active',
      has_instructions: false
    })
    expect(visible.workspaces[1]).not.toHaveProperty('active_turns')
    expect(visible.workspaces[2]).not.toHaveProperty('has_instructions')
    expect(visible.work[0]).toMatchObject({ delivery_id: work.deliveryId, stalled: true })
  })

  it('steers a live worker via steerWork and steer_work tool, and returns steered: false when not delivering', async () => {
    const turn = host.next('steer-req', 'Run report')
    const work = await dispatchWork(turn, { message: 'Draft report' })

    // Not started yet ('accepted') -> steered: false.
    expect(await steerWork(turn, work.deliveryId, 'Use bullet points')).toEqual({
      steered: false,
      delivery_id: work.deliveryId,
      reason: 'accepted'
    })
    expect(steerSpy).not.toHaveBeenCalled()

    // Claim into 'delivering' -> steerWork forwards to runtime.steerDelivery.
    const reply = messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.linkReply(work.sessionId, [work.deliveryId], reply.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, work.sessionId, work.deliveryId, reply.id))

    const tool = createCoordinatorTools().find((t) => t.name === 'steer_work')!
    expect(tool).toBeDefined()
    const toolRes = await tool.execute(
      turn,
      { input_id: turn.sourceRef, delivery_id: work.deliveryId, message: '  Focus on Q4  ' },
      new AbortController().signal
    )
    expect(toolRes.isError).toBeFalsy()
    expect(JSON.parse(toolRes.output)).toEqual({ steered: true, delivery_id: work.deliveryId })
    expect(steerSpy).toHaveBeenCalledWith(work.sessionId, reply.id, 'Focus on Q4')

    // Finish the work -> delivery is now 'consumed' -> steered: false.
    messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: { id: reply.id, role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Done' }] } }
    })
    messages.finalizeSessionDelivery({
      requestSessionId: work.sessionId,
      requestMessageId: work.deliveryId,
      assistantMessageId: reply.id,
      outcome: 'success'
    })
    expect(await steerWork(turn, work.deliveryId, 'Too late')).toEqual({
      steered: false,
      delivery_id: work.deliveryId,
      reason: 'consumed'
    })
  })

  it('resolves project policyOverride.permissionMode live at worker turn start without snapshotting onto the delivery envelope', async () => {
    const project = pa.enableProject({ workspaceId: 'ws-active-a' })
    const withAcceptEdits = pa.updateProject('ws-active-a', {
      expectedRevision: project.revision,
      policyOverride: { permissionMode: 'acceptEdits' }
    })

    const turn = host.next('override-req', 'Edit files')
    const piWork = await dispatchWork(turn, { message: 'Apply edits', workspace_id: 'ws-active-a' })
    const piDelivery = messages.getSessionMessage(piWork.sessionId, piWork.deliveryId)
    // Must not bake a stale static permissionModeOverride onto the queued delivery envelope.
    expect(piDelivery.delivery?.permissionModeOverride).toBeUndefined()

    const provider = new AgentChatContextProvider()
    const piValidated = await provider.validateDispatch({
      topicId: buildAgentSessionTopicId(piWork.sessionId),
      trigger: 'submit-message',
      userMessageParts: [],
      headless: true,
      agentDeliveryMessage: piDelivery
    })
    expect(piValidated.permissionModeOverride).toBe('acceptEdits')

    // Local runtime has empty permissionModes -> live resolution returns undefined.
    runtimeDriverRegistry.register({
      type: 'local',
      validateSession: async () => {},
      connect: async () => {
        throw new Error('Unexpected connect')
      }
    })
    dbh.db
      .insert(agentTable)
      .values({ id: 'local-agent', type: 'local', name: 'Local', instructions: '', orderKey: 'e1' })
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'native', executable: 'fixture' }).run()
    dbh.db
      .insert(agentProviderBindingTable)
      .values({ agentId: 'local-agent', providerId: 'native', enabled: true, model: { kind: 'native-default' } })
      .run()
    const localWork = await dispatchWork(turn, {
      message: 'Local edits',
      workspace_id: 'ws-active-a',
      target_agent_id: 'local-agent'
    })
    const localDelivery = messages.getSessionMessage(localWork.sessionId, localWork.deliveryId)
    expect(localDelivery.delivery?.permissionModeOverride).toBeUndefined()
    const localValidated = await provider.validateDispatch({
      topicId: buildAgentSessionTopicId(localWork.sessionId),
      trigger: 'submit-message',
      userMessageParts: [],
      headless: true,
      agentDeliveryMessage: localDelivery
    })
    expect(localValidated.permissionModeOverride).toBeUndefined()

    // Tightening policyOverride after dispatch takes effect immediately at worker turn start.
    const tightened = pa.updateProject('ws-active-a', {
      expectedRevision: withAcceptEdits.revision,
      policyOverride: { permissionMode: 'default' }
    })
    const tightenedValidated = await provider.validateDispatch({
      topicId: buildAgentSessionTopicId(piWork.sessionId),
      trigger: 'submit-message',
      userMessageParts: [],
      headless: true,
      agentDeliveryMessage: piDelivery
    })
    expect(tightenedValidated.permissionModeOverride).toBe('default')

    // Clearing policyOverride to null after dispatch clears the permission mode override at worker turn start.
    const cleared = pa.updateProject('ws-active-a', {
      expectedRevision: tightened.revision,
      policyOverride: null
    })
    const clearedValidated = await provider.validateDispatch({
      topicId: buildAgentSessionTopicId(piWork.sessionId),
      trigger: 'submit-message',
      userMessageParts: [],
      headless: true,
      agentDeliveryMessage: piDelivery
    })
    expect(clearedValidated.permissionModeOverride).toBeUndefined()

    // Pausing the project after dispatch rejects worker turn start with TARGET_UNAVAILABLE.
    pa.updateProject('ws-active-a', {
      expectedRevision: cleared.revision,
      state: 'paused'
    })
    expect(() =>
      resolveCoordinatedPermissionModeOverride(
        dbh.db,
        piDelivery,
        AGENT_RUNTIME_CAPABILITIES['pi-durable'].permissionModes
      )
    ).toThrow(AgentSessionDeliveryRoutingError)
    try {
      resolveCoordinatedPermissionModeOverride(
        dbh.db,
        piDelivery,
        AGENT_RUNTIME_CAPABILITIES['pi-durable'].permissionModes
      )
    } catch (error) {
      expect(error).toBeInstanceOf(AgentSessionDeliveryRoutingError)
      expect((error as AgentSessionDeliveryRoutingError).code).toBe('TARGET_UNAVAILABLE')
    }
    await expect(
      provider.validateDispatch({
        topicId: buildAgentSessionTopicId(piWork.sessionId),
        trigger: 'submit-message',
        userMessageParts: [],
        headless: true,
        agentDeliveryMessage: piDelivery
      })
    ).rejects.toThrow()
  })
})
