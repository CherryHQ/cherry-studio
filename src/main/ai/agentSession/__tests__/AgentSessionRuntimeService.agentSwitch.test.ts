import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type {
  AgentRuntimeCommand,
  AgentRuntimeConnectInput,
  AgentRuntimeConnection,
  AgentRuntimeEvent
} from '@main/ai/runtime/types'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY } from '@shared/ai/agentSessionContextUsage'
import { AGENT_SESSION_COST_CACHE_KEY } from '@shared/ai/agentSessionCost'
import { AGENT_SESSION_GOAL_CACHE_KEY } from '@shared/ai/agentSessionGoal'
import { AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY } from '@shared/ai/agentSessionRuntimeControls'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ErrorCode } from '@shared/data/api/errors'
import { AsyncEventQueue } from '@shared/utils/async'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { bindLocalContext, localContext, resolveLocalLaunch } from '../localContext'
import { bindNativeInput, prepareNativeSubmission } from '../nativeSubmission'

interface RecordedTurn {
  agentType: string
  connectInput: AgentRuntimeConnectInput
  command: AgentRuntimeCommand
  contextId: string
  nativeThreadId: string
}

describe('AgentSessionRuntimeService agent switching and cross-runtime handoff', () => {
  const dbh = setupTestDatabase()
  let service: AgentSessionRuntimeService
  let warmCloseMock: ReturnType<typeof vi.fn>
  let hasQueuedItemsMock: ReturnType<typeof vi.fn>
  let broadcastMock: ReturnType<typeof vi.fn>
  let closedConnections: string[]
  let recordedTurns: RecordedTurn[]
  let activeConnectInputs: AgentRuntimeConnectInput[]
  let sessionId: string

  beforeEach(() => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
    MockMainCacheServiceUtils.resetMocks()

    sessionId = randomUUID()
    closedConnections = []
    recordedTurns = []
    activeConnectInputs = []
    warmCloseMock = vi.fn().mockResolvedValue(undefined)
    hasQueuedItemsMock = vi.fn().mockReturnValue(false)
    broadcastMock = vi.fn()

    MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', {
      close: warmCloseMock,
      prewarmAgentSession: vi.fn().mockResolvedValue(undefined)
    })
    MockApplicationUtils.setService('ComposerFollowupQueueService', {
      hasQueuedItemsForSession: hasQueuedItemsMock
    })
    MockApplicationUtils.setService('IpcApiService', {
      broadcast: broadcastMock,
      send: vi.fn()
    })
    MockApplicationUtils.setService('AiStreamManager', {
      getInteractionWindow: () => undefined,
      broadcastTopicError: vi.fn(),
      terminateHeldTopicStream: vi.fn(),
      abort: vi.fn()
    })

    dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'test::model',
        providerId: 'test',
        modelId: 'model',
        name: 'Model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'Workspace', path: '/tmp/switch-ws', type: 'user', orderKey: 'a0' })
      .run()

    const agents = [
      { id: 'agent-durable', type: 'pi-durable', name: 'Durable', model: 'test::model', orderKey: 'a0' },
      { id: 'agent-claude', type: 'claude-code', name: 'Claude', model: 'test::model', orderKey: 'a1' },
      { id: 'agent-local-codex', type: 'local', name: 'Codex', model: null, orderKey: 'a2' },
      { id: 'agent-local-opencode', type: 'local', name: 'OpenCode', model: null, orderKey: 'a3' },
      { id: 'agent-local-disabled', type: 'local', name: 'Disabled', model: null, orderKey: 'a4' }
    ] as const
    for (const agent of agents) {
      dbh.db
        .insert(agentTable)
        .values({ ...agent, instructions: '' })
        .run()
    }

    agentProviderService.setBindingTx(dbh.db, 'agent-local-codex', { enabled: true, presetId: 'codex' })
    agentProviderService.setBindingTx(dbh.db, 'agent-local-opencode', { enabled: true, presetId: 'opencode' })
    agentProviderService.setBindingTx(dbh.db, 'agent-local-disabled', { enabled: false, presetId: 'codex' })

    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'agent-durable', workspaceId: 'ws-1', name: 'Switch Session', orderKey: 'a0' })
      .run()

    service = new AgentSessionRuntimeService()
    registerSimulatedDrivers()
  })

  afterEach(async () => {
    await service.closeSession(sessionId)
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
    MockMainCacheServiceUtils.resetMocks()
  })

  function registerSimulatedDrivers() {
    const createConnection = (
      agentType: 'pi-durable' | 'claude-code',
      connectInput: AgentRuntimeConnectInput
    ): AgentRuntimeConnection => {
      activeConnectInputs.push(connectInput)
      const context =
        agentType === 'pi-durable'
          ? prepareDurableBranch(connectInput.sessionId, connectInput.branchHead)
          : prepareClaudeBranch(
              connectInput.sessionId,
              '/tmp/claude-config',
              connectInput.resumeToken ?? connectInput.nativeSessionId,
              connectInput.branchHead,
              true
            )
      const nativeThreadId = context.nativeThreadId ?? `${agentType}-thread-${randomUUID().slice(0, 8)}`
      if (!context.nativeThreadId) {
        contexts.bindContext(context.id, nativeThreadId)
      }

      const queue = new AsyncEventQueue<AgentRuntimeEvent>()
      return {
        contextId: context.id,
        retainWhileIdle: true,
        events: queue,
        reconcile: async () => 'current',
        send: async (command) => {
          prepareNativeSubmission(connectInput.sessionId, command.message.id, context.id, {
            text: 'submitted',
            parts: command.message.data.parts
          })
          contexts.confirmNativeAdmission(context.id)
          recordedTurns.push({ agentType, connectInput, command, contextId: context.id, nativeThreadId })
          queue.push({ type: 'resume-token', token: nativeThreadId })
          queue.push({ type: 'turn-complete', finishReason: 'stop' })
        },
        close: async () => {
          closedConnections.push(`${agentType}:${context.id}`)
          queue.close()
        }
      }
    }

    for (const type of ['pi-durable', 'claude-code'] as const) {
      runtimeDriverRegistry.register({
        type,
        validateSession: () => {},
        commands: type === 'claude-code' ? () => ({ liveCatalog: 'query' }) : undefined,
        connect: async (input) => createConnection(type, input)
      })
    }

    runtimeDriverRegistry.register({
      type: 'local',
      validateSession: () => {},
      connect: async (input) => {
        activeConnectInputs.push(input)
        const launch = resolveLocalLaunch(input.sessionId, input.agentId, input.branchHead)
        if (!launch) throw new Error('Local launch unavailable')
        let target = launch.target
        let boundContext = target.kind === 'resume' ? target.context : undefined
        let nativeThreadId = boundContext?.nativeThreadId ?? `local-thread-${randomUUID().slice(0, 8)}`
        const queue = new AsyncEventQueue<AgentRuntimeEvent>()
        return {
          get contextId() {
            return boundContext?.id
          },
          retainWhileIdle: true,
          events: queue,
          reconcile: async () => 'current',
          claimLocalContext: (anchorMessageId) => {
            if (boundContext) return true
            const claimed = localContext(
              input.sessionId,
              input.agentId,
              anchorMessageId,
              target,
              launch.config.browserControl,
              nativeThreadId
            )
            if (!claimed) return false
            boundContext = claimed.nativeThreadId ? claimed : bindLocalContext(claimed.id, nativeThreadId)
            nativeThreadId = boundContext.nativeThreadId!
            target = { ...target, kind: 'resume', context: boundContext }
            return true
          },
          send: async (command) => {
            if (!boundContext) throw new Error('Local context must be claimed before send')
            bindNativeInput(input.sessionId, boundContext.id, command.message)
            contexts.confirmNativeAdmission(boundContext.id)
            recordedTurns.push({
              agentType: 'local',
              connectInput: input,
              command,
              contextId: boundContext.id,
              nativeThreadId
            })
            queue.push({ type: 'resume-token', token: nativeThreadId })
            queue.push({ type: 'turn-complete', finishReason: 'stop' })
          },
          close: async () => {
            closedConnections.push(`local:${boundContext?.id ?? 'unclaimed'}`)
            queue.close()
          }
        }
      }
    })
  }

  async function runTurn(text: string) {
    const session = agentSessionService.getById(sessionId)
    const agent = dbh.db.select().from(agentTable).where(eq(agentTable.id, session.agentId!)).get()!
    const userMessage = messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
    })
    const assistantMessage = messages.saveMessage({
      sessionId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })

    const handle = service.beginTurn({
      sessionId,
      topicId: buildAgentSessionTopicId(sessionId),
      agentId: agent.id,
      agentType: agent.type,
      modelId: agent.type === 'local' ? `runtime:${agent.id}` : 'test::model',
      assistantMessageId: assistantMessage.id,
      userMessage
    })
    const source = service.openTurnStream({
      sessionId,
      turnId: handle.turnId,
      signal: handle.abortController.signal
    })
    if (source.kind !== 'messages') throw new Error('Expected messages stream source')
    const result = await pipeMessageStream(
      source,
      handle.abortController.signal,
      { id: assistantMessage.id, role: 'assistant' },
      () => {},
      () => {},
      () => {}
    )
    if (result.threw) throw new Error('Turn failed unexpectedly')
    for (const listener of handle.listeners) {
      await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
    }
    const turn = recordedTurns.at(-1)!
    application.get('DbService').withWriteTx((tx) => {
      messages.stampMessageContextTx(tx, sessionId, [userMessage.id, assistantMessage.id], turn.contextId)
    })
    return { userMessage, assistantMessage, turn }
  }

  function sessionContexts() {
    return dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, sessionId)).all()
  }

  it('rejects switching while busy with an active turn, pending approval, queued followups, or unsettled DB work', async () => {
    const userMsg = messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Working' }] } }
    })
    const replyMsg = messages.saveMessage({
      sessionId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const handle = service.beginTurn({
      sessionId,
      topicId: buildAgentSessionTopicId(sessionId),
      agentId: 'agent-durable',
      agentType: 'pi-durable',
      modelId: 'test::model',
      assistantMessageId: replyMsg.id,
      userMessage: userMsg
    })

    await expect(service.switchSessionAgent(sessionId, { agentId: 'agent-claude' })).rejects.toMatchObject({
      code: ErrorCode.RESOURCE_LOCKED
    })
    expect(agentSessionService.getById(sessionId).agentId).toBe('agent-durable')

    service.markTurnTerminal(sessionId, 'success', handle.turnId)
    dbh.db
      .update(agentSessionMessageTable)
      .set({ status: 'success' })
      .where(eq(agentSessionMessageTable.id, replyMsg.id))
      .run()

    const approvalController = new AbortController()
    toolApprovalRegistry.register({
      sessionId,
      approvalId: 'approval-1',
      toolCallId: 'tool-1',
      toolName: 'bash',
      originalInput: {},
      signal: approvalController.signal,
      resolve: () => {}
    })
    await expect(service.switchSessionAgent(sessionId, { agentId: 'agent-claude' })).rejects.toMatchObject({
      code: ErrorCode.RESOURCE_LOCKED
    })
    expect(agentSessionService.getById(sessionId).agentId).toBe('agent-durable')
    approvalController.abort()

    hasQueuedItemsMock.mockReturnValueOnce(true)
    await expect(service.switchSessionAgent(sessionId, { agentId: 'agent-claude' })).rejects.toMatchObject({
      code: ErrorCode.RESOURCE_LOCKED
    })
    expect(agentSessionService.getById(sessionId).agentId).toBe('agent-durable')

    const pendingMsg = messages.saveMessage({
      sessionId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    await expect(service.switchSessionAgent(sessionId, { agentId: 'agent-claude' })).rejects.toMatchObject({
      code: ErrorCode.RESOURCE_LOCKED
    })
    expect(agentSessionService.getById(sessionId).agentId).toBe('agent-durable')
    dbh.db
      .update(agentSessionMessageTable)
      .set({ status: 'success' })
      .where(eq(agentSessionMessageTable.id, pendingMsg.id))
      .run()
  })

  it('pre-validates invalid target agents before closing an idle runtime connection', async () => {
    await runTurn('Keep me connected')
    expect(closedConnections).toEqual([])

    await expect(service.switchSessionAgent(sessionId, { agentId: 'missing-agent' })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    await expect(service.switchSessionAgent(sessionId, { agentId: 'agent-local-disabled' })).rejects.toMatchObject({
      code: ErrorCode.INVALID_OPERATION
    })

    expect(closedConnections).toEqual([])
    expect(agentSessionService.getById(sessionId).agentId).toBe('agent-durable')
  })

  it('closes the idle connection, clears runtime caches, and commits the new agent', async () => {
    await runTurn('Warm connection')
    const cache = application.get('CacheService')
    cache.setShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId), [
      { name: 'compact', description: 'Compact', argumentHint: '' }
    ])
    cache.setShared(AGENT_SESSION_GOAL_CACHE_KEY(sessionId), {
      contextId: 'ctx',
      status: { goal: 'Ship it', armed: false }
    } as never)
    cache.setShared(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(sessionId), { canCompact: true } as never)
    cache.setShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId), {
      modelId: 'test::model',
      result: { status: 'unknown' }
    } as never)
    cache.setShared(AGENT_SESSION_COST_CACHE_KEY(sessionId), { totalCostUsd: 1.5 } as never)

    const updated = await service.switchSessionAgent(sessionId, { agentId: 'agent-claude' })

    expect(updated.agentId).toBe('agent-claude')
    expect(closedConnections).toHaveLength(1)
    expect(warmCloseMock).toHaveBeenCalledWith(sessionId)
    expect(cache.getShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId))).toBeUndefined()
    expect(cache.getShared(AGENT_SESSION_GOAL_CACHE_KEY(sessionId))).toBeUndefined()
    expect(cache.getShared(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(sessionId))).toBeUndefined()
    expect(cache.getShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId))).toBeUndefined()
    expect(cache.getShared(AGENT_SESSION_COST_CACHE_KEY(sessionId))).toBeUndefined()
    expect(broadcastMock).toHaveBeenCalledWith('ai.local_agents.session_updated', {
      sessionId,
      info: null
    })
  })

  it('hands off history across pi-durable -> claude-code -> pi-durable without leaking foreign tokens', async () => {
    const durable1 = await runTurn('Remember apple')
    expect(durable1.turn.command.context).toBeUndefined()
    const durableCtx1 = contexts.context(durable1.turn.contextId)

    await service.switchSessionAgent(sessionId, { agentId: 'agent-claude' })

    const claude1 = await runTurn('Now remember banana')
    expect(claude1.turn.connectInput.resumeToken).toBeUndefined()
    expect(claude1.turn.connectInput.nativeSessionId).toBeUndefined()
    expect(claude1.turn.contextId).not.toBe(durableCtx1.id)
    expect(contexts.context(claude1.turn.contextId)).toMatchObject({
      runtimeKind: 'claude-code',
      status: 'active',
      handoffStatus: 'delivered'
    })
    expect(JSON.stringify(claude1.turn.command.context)).toContain('Remember apple')

    const claude2 = await runTurn('Followup on claude')
    expect(claude2.turn.contextId).toBe(claude1.turn.contextId)
    expect(claude2.turn.command.context).toBeUndefined()

    await service.switchSessionAgent(sessionId, { agentId: 'agent-durable' })

    const durable2 = await runTurn('Back to durable')
    expect(durable2.turn.connectInput.resumeToken).toBeUndefined()
    expect(durable2.turn.contextId).not.toBe(durableCtx1.id)
    expect(durable2.turn.contextId).not.toBe(claude1.turn.contextId)
    expect(contexts.context(durable2.turn.contextId)).toMatchObject({
      runtimeKind: 'pi-durable',
      status: 'active',
      handoffStatus: 'delivered'
    })
    const handoffText = JSON.stringify(durable2.turn.command.context)
    expect(handoffText).toContain('Remember apple')
    expect(handoffText).toContain('Now remember banana')
    expect(handoffText).toContain('Followup on claude')

    const durable3 = await runTurn('Second turn on new durable')
    expect(durable3.turn.contextId).toBe(durable2.turn.contextId)
    expect(durable3.turn.command.context).toBeUndefined()
    expect(sessionContexts()).toHaveLength(3)
  })

  it('hands off history across pi-durable -> local (Codex) -> local (OpenCode)', async () => {
    await runTurn('Durable seed')

    await service.switchSessionAgent(sessionId, { agentId: 'agent-local-codex' })
    const codex1 = await runTurn('Codex handoff turn')
    expect(codex1.turn.connectInput.resumeToken).toBeUndefined()
    expect(codex1.turn.connectInput.nativeSessionId).toBeUndefined()
    expect(contexts.context(codex1.turn.contextId)).toMatchObject({
      runtimeKind: 'local',
      status: 'active',
      handoffStatus: 'delivered'
    })
    expect(JSON.stringify(codex1.turn.command.context)).toContain('Durable seed')
    const codex2 = await runTurn('Codex native followup')
    expect(codex2.turn.contextId).toBe(codex1.turn.contextId)
    expect(codex2.turn.command.context).toBeUndefined()

    await service.switchSessionAgent(sessionId, { agentId: 'agent-local-opencode' })
    const opencode1 = await runTurn('OpenCode handoff turn')
    expect(opencode1.turn.connectInput.resumeToken).toBeUndefined()
    expect(opencode1.turn.connectInput.nativeSessionId).toBeUndefined()
    expect(opencode1.turn.contextId).not.toBe(codex1.turn.contextId)
    expect(contexts.context(opencode1.turn.contextId)).toMatchObject({
      runtimeKind: 'local',
      status: 'active',
      handoffStatus: 'delivered'
    })
    expect(JSON.stringify(opencode1.turn.command.context)).toContain('Codex handoff turn')
    const opencode2 = await runTurn('OpenCode native followup')
    expect(opencode2.turn.contextId).toBe(opencode1.turn.contextId)
    expect(opencode2.turn.command.context).toBeUndefined()
    expect(sessionContexts()).toHaveLength(3)
  })

  it('creates zero stray contexts on A -> B -> A without sending in B and resumes A natively', async () => {
    const durable1 = await runTurn('Original durable turn')
    const initialContexts = sessionContexts().map((row) => row.id)
    expect(initialContexts).toHaveLength(1)

    await service.switchSessionAgent(sessionId, { agentId: 'agent-claude' })
    await service.refreshSessionCommands(sessionId)
    expect(sessionContexts().map((row) => row.id)).toEqual(initialContexts)

    await service.switchSessionAgent(sessionId, { agentId: 'agent-durable' })
    expect(sessionContexts().map((row) => row.id)).toEqual(initialContexts)

    const durable2 = await runTurn('Resumed durable turn')
    expect(durable2.turn.contextId).toBe(durable1.turn.contextId)
    expect(durable2.turn.connectInput.resumeToken).toBe(durable1.turn.nativeThreadId)
    expect(durable2.turn.command.context).toBeUndefined()
    expect(sessionContexts().map((row) => row.id)).toEqual(initialContexts)
  })
})
