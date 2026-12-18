import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { AgentDelegationService } from '@main/ai/agentSession/AgentDelegationService'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { type AgentSessionRuntimeDriver } from '@main/ai/runtime/types'
import { BaseService, Emitter } from '@main/core/lifecycle'

import { LocalAgentMcpBridgeService } from '../LocalAgentMcpBridgeService'
import { acquireLocalAgentSubagentLease } from '../localAgentSubagentBridge'

describe('localAgentSubagentBridge', () => {
  const dbh = setupTestDatabase()
  let bridge: LocalAgentMcpBridgeService
  let delivery: AgentSessionDeliveryService
  let delegation: AgentDelegationService
  let terminal: Emitter<never>
  let idle: Emitter<never>
  let getInteractionState: ReturnType<typeof vi.fn>
  let callerSessionId: string
  let workspaceId: string
  let isReadOnly = false

  beforeEach(async () => {
    BaseService.resetInstances()
    isReadOnly = false
    terminal = new Emitter()
    idle = new Emitter()
    getInteractionState = vi.fn(() => ({ currentTurn: 'interactive', userResponse: 'stream' }))

    MockApplicationUtils.setService('AiStreamManager', {
      isWriteQuiesced: false,
      abortAndDrain: async (_topicId: string, _reason: string, callback: () => void) => callback()
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getInteractionState,
      getExecutionHead: () => undefined,
      getLiveAssistantMessageId: () => undefined,
      interruptTurn: vi.fn(),
      closeSession: vi.fn(),
      onTurnTerminal: terminal.event,
      onRuntimeIdle: idle.event,
      whenStartupRecoverySettles: () => Promise.resolve()
    })

    runtimeDriverRegistry.register(new LocalRuntimeDriver())
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      capabilities: ['agent-session'] as const,
      validateSession: () => {},
      connect: vi.fn()
    } as unknown as AgentSessionRuntimeDriver)

    dbh.db.insert(userProviderTable).values({ providerId: 'provider', name: 'Provider', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'provider::model',
        providerId: 'provider',
        modelId: 'model',
        name: 'Model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()

    dbh.db
      .insert(agentTable)
      .values([
        {
          id: 'primary-local',
          type: 'local',
          name: 'Primary Local',
          instructions: '',
          orderKey: 'a0'
        },
        { id: 'sub-local-enabled', type: 'local', name: 'Secondary Local', instructions: '', orderKey: 'a1' },
        { id: 'sub-local-disabled', type: 'local', name: 'Disabled Local', instructions: '', orderKey: 'a2' },
        {
          id: 'sub-builtin',
          type: 'pi-durable',
          name: 'Builtin Helper',
          model: 'provider::model',
          instructions: '',
          orderKey: 'a3'
        },
        { id: 'unlisted-local', type: 'local', name: 'Unlisted Local', instructions: '', orderKey: 'a4' }
      ])
      .run()

    dbh.db.transaction((tx) => {
      agentProviderService.setBindingTx(tx, 'primary-local', { presetId: 'codex', enabled: true })
      agentProviderService.setBindingTx(tx, 'sub-local-enabled', { presetId: 'antigravity-acp', enabled: true })
      agentProviderService.setBindingTx(tx, 'sub-local-disabled', { presetId: 'opencode', enabled: false })
      agentProviderService.setBindingTx(tx, 'unlisted-local', { presetId: 'claude', enabled: true })
    })

    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/subagent-bridge-workspace')
    workspaceId = workspace.id
    callerSessionId = agentSessionService.create({
      agentId: 'primary-local',
      name: 'Primary Session',
      workspace: { type: 'user', workspaceId }
    }).id
    agentSessionService.update(callerSessionId, {
      subagentDelegation: {
        members: [
          {
            agentId: 'sub-local-enabled',
            role: 'secondary local runner',
            localModel: { kind: 'cherry', modelId: 'provider::model' },
            reasoningEffort: 'high'
          },
          {
            agentId: 'sub-builtin',
            role: 'builtin helper',
            model: 'provider::model',
            reasoningEffort: 'medium'
          },
          { agentId: 'sub-local-disabled' },
          { agentId: 'primary-local' }
        ],
        defaultAgentId: 'sub-local-enabled'
      }
    })

    delivery = new AgentSessionDeliveryService()
    vi.spyOn(delivery, 'kick').mockImplementation(() => {})
    MockApplicationUtils.setService('AgentSessionDeliveryService', delivery)

    delegation = new AgentDelegationService()
    MockApplicationUtils.setService('AgentDelegationService', delegation)

    bridge = new LocalAgentMcpBridgeService()
    await bridge._doInit()
    MockApplicationUtils.setService('LocalAgentMcpBridgeService', bridge)
  })

  afterEach(async () => {
    await bridge?._doStop()
    terminal.dispose()
    idle.dispose()
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
  })

  async function connectClient(url: string, token: string) {
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
    await client.connect(transport)
    return {
      client,
      close: async () => {
        await client.close().catch(() => {})
        await transport.close().catch(() => {})
      }
    }
  }

  it('never issues a subagent lease for headless sessions', async () => {
    const lease = await acquireLocalAgentSubagentLease({
      sessionId: callerSessionId,
      agentId: 'primary-local',
      headless: true,
      signal: new AbortController().signal
    })
    expect(lease).toBeUndefined()
  })

  it('lists only enabled configured subagents, supports local & builtin delegation, and cancels cleanly', async () => {
    const lease = await acquireLocalAgentSubagentLease({
      sessionId: callerSessionId,
      agentId: 'primary-local',
      headless: false,
      signal: new AbortController().signal,
      isReadOnly: () => isReadOnly
    })
    expect(lease).toBeDefined()
    const conn = await connectClient(lease!.url, lease!.token)
    try {
      const listRes = await conn.client.callTool({ name: 'agent_list', arguments: {} })
      const listed = JSON.parse((listRes.content as Array<{ text: string }>)[0].text)
      expect(listed.agents).toEqual([
        expect.objectContaining({ id: 'sub-local-enabled', role: 'secondary local runner', isDefault: true }),
        expect.objectContaining({ id: 'sub-builtin', role: 'builtin helper', isDefault: false })
      ])

      // Default target fallback when target_agent_id is omitted
      const defaultRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { message: 'Run secondary local check', title: 'Check' }
      })
      expect(defaultRes.isError).not.toBe(true)
      const defaultReceipt = JSON.parse((defaultRes.content as Array<{ text: string }>)[0].text)
      expect(defaultReceipt).toMatchObject({
        ok: true,
        agentId: 'sub-local-enabled',
        originSessionId: callerSessionId
      })
      expect(agentSessionService.getById(defaultReceipt.sessionId).workspaceId).toBe(workspaceId)
      expect(agentSessionService.getLocalModel(defaultReceipt.sessionId)).toEqual({
        kind: 'cherry',
        modelId: 'provider::model'
      })
      expect(
        agentSessionMessageService.getSessionMessage(defaultReceipt.sessionId, defaultReceipt.requestId).delivery
      ).toMatchObject({
        delegation: true,
        replyPolicy: 'completion',
        reasoningEffort: 'high',
        sender: { agentId: 'primary-local', sessionId: callerSessionId },
        receiver: { agentId: 'sub-local-enabled', sessionId: defaultReceipt.sessionId }
      })

      // Built-in agent target works when explicitly configured and inherits model + reasoning effort
      const builtinRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { target_agent_id: 'sub-builtin', message: 'Summarize notes' }
      })
      expect(builtinRes.isError).not.toBe(true)
      const builtinReceipt = JSON.parse((builtinRes.content as Array<{ text: string }>)[0].text)
      expect(builtinReceipt.agentId).toBe('sub-builtin')
      expect(agentSessionService.getById(builtinReceipt.sessionId).model).toBe('provider::model')
      expect(
        agentSessionMessageService.getSessionMessage(builtinReceipt.sessionId, builtinReceipt.requestId).delivery
      ).toMatchObject({ reasoningEffort: 'medium' })

      // Child subagent sessions never receive a subagent MCP lease (no recursion)
      expect(
        await acquireLocalAgentSubagentLease({
          sessionId: defaultReceipt.sessionId,
          agentId: 'sub-local-enabled',
          headless: false,
          signal: new AbortController().signal
        })
      ).toBeUndefined()

      // Rejects unlisted or self targets
      const unlistedRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { target_agent_id: 'unlisted-local', message: 'Should fail' }
      })
      expect(unlistedRes.isError).toBe(true)

      const selfRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { target_agent_id: 'primary-local', message: 'Loop' }
      })
      expect(selfRes.isError).toBe(true)

      // Rejects plan/read-only mode
      isReadOnly = true
      const readOnlyRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { message: 'Blocked in plan mode' }
      })
      expect(readOnlyRes.isError).toBe(true)
      isReadOnly = false

      // Rejects headless/non-interactive turns (e.g. during completion wakeup)
      getInteractionState.mockReturnValue({ currentTurn: 'headless', userResponse: 'unavailable' })
      const headlessRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { message: 'No second hop' }
      })
      expect(headlessRes.isError).toBe(true)

      // Cancel works on interactive turn
      getInteractionState.mockReturnValue({ currentTurn: 'interactive', userResponse: 'stream' })
      const cancelRes = await conn.client.callTool({
        name: 'delegation_cancel',
        arguments: { request_id: defaultReceipt.requestId }
      })
      expect(cancelRes.isError).not.toBe(true)
      expect(
        agentSessionMessageService.getSessionMessage(defaultReceipt.sessionId, defaultReceipt.requestId).delivery
      ).toMatchObject({ status: 'failed', error: { code: 'CANCELLED' } })
    } finally {
      await conn.close()
      await lease!.dispose()
    }
  })

  it('re-validates target enablement after lease creation', async () => {
    const lease = await acquireLocalAgentSubagentLease({
      sessionId: callerSessionId,
      agentId: 'primary-local',
      headless: false,
      signal: new AbortController().signal
    })
    const conn = await connectClient(lease!.url, lease!.token)
    try {
      dbh.db.transaction((tx) => agentProviderService.setBindingTx(tx, 'sub-local-enabled', { enabled: false }))
      const beforeCount = dbh.db.select().from(agentSessionTable).all().length
      const res = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { target_agent_id: 'sub-local-enabled', message: 'Disabled now' }
      })
      expect(res.isError).toBe(true)
      expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(beforeCount)
    } finally {
      await conn.close()
      await lease!.dispose()
    }
  })

  it('enforces MAX_CONSECUTIVE_DELEGATION_ROUNDS per user turn across rework cycles', async () => {
    const countSpy = vi.spyOn(agentSessionMessageService, 'countConsecutiveDelegationReplies')
    const lease = await acquireLocalAgentSubagentLease({
      sessionId: callerSessionId,
      agentId: 'primary-local',
      headless: false,
      signal: new AbortController().signal
    })
    const conn = await connectClient(lease!.url, lease!.token)
    try {
      countSpy.mockReturnValueOnce(4)
      const allowedRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { target_agent_id: 'sub-local-enabled', message: 'Rework round 5' }
      })
      expect(allowedRes.isError).not.toBe(true)

      countSpy.mockReturnValueOnce(5)
      const limitedRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { target_agent_id: 'sub-local-enabled', message: 'Exceeds max rounds' }
      })
      expect(limitedRes.isError).toBe(true)
      expect(JSON.parse((limitedRes.content as Array<{ text: string }>)[0].text)).toMatchObject({
        ok: false,
        error: { code: 'DELEGATION_ROUND_LIMIT' }
      })
    } finally {
      countSpy.mockRestore()
      await conn.close()
      await lease!.dispose()
    }
  })

  it('routes delegation_respond_approval calls to AgentDelegationService.arbitrate', async () => {
    const arbitrateSpy = vi.spyOn(delegation, 'arbitrate').mockReturnValueOnce({ ok: true, decision: 'approved' })
    const lease = await acquireLocalAgentSubagentLease({
      sessionId: callerSessionId,
      agentId: 'primary-local',
      headless: false,
      signal: new AbortController().signal
    })
    const conn = await connectClient(lease!.url, lease!.token)
    try {
      const res = await conn.client.callTool({
        name: 'delegation_respond_approval',
        arguments: { request_id: 'req-1', approval_id: 'app-1', decision: 'approve', reason: 'safe' }
      })
      expect(res.isError).not.toBe(true)
      expect(arbitrateSpy).toHaveBeenCalledWith(callerSessionId, 'req-1', 'app-1', 'approve', 'safe')
      expect(JSON.parse((res.content as Array<{ text: string }>)[0].text)).toEqual({
        ok: true,
        decision: 'approved'
      })
    } finally {
      arbitrateSpy.mockRestore()
      await conn.close()
      await lease!.dispose()
    }
  })

  it('auto-selects sole configured subagent when target_agent_id is omitted without default, but requires target when multiple exist', async () => {
    agentSessionService.update(callerSessionId, {
      subagentDelegation: {
        members: [{ agentId: 'sub-local-enabled' }]
      }
    })
    const lease = await acquireLocalAgentSubagentLease({
      sessionId: callerSessionId,
      agentId: 'primary-local',
      headless: false,
      signal: new AbortController().signal
    })
    const conn = await connectClient(lease!.url, lease!.token)
    try {
      const soleRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { message: 'Single member auto route' }
      })
      expect(soleRes.isError).not.toBe(true)
      const soleReceipt = JSON.parse((soleRes.content as Array<{ text: string }>)[0].text)
      expect(soleReceipt).toMatchObject({ ok: true, agentId: 'sub-local-enabled' })

      agentSessionService.update(callerSessionId, {
        subagentDelegation: {
          members: [{ agentId: 'sub-local-enabled' }, { agentId: 'sub-builtin' }]
        }
      })
      const multiRes = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { message: 'Ambiguous multi member route' }
      })
      expect(multiRes.isError).toBe(true)
      expect(JSON.parse((multiRes.content as Array<{ text: string }>)[0].text)).toMatchObject({
        ok: false,
        error: { code: 'TARGET_REQUIRED' }
      })
    } finally {
      await conn.close()
      await lease!.dispose()
    }
  })

  it('scopes delegation tools by deliveryTurnKind across approval review and completion reply turns', async () => {
    const arbitrateSpy = vi.spyOn(delegation, 'arbitrate').mockReturnValueOnce({ ok: true, decision: 'approved' })
    const lease = await acquireLocalAgentSubagentLease({
      sessionId: callerSessionId,
      agentId: 'primary-local',
      headless: false,
      signal: new AbortController().signal
    })
    const conn = await connectClient(lease!.url, lease!.token)
    try {
      getInteractionState.mockReturnValue({
        currentTurn: 'interactive',
        userResponse: 'stream',
        deliveryTurnKind: 'delegation-approval-review'
      })
      const forbiddenDelegate = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { target_agent_id: 'sub-local-enabled', message: 'Should fail during review' }
      })
      expect(forbiddenDelegate.isError).toBe(true)
      expect(JSON.parse((forbiddenDelegate.content as Array<{ text: string }>)[0].text)).toMatchObject({
        ok: false,
        error: { code: 'SESSION_TOOL_FORBIDDEN' }
      })

      const allowedReview = await conn.client.callTool({
        name: 'delegation_respond_approval',
        arguments: { request_id: 'req-1', approval_id: 'app-1', decision: 'approve' }
      })
      expect(allowedReview.isError).not.toBe(true)

      getInteractionState.mockReturnValue({
        currentTurn: 'interactive',
        userResponse: 'stream',
        deliveryTurnKind: 'delegation-reply'
      })
      const allowedReplyDelegate = await conn.client.callTool({
        name: 'agent_delegate',
        arguments: { target_agent_id: 'sub-local-enabled', message: 'Follow-up rework' }
      })
      expect(allowedReplyDelegate.isError).not.toBe(true)
    } finally {
      arbitrateSpy.mockRestore()
      await conn.close()
      await lease!.dispose()
    }
  })
})
