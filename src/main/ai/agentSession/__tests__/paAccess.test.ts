import { insertAgentSessionMessages, seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { callKeyOf, install, type GateHandlers } from '@cherrystudio/agent-behavior'
import { createFakeHarness, createScriptedHost } from '@cherrystudio/agent-behavior/testing'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { agentTable } from '@data/db/schemas/agent'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import type { DbType } from '@data/db/types'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { createPiInteractionPorts } from '@main/ai/runtime/piDurable/piBehaviorHost'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentSessionDeliveryEnvelope } from '@shared/ai/agentSessionDelivery'
import { ErrorCode } from '@shared/data/api/errors'

import { coordinateProject } from '../coordinatorAssignments'
import { dispatchWork } from '../coordinatorDispatch'
import {
  assertCoordinatorReceipt,
  assertSessionAccess,
  createTrustedTurn,
  readCoordinatorFacts,
  resolveWorkerApprovalRoute
} from '../paAccess'

const requestId = 'worker-request'
const sourceId = 'worker-answer'
const callPermission = { getMode: () => 'default' }

describe('PA Main access', () => {
  const dbh = setupTestDatabase()
  let db: DbType
  let activeTurn: { sessionId: string; contextId: string; turnRef: string; headless: boolean } | undefined
  beforeEach(() => {
    db = dbh.db
    activeTurn = undefined
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getLiveAssistantMessageId(sessionId: string) {
        return activeTurn?.sessionId === sessionId ? activeTurn.turnRef : undefined
      },
      inspect(sessionId: string) {
        if (activeTurn?.sessionId === sessionId) return { status: 'active', assistantMessageId: activeTurn.turnRef }
        return undefined
      },
      getInteractionState(sessionId: string, contextId: string) {
        return {
          currentTurn:
            activeTurn?.sessionId === sessionId && activeTurn.contextId === contextId
              ? activeTurn.headless
                ? 'headless'
                : 'interactive'
              : 'none'
        }
      }
    })
  })
  afterEach(() => MockApplicationUtils.resetServices())

  function seedRequest() {
    const binding = personalAssistantService.ensureGlobal()
    db.insert(agentTable)
      .values({ id: 'worker-agent', type: 'pi-durable', name: 'Worker Agent', instructions: '', orderKey: 'a1' })
      .run()
    const worker = agentSessionService.create({
      agentId: 'worker-agent',
      name: 'Worker',
      workspace: { type: 'system' }
    })
    db.update(agentSessionTable).set({ purpose: 'worker' }).where(eq(agentSessionTable.id, worker.id)).run()
    const anchor = 'dispatch-anchor'
    insertAgentSessionMessages(db, {
      id: anchor,
      sessionId: binding.mainSessionId,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Work source' }] }
    })
    const envelope: AgentSessionDeliveryEnvelope = {
      version: 1,
      sender: { sessionId: binding.mainSessionId, agentId: binding.agentId },
      receiver: { sessionId: worker.id, agentId: 'worker-agent' },
      replyPolicy: 'completion',
      sourceMessageId: null,
      outcome: null,
      error: null,
      statusAt: new Date(0).toISOString()
    }
    insertAgentSessionMessages(db, {
      id: requestId,
      sessionId: worker.id,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'private work' }], deliveryReplyAnchor: anchor },
      delivery: envelope,
      deliveryStatus: 'accepted',
      deliverySenderSessionId: binding.mainSessionId
    })
    return { binding, worker, envelope }
  }

  function completeRequest(outcome: 'success' | 'failed' | 'interrupted' = 'success') {
    const fixture = seedRequest()
    const { worker } = fixture
    insertAgentSessionMessages(db, {
      sessionId: worker.id,
      id: sourceId,
      parentId: requestId,
      role: 'assistant',
      status: outcome === 'success' ? 'success' : outcome === 'failed' ? 'error' : 'paused',
      data: { parts: [{ type: 'text', text: 'private result body' }] }
    })
    agentSessionMessageService.linkReply(worker.id, [requestId], sourceId)
    db.transaction((tx) => agentSessionMessageService.claimSessionDeliveryTx(tx, worker.id, requestId, sourceId))
    const receipt = agentSessionMessageService.finalizeSessionDelivery({
      requestSessionId: worker.id,
      requestMessageId: requestId,
      assistantMessageId: sourceId,
      outcome
    })!
    return { ...fixture, receipt }
  }

  function setEnvelope(id: string, change: Partial<AgentSessionDeliveryEnvelope>) {
    const message = db
      .select({ envelope: agentSessionMessageTable.delivery })
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, id))
      .get()!
    db.update(agentSessionMessageTable)
      .set({ delivery: { ...message.envelope!, ...change } })
      .where(eq(agentSessionMessageTable.id, id))
      .run()
  }

  function expectRejected(sessionId: string, inputId: string) {
    expect(readCoordinatorFacts(sessionId, inputId)).toEqual([])
    expect(() => assertCoordinatorReceipt(sessionId, inputId)).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )
  }

  it.each([
    ['success', 'completed'],
    ['failed', 'failed'],
    ['interrupted', 'cancelled']
  ] as const)('admits a committed %s worker result and extracts its original reference', (outcome, status) => {
    const { binding, worker, receipt } = completeRequest(outcome)
    expect(() => assertCoordinatorReceipt(binding.mainSessionId, receipt.id)).not.toThrow()
    expect(readCoordinatorFacts(binding.mainSessionId, receipt.id)).toEqual([
      { kind: 'result', inputId: receipt.id, deliveryId: requestId, status }
    ])
    expectRejected(worker.id, receipt.id)
    expectRejected(binding.mainSessionId, requestId)
  })

  it('admits a failure produced before the worker starts a reply', () => {
    const { binding, worker } = seedRequest()
    const receipt = agentSessionMessageService.failSessionDelivery(
      agentSessionMessageService.getSessionMessage(worker.id, requestId),
      { code: 'TARGET_UNAVAILABLE', message: 'Worker could not start' }
    )!
    expect(() => assertCoordinatorReceipt(binding.mainSessionId, receipt.id)).not.toThrow()
    expect(readCoordinatorFacts(binding.mainSessionId, receipt.id)).toEqual([
      { kind: 'result', inputId: receipt.id, deliveryId: requestId, status: 'failed' }
    ])
  })

  it.each([
    'original still accepted',
    'original unauthorized sender',
    'original receiver mismatch',
    'original requests no completion',
    'completion claims event permissions',
    'original has a forged event source',
    'outcome disagrees with original',
    'linked worker reply is unfinished',
    'linked worker reply belongs to a different turn',
    'receipt has no original request reference',
    'receipt is on a branch unrelated to dispatch',
    'worker is archived',
    'worker agent was deleted',
    'worker is an ordinary session'
  ] as const)('rejects a purported completion when %s', (fault) => {
    const { binding, worker, receipt, envelope } = completeRequest()
    switch (fault) {
      case 'original still accepted':
        db.update(agentSessionMessageTable)
          .set({ deliveryStatus: 'accepted' })
          .where(eq(agentSessionMessageTable.id, requestId))
          .run()
        break
      case 'original unauthorized sender':
        setEnvelope(requestId, { sender: { ...envelope.sender, sessionId: worker.id } })
        db.update(agentSessionMessageTable)
          .set({ deliverySenderSessionId: worker.id })
          .where(eq(agentSessionMessageTable.id, requestId))
          .run()
        break
      case 'original receiver mismatch':
        setEnvelope(requestId, { receiver: { ...envelope.receiver, agentId: 'other-agent' } })
        break
      case 'original requests no completion':
        setEnvelope(requestId, { replyPolicy: 'none' })
        break
      case 'completion claims event permissions':
        setEnvelope(receipt.id, { autoApproveHeadlessTools: true, wakeupKind: 'mcp-events' })
        break
      case 'original has a forged event source':
        setEnvelope(requestId, { wakeupKind: 'mcp-events' })
        break
      case 'outcome disagrees with original':
        setEnvelope(receipt.id, { outcome: 'failed' })
        break
      case 'linked worker reply is unfinished':
        db.update(agentSessionMessageTable)
          .set({ status: 'pending' })
          .where(eq(agentSessionMessageTable.id, sourceId))
          .run()
        break
      case 'linked worker reply belongs to a different turn':
        insertAgentSessionMessages(db, {
          id: 'other-reply',
          sessionId: worker.id,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Unrelated worker result' }] }
        })
        setEnvelope(receipt.id, { sourceMessageId: 'other-reply' })
        break
      case 'receipt has no original request reference':
        db.update(agentSessionMessageTable)
          .set({ deliveryInReplyTo: null })
          .where(eq(agentSessionMessageTable.id, receipt.id))
          .run()
        break
      case 'receipt is on a branch unrelated to dispatch':
        db.update(agentSessionMessageTable)
          .set({ parentId: seedSessionRoot(db, binding.mainSessionId) })
          .where(eq(agentSessionMessageTable.id, receipt.id))
          .run()
        break
      case 'worker is archived':
        db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, worker.id)).run()
        break
      case 'worker agent was deleted':
        db.update(agentTable).set({ deletedAt: 1 }).where(eq(agentTable.id, envelope.receiver.agentId)).run()
        break
      case 'worker is an ordinary session':
        db.update(agentSessionTable).set({ purpose: 'ordinary' }).where(eq(agentSessionTable.id, worker.id)).run()
        break
    }
    expectRejected(binding.mainSessionId, receipt.id)
  })

  it('reads a claimed receipt for the prompt and refuses to claim it again in the write transaction', () => {
    const { binding, receipt } = completeRequest()
    const { mainSessionId } = binding
    insertAgentSessionMessages(db, {
      sessionId: mainSessionId,
      id: 'main-reply',
      parentId: receipt.id,
      role: 'assistant',
      status: 'pending',
      data: { parts: [] }
    })
    agentSessionMessageService.linkReply(mainSessionId, [receipt.id], 'main-reply')
    db.transaction((tx) => {
      assertCoordinatorReceipt(mainSessionId, receipt.id, tx)
      agentSessionMessageService.claimSessionDeliveryTx(tx, mainSessionId, receipt.id, 'main-reply')
      expect(() => assertCoordinatorReceipt(mainSessionId, receipt.id, tx)).toThrow(
        expect.objectContaining({ code: ErrorCode.NOT_FOUND })
      )
    })
    expect(readCoordinatorFacts(mainSessionId, receipt.id)).toEqual([
      { kind: 'result', inputId: receipt.id, deliveryId: requestId, status: 'completed' }
    ])
    expect(() => assertCoordinatorReceipt(mainSessionId, receipt.id)).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )
  })

  it('keeps the original worker outcome when the coordinator successfully consumes its historical result', () => {
    const { binding, receipt, worker } = completeRequest('failed')
    const { mainSessionId } = binding
    insertAgentSessionMessages(db, {
      sessionId: mainSessionId,
      id: 'main-reply',
      parentId: receipt.id,
      role: 'assistant',
      status: 'success',
      data: { parts: [] }
    })
    agentSessionMessageService.linkReply(mainSessionId, [receipt.id], 'main-reply')
    db.transaction((tx) =>
      agentSessionMessageService.claimSessionDeliveryTx(tx, mainSessionId, receipt.id, 'main-reply')
    )
    agentSessionMessageService.finalizeSessionDelivery({
      requestSessionId: mainSessionId,
      requestMessageId: receipt.id,
      assistantMessageId: 'main-reply',
      outcome: 'success'
    })
    expect(readCoordinatorFacts(mainSessionId, receipt.id)).toEqual([
      { kind: 'result', inputId: receipt.id, deliveryId: requestId, status: 'failed' }
    ])
    expect(() => assertCoordinatorReceipt(mainSessionId, receipt.id)).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )
    db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, worker.id)).run()
    expect(readCoordinatorFacts(mainSessionId, receipt.id)).toEqual([])
  })

  it('refuses a completion if the global binding was archived after initial validation', () => {
    const { binding, receipt } = completeRequest()
    expect(() => assertCoordinatorReceipt(binding.mainSessionId, receipt.id)).not.toThrow()
    db.transaction((tx) => {
      tx.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, binding.mainSessionId)).run()
      expect(() => assertCoordinatorReceipt(binding.mainSessionId, receipt.id, tx)).toThrow()
    })
    expect(readCoordinatorFacts(binding.mainSessionId, receipt.id)).toEqual([])
  })

  function seedNativeTurn(sessionId: string, agentId: string, sourceRef: string, headless: boolean) {
    const contextId = 'pi-context'
    const nativeRoot = '4123'
    const turnRef = 'live-reply'
    db.insert(agentDurableStoreTable).values({ id: 'access-store', fileName: 'access.sqlite', state: 'bound' }).run()
    db.insert(agentSessionContextTable)
      .values({
        id: contextId,
        sessionId,
        runtimeKind: 'pi-durable',
        status: 'active',
        nativeThreadId: nativeRoot,
        durableStoreId: 'access-store'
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
    activeTurn = { sessionId, contextId, turnRef, headless }
    return { ...activeTurn, agentId, nativeRoot, sourceRef, permission: callPermission }
  }

  async function claimWorker(scope: 'ordinary' | 'project' | 'delegated') {
    const runtime = application.get('AgentSessionRuntimeService')
    onTestFinished(() => runtimeDriverRegistry.clearForTest())
    const global = seedCoordinatorTurn(db)
    db.insert(agentTable)
      .values({
        id: 'writer',
        type: 'pi-durable',
        name: 'Report Writer',
        instructions: '',
        orderKey: 'a2',
        configuration: { builtin_role: 'assistant' }
      })
      .run()
    const workspaceId = 'reports'
    db.insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Reports', path: '/tmp/reports', type: 'user', orderKey: 'b1' })
      .run()
    personalAssistantService.enableProject({ workspaceId })
    const project = seedCoordinatorTurn(db, workspaceId)
    const owner = scope === 'project' ? project : global
    const origin = owner.next(
      'report-request',
      'Write the report',
      scope === 'ordinary'
        ? undefined
        : (sessionId, inputId) => assistantPublicationService.recordInputTx(db, sessionId, inputId)
    )
    const assignment =
      scope === 'delegated'
        ? await coordinateProject(origin, {
            project: workspaceId,
            acceptance: 'A finished report',
            message: 'Write the report'
          })
        : undefined
    const sender = assignment ? project.receive(assignment.deliveryId) : origin
    const ordinary =
      scope === 'ordinary'
        ? agentSessionService.create({
            agentId: 'writer',
            name: 'Selected conversation',
            workspace: { type: 'system' }
          })
        : undefined
    const { sessionId, deliveryId, workRef } = await dispatchWork(sender, {
      message: 'Write the report',
      title: 'Weekly report',
      target_session_id: ordinary?.id
    })
    if (assignment) {
      db.update(agentSessionMessageTable)
        .set({ status: 'success' })
        .where(eq(agentSessionMessageTable.id, sender.turnRef))
        .run()
      agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: sender.sessionId,
        requestMessageId: assignment.deliveryId,
        assistantMessageId: sender.turnRef,
        outcome: 'success'
      })
    }
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    const live = seedNativeTurn(sessionId, 'writer', deliveryId, true)
    expect(resolveWorkerApprovalRoute(live)).toBeUndefined()
    db.transaction((tx) => agentSessionMessageService.claimSessionDeliveryTx(tx, sessionId, deliveryId, live.turnRef))
    expect(resolveWorkerApprovalRoute(live)).toEqual({
      ownerSessionId: owner.sessionId,
      rootDeliveryId: assignment?.deliveryId ?? deliveryId,
      deliveryId,
      source: { workTitle: 'Weekly report', agentName: 'Report Writer' }
    })
    expect(resolveWorkerApprovalRoute({ ...live, nativeRoot: 'wrong-root' })).toBeUndefined()
    expect(resolveWorkerApprovalRoute({ ...live, turnRef: 'stale-turn' })).toBeUndefined()
    return { live, origin, workspaceId, workRef: assignment?.workRef ?? workRef }
  }

  async function approvalGate(live: ReturnType<typeof seedNativeTurn>) {
    const emit = vi.fn()
    const interactions = createPiInteractionPorts({
      input: { agentId: live.agentId, sessionId: live.sessionId, modelId: 'test::model' },
      root: () => runtimeId<'thread'>(live.nativeRoot),
      contextId: live.contextId,
      approval: {
        sessionId: live.sessionId,
        workspacePath: '/tmp/reports',
        agentDataPath: '/tmp/data',
        additionalReadOnlyRoots: [],
        getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
        getPermissionMode: () => 'default',
        isDisabled: (name) => name === 'disabled',
        autoApprovedTools: new Set(['safe']),
        approvalRequiredTools: new Set(['bash']),
        nonBypassableApprovalTools: new Set(),
        delegationTools: new Set()
      },
      toolCallIdentity: async () => ({ toolCallId: 'worker-bash' }),
      emit
    })
    const host = createScriptedHost({
      settings: {
        goalDefaults: { maxGoalRounds: 1, maxGoalRoundsCeiling: 50, blockedAfter: 3 },
        autonomy: 'auto',
        permissionMode: 'default',
        attendance: resolveWorkerApprovalRoute(live) ? 'stream' : 'unavailable',
        maxBackground: 4,
        offloadThreshold: 20000
      }
    })
    let gate: GateHandlers
    const fake = createFakeHarness({
      install: (ports) =>
        install(
          {
            ...ports,
            lifecycle: { register: () => {} },
            toolGate: {
              register: (handlers) => {
                gate = handlers
              }
            }
          },
          { ...host, ...interactions }
        )
    })
    const thread = await fake.createThread()
    const attempt = (id: string, tool = 'bash') =>
      fake.withCall(thread, (ports) =>
        gate.before(
          {
            thread,
            key: callKeyOf(id),
            tool,
            args: { command: 'printf private-input', run_in_background: true },
            nested: false,
            signal: new AbortController().signal
          },
          { goalRound: false, callWindow: [], plan: undefined },
          ports
        )
      )
    return { attempt, emit }
  }

  it.each(['project', 'delegated'] as const)(
    'shows one unavailable approval on the originating %s work card',
    async (scope) => {
      const { live, workspaceId, workRef } = await claimWorker(scope)
      const project = scope === 'project' ? workspaceId : undefined
      const card = () => assistantPublicationService.work(workRef, project)
      if (project) personalAssistantService.updateProject(project, { expectedRevision: 1, state: 'paused' })
      const { attempt, emit } = await approvalGate(live)
      expect(card().status).toBe('running')
      const notify = vi.spyOn(assistantPublicationService, 'notify')
      onTestFinished(() => notify.mockRestore())
      expect((await attempt('safe-call', 'safe')).block).toBeUndefined()
      expect((await attempt('disabled-call', 'disabled')).block).toBeTruthy()
      expect(card().status).toBe('running')
      expect((await attempt('call-1')).block).toBeTruthy()
      expect(card()).toMatchObject({ status: 'blocked', blocker: 'approval' })
      expect((await attempt('call-2')).block).toBeTruthy()
      expect(emit).not.toHaveBeenCalled()
      expect(notify).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(card())).not.toContain('private-input')
      const runtime = application.get('AgentSessionRuntimeService')
      MockApplicationUtils.setService('AgentSessionRuntimeService', {
        ...runtime,
        pendingWorkInteraction: () => 'approval'
      })
      expect(card().blocker).toBe('awaiting_approval')
      MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
      db.update(agentSessionMessageTable)
        .set({ status: project ? 'paused' : 'success' })
        .where(eq(agentSessionMessageTable.id, live.turnRef))
        .run()
      agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: live.sessionId,
        requestMessageId: live.sourceRef,
        assistantMessageId: live.turnRef,
        outcome: project ? 'interrupted' : 'success'
      })
      if (project) {
        expect(card().status).toBe('cancelled')
      } else {
        expect(card()).toMatchObject({ status: 'blocked', blocker: 'approval' })
        db.update(agentSessionTable)
          .set({ deletedAt: Date.now() })
          .where(eq(agentSessionTable.id, live.sessionId))
          .run()
        expect(card().status).toBe('running')
      }
    }
  )

  it('withdraws worker approvals when the ordinary target is archived', async () => {
    const { live } = await claimWorker('ordinary')
    db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, live.sessionId)).run()
    expect(resolveWorkerApprovalRoute(live)).toBeUndefined()
  })

  it('withdraws a pending worker call if archiving the session races a more permissive mode during identity lookup', async () => {
    const { live } = await claimWorker('ordinary')
    const thread = runtimeId<'thread'>(live.nativeRoot)
    const key = callKeyOf('worker-call')
    let mode: 'default' | 'acceptEdits' = 'default'
    const { approvals } = createPiInteractionPorts({
      input: { agentId: live.agentId, sessionId: live.sessionId, modelId: 'test::model' },
      root: () => thread,
      contextId: live.contextId,
      approval: {
        sessionId: live.sessionId,
        workspacePath: '/tmp/reports',
        agentDataPath: '/tmp/data',
        additionalReadOnlyRoots: [],
        getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
        getPermissionMode: () => mode,
        isDisabled: () => false,
        autoApprovedTools: new Set(),
        approvalRequiredTools: new Set(),
        nonBypassableApprovalTools: new Set(),
        delegationTools: new Set()
      },
      toolCallIdentity: async () => {
        db.update(agentSessionTable)
          .set({ deletedAt: Date.now() })
          .where(eq(agentSessionTable.id, live.sessionId))
          .run()
        mode = 'acceptEdits'
        return { toolCallId: 'worker-write' }
      },
      emit: () => {}
    })
    const result = await approvals.ask(
      {
        call: { thread, key },
        tool: { callId: 'worker-write', callKey: key, name: 'write', args: { path: 'report.md', content: 'draft' } },
        presentation: 'stream'
      },
      new AbortController().signal
    )
    expect(result.kind).toBe('unavailable')
  })

  it('routes a project worker to its project only while the project is active', async () => {
    const { live, workspaceId } = await claimWorker('project')
    personalAssistantService.updateProject(workspaceId, { expectedRevision: 1, state: 'paused' })
    expect(resolveWorkerApprovalRoute(live)).toBeUndefined()
  })

  it('routes a project child back to the original global user input and excludes scheduled origins', async () => {
    const { live, origin } = await claimWorker('delegated')
    db.update(agentSessionMessageTable)
      .set({ data: { managedScheduleRunId: 'scheduled' } })
      .where(eq(agentSessionMessageTable.id, origin.sourceRef))
      .run()
    expect(resolveWorkerApprovalRoute(live)).toBeUndefined()
    const { attempt, emit } = await approvalGate(live)
    expect((await attempt('scheduled-call')).block).toBeTruthy()
    expect(emit).not.toHaveBeenCalled()
    expect(agentSessionMessageService.getSessionMessage(live.sessionId, live.sourceRef).delivery).not.toHaveProperty(
      'approvalUnavailable'
    )
  })

  it('binds foreground PA authority to the active native root, original input and live reply', () => {
    const { binding } = seedRequest()
    insertAgentSessionMessages(db, {
      sessionId: binding.mainSessionId,
      id: 'user-input',
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'User request' }] }
    })
    const live = seedNativeTurn(binding.mainSessionId, binding.agentId, 'user-input', false)
    expect(createTrustedTurn(live)?.permission).toBe(callPermission)
    expect(createTrustedTurn({ ...live, nativeRoot: 'other-native-thread' })).toBeUndefined()
    expect(createTrustedTurn({ ...live, contextId: 'other-product-context' })).toBeUndefined()
    expect(createTrustedTurn({ ...live, sourceRef: requestId })).toBeUndefined()
    expect(createTrustedTurn({ ...live, headless: true })).toBeUndefined()
    activeTurn = undefined
    expect(createTrustedTurn(live)).toBeUndefined()

    activeTurn = live
    db.update(agentSessionMessageTable)
      .set({ status: 'success' })
      .where(eq(agentSessionMessageTable.id, live.turnRef))
      .run()
    expect(createTrustedTurn(live)).toBeUndefined()
  })

  it('keeps worker delivery access and binds an in-flight worker turn only to its claimed request', () => {
    const { worker } = seedRequest()
    const access = { kind: 'authorized-delivery', deliveryId: requestId } as const
    const live = seedNativeTurn(worker.id, 'worker-agent', requestId, true)
    expect(() => assertSessionAccess(worker.id, access)).not.toThrow()
    expect(createTrustedTurn(live)).toBeUndefined()
    db.transaction((tx) => agentSessionMessageService.claimSessionDeliveryTx(tx, worker.id, requestId, live.turnRef))
    expect(() => assertSessionAccess(worker.id, { ...access, turnRef: live.turnRef })).not.toThrow()
    expect(createTrustedTurn(live)?.permission).toBe(callPermission)
    expect(resolveWorkerApprovalRoute(live)).toBeUndefined()
    expect(createTrustedTurn({ ...live, headless: false })).toBeUndefined()
    setEnvelope(requestId, { wakeupKind: 'mcp-events', autoApproveHeadlessTools: true })
    expect(createTrustedTurn(live)).toBeUndefined()
  })

  it('binds headless PA authority to the current coordinator turn consuming a validated receipt', () => {
    const { binding, worker, receipt } = completeRequest()
    const live = seedNativeTurn(binding.mainSessionId, binding.agentId, receipt.id, true)
    expect(createTrustedTurn(live)).toBeUndefined()
    db.transaction((tx) =>
      agentSessionMessageService.claimSessionDeliveryTx(tx, binding.mainSessionId, receipt.id, live.turnRef)
    )
    expect(createTrustedTurn(live)?.permission).toBe(callPermission)
    expect(createTrustedTurn({ ...live, headless: false })).toBeUndefined()
    db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, worker.id)).run()
    expect(createTrustedTurn(live)).toBeUndefined()
  })
})
