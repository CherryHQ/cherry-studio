import { McpServer } from '@modelcontextprotocol/server'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { clearSessionsUsingSubagentDelegationModelsTx } from '@data/services/modelDeletionEffects'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentSessionRuntimeDriver } from '@main/ai/runtime/types'
import { BaseService } from '@main/core/lifecycle/BaseService'

import { registerAgentCollaboration } from '../agentCollaboration'
import type { AutonomyToolsContext } from '../cherryAutonomyTools'
import { callBuiltinTool, toolText } from './builtinMcpClient'

describe('agent_delegate project and admission contract', () => {
  const dbh = setupTestDatabase()
  const getInteractionState = vi.fn()
  let context: AutonomyToolsContext

  function createServer() {
    const server = new McpServer({ name: 'workspace', version: '1.0.0' })
    registerAgentCollaboration(server, context)
    return server
  }

  async function delegate(args: Record<string, unknown> = {}) {
    return callBuiltinTool(createServer, 'agent_delegate', {
      target_agent_id: 'local-target',
      message: 'Inspect this project',
      ...args
    })
  }

  beforeEach(() => {
    BaseService.resetInstances()
    MockApplicationUtils.setService('AiStreamManager', { isWriteQuiesced: false })
    getInteractionState.mockReturnValue({ currentTurn: 'interactive', userResponse: 'stream' })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getInteractionState,
      getExecutionHead: () => undefined
    })
    const delivery = new AgentSessionDeliveryService()
    vi.spyOn(delivery, 'kick').mockImplementation(() => {})
    MockApplicationUtils.setService('AgentSessionDeliveryService', delivery)
    runtimeDriverRegistry.register(new LocalRuntimeDriver())
    dbh.db
      .insert(agentTable)
      .values([
        { id: 'caller', type: 'claude-code', name: 'Caller', instructions: '', orderKey: 'a' },
        {
          id: 'local-target',
          type: 'local',
          name: 'Codex',
          instructions: '',
          orderKey: 'b'
        },
        {
          id: 'disabled',
          type: 'local',
          name: 'Disabled',
          instructions: '',
          orderKey: 'c'
        }
      ])
      .run()
    dbh.db.transaction((tx) => {
      agentProviderService.setBindingTx(tx, 'local-target', { presetId: 'codex', enabled: true })
      agentProviderService.setBindingTx(tx, 'disabled', { presetId: 'opencode', enabled: false })
    })
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/delegate-caller-project')
    const session = agentSessionService.create({
      agentId: 'caller',
      name: 'Caller',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    context = {
      agentId: 'caller',
      sessionId: session.id,
      workspaceSource: { type: 'user', workspaceId: workspace.id },
      workspacePath: workspace.path,
      trustedNotifyChannels: [],
      allowAnyOwnedNotifyChannel: false
    }
    const other = agentWorkspaceService.findOrCreateByPath('/tmp/delegate-target-previous-project')
    agentSessionService.create({
      agentId: 'local-target',
      name: 'Previous',
      workspace: { type: 'user', workspaceId: other.id }
    })
  })

  afterEach(() => {
    BaseService.resetInstances()
    vi.restoreAllMocks()
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  it('discovers enabled local targets without claiming their CLI is ready or requiring a Cherry model', async () => {
    const result = await callBuiltinTool(createServer, 'agent_list', {})
    const { agents } = JSON.parse(toolText(result))
    expect(agents.map((agent: { id: string }) => agent.id)).toContain('local-target')
    expect(agents.map((agent: { id: string }) => agent.id)).not.toContain('disabled')
    expect(agents.find((agent: { id: string }) => agent.id === 'local-target')).toMatchObject({
      readiness: 'unchecked'
    })
    expect(agents.find((agent: { id: string }) => agent.id === 'local-target')).not.toHaveProperty('modelConfigured')
  })

  it('persists a dedicated task in the caller project with a durable completion request', async () => {
    const result = await delegate()
    expect(result.isError, toolText(result)).not.toBe(true)
    const receipt = JSON.parse(toolText(result))
    expect(agentSessionService.getById(receipt.sessionId)).toMatchObject({
      agentId: 'local-target',
      workspaceId: context.workspaceSource.type === 'user' ? context.workspaceSource.workspaceId : ''
    })
    expect(agentSessionMessageService.getSessionMessage(receipt.sessionId, receipt.requestId).delivery).toMatchObject({
      delegation: true,
      replyPolicy: 'completion',
      status: 'accepted',
      sender: { agentId: 'caller', sessionId: context.sessionId },
      receiver: { agentId: 'local-target', sessionId: receipt.sessionId }
    })
    const second = JSON.parse(toolText(await delegate()))
    expect(second.sessionId).not.toBe(receipt.sessionId)
    expect(second.requestId).not.toBe(receipt.requestId)
  })

  it('honors an explicit project and keeps ordinary cross-Agent session defaults', async () => {
    const selected = agentWorkspaceService.findOrCreateByPath('/tmp/delegate-explicit-project')
    const previous = agentWorkspaceService.findOrCreateByPath('/tmp/delegate-target-previous-project')
    const result = JSON.parse(toolText(await delegate({ workspace_id: selected.id })))
    expect(agentSessionService.getById(result.sessionId).workspaceId).toBe(selected.id)
    const ordinary = await callBuiltinTool(createServer, 'session_create', {
      target_agent_id: 'local-target',
      message: 'Continue'
    })
    const receipt = JSON.parse(toolText(ordinary))
    expect(agentSessionService.getById(receipt.sessionId).workspaceId).toBe(previous.id)
    expect(receipt.delivery).not.toHaveProperty('delegation')
  })

  it('rejects a missing project atomically instead of falling back or leaving an empty session', async () => {
    const before = dbh.db.select().from(agentSessionTable).all().length
    expect((await delegate({ workspace_id: 'deleted-project' })).isError).toBe(true)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(before)
  })

  it('rechecks enablement after discovery and refuses nonlocal targets', async () => {
    await callBuiltinTool(createServer, 'agent_list', {})
    dbh.db.transaction((tx) => agentProviderService.setBindingTx(tx, 'local-target', { enabled: false }))
    const before = dbh.db.select().from(agentSessionTable).all().length
    expect((await delegate()).isError).toBe(true)
    expect((await delegate({ target_agent_id: 'caller' })).isError).toBe(true)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(before)
  })

  it('does not delegate from headless work or without a user responder', async () => {
    const before = dbh.db.select().from(agentSessionTable).all().length
    for (const state of [
      { currentTurn: 'headless', userResponse: 'unavailable' },
      { currentTurn: 'interactive', userResponse: 'unavailable' }
    ]) {
      getInteractionState.mockReturnValue(state)
      expect((await delegate()).isError).toBe(true)
    }
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(before)
  })

  it('uses a fresh managed workspace when the caller has no user project', async () => {
    context.workspaceSource = { type: 'system' }
    const first = JSON.parse(toolText(await delegate()))
    const second = JSON.parse(toolText(await delegate()))
    expect(first.workspace.type).toBe('system')
    expect(second.workspace.type).toBe('system')
    expect(first.workspace.id).not.toBe(second.workspace.id)
  })

  it('binds session_create to the calling isolated session active environmentId', async () => {
    const parentWorkspaceId = context.workspaceSource.type === 'user' ? context.workspaceSource.workspaceId : ''
    const environment = dbh.db.transaction((tx) => {
      const env = agentWorkspaceEnvironmentService.createTx(tx, {
        workspaceId: parentWorkspaceId,
        path: '/tmp/delegate-caller-project-worktree',
        name: 'worktree',
        pluginId: 'builtin.vcs',
        provisionerId: 'worktree'
      })
      agentSessionService.setEnvironmentTx(tx, context.sessionId, env.id)
      return env
    })

    const created = await callBuiltinTool(createServer, 'session_create', {
      message: 'Continue in same worktree'
    })
    expect(created.isError, toolText(created)).not.toBe(true)
    const receipt = JSON.parse(toolText(created))
    const newSession = agentSessionService.getById(receipt.sessionId)
    expect(newSession.workspaceId).toBe(parentWorkspaceId)
    expect(newSession.environmentId).toBe(environment.id)
    expect(newSession.environment?.path).toBe('/tmp/delegate-caller-project-worktree')
  })

  it('links delegated subagent sessions via delegatedBySessionId with null ownerSessionId and hides them from sidebar lists', async () => {
    const receipt = JSON.parse(toolText(await delegate()))
    const row = dbh.db
      .select({
        ownerSessionId: agentSessionTable.ownerSessionId,
        delegatedBySessionId: agentSessionTable.delegatedBySessionId
      })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, receipt.sessionId))
      .get()
    expect(row?.ownerSessionId).toBeNull()
    expect(row?.delegatedBySessionId).toBe(context.sessionId)
    expect(() => agentSessionService.assertIndependentSession(receipt.sessionId)).not.toThrow()
    const sidebarIds = agentSessionService.listByCursor({}).items.map((session) => session.id)
    expect(sidebarIds).toContain(context.sessionId)
    expect(sidebarIds).not.toContain(receipt.sessionId)
    expect(agentSessionService.getLatestActive({ agentId: 'local-target' })?.id).not.toBe(receipt.sessionId)

    // Trashing or permanently deleting origin keeps the independent child session intact and clears delegatedBySessionId
    agentSessionService.deleteByIds([context.sessionId])
    expect(() => agentSessionService.getById(receipt.sessionId)).not.toThrow()
    agentSessionService.restore(context.sessionId)
    agentSessionService.deleteByIdsWithImpact([context.sessionId], { permanent: true, targetState: 'active' })
    const afterOriginDelete = dbh.db
      .select({
        delegatedBySessionId: agentSessionTable.delegatedBySessionId,
        isDelegatedSubagent: agentSessionTable.isDelegatedSubagent
      })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, receipt.sessionId))
      .get()
    expect(afterOriginDelete?.delegatedBySessionId).toBeNull()
    expect(afterOriginDelete?.isDelegatedSubagent).toBe(true)
    expect(() => agentSessionService.getById(receipt.sessionId)).not.toThrow()
    expect(agentSessionService.isDelegatedSubagentSession(receipt.sessionId)).toBe(true)
    expect(agentSessionService.listByCursor({}).items.map((item) => item.id)).not.toContain(receipt.sessionId)
    expect(agentSessionService.listAddressableByCursor({}).items.map((item) => item.sessionId)).not.toContain(
      receipt.sessionId
    )
    expect(agentSessionService.getLatestActive({ agentId: 'local-target' })?.id).not.toBe(receipt.sessionId)
    expect(agentSessionService.search({ q: 'Codex', limit: 20 }).map((item) => item.id)).not.toContain(
      receipt.sessionId
    )
    expect(
      agentSessionMessageService.search({ q: 'Inspect this project', limit: 20 }).items.map((item) => item.sessionId)
    ).not.toContain(receipt.sessionId)
    expect(
      agentSessionMessageService
        .search({ q: 'Inspect this project', sessionId: receipt.sessionId, limit: 20 })
        .items.map((item) => item.sessionId)
    ).toContain(receipt.sessionId)
    expect(
      agentSessionMessageService.searchRanked({ q: 'Inspect project', limit: 20 }).map((item) => item.sessionId)
    ).not.toContain(receipt.sessionId)
  })

  it('inherits isolated worktree environmentId, falls back to sole enabled member when defaultAgentId is disabled, and uses role title fallback', async () => {
    const parentWorkspaceId = context.workspaceSource.type === 'user' ? context.workspaceSource.workspaceId : ''
    const environment = dbh.db.transaction((tx) => {
      const env = agentWorkspaceEnvironmentService.createTx(tx, {
        workspaceId: parentWorkspaceId,
        path: '/tmp/delegate-caller-project-worktree',
        name: 'worktree',
        pluginId: 'builtin.vcs',
        provisionerId: 'worktree'
      })
      agentSessionService.setEnvironmentTx(tx, context.sessionId, env.id)
      return env
    })

    agentSessionService.update(context.sessionId, {
      subagentDelegation: {
        members: [{ agentId: 'disabled' }, { agentId: 'local-target', role: 'Worktree Security Auditor' }],
        defaultAgentId: 'disabled'
      }
    })

    const res = await callBuiltinTool(createServer, 'agent_delegate', {
      message: 'Audit isolated worktree changes'
    })
    expect(res.isError, toolText(res)).not.toBe(true)
    const receipt = JSON.parse(toolText(res))
    expect(receipt.agentId).toBe('local-target')
    const childSession = agentSessionService.getById(receipt.sessionId)
    expect(childSession.workspaceId).toBe(parentWorkspaceId)
    expect(childSession.environmentId).toBe(environment.id)
    expect(childSession.environment?.path).toBe('/tmp/delegate-caller-project-worktree')
    expect(childSession.name).toBe('Worktree Security Auditor')
  })

  it('cleans deleted Cherry model overrides from subagent_delegation and falls back to target default model when stale override is missing', async () => {
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      capabilities: ['agent-session'] as const,
      validateSession: () => {},
      connect: vi.fn()
    } as unknown as AgentSessionRuntimeDriver)

    dbh.db.insert(userProviderTable).values({ providerId: 'p1', name: 'P1', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values([
        {
          id: 'p1::default-m',
          providerId: 'p1',
          modelId: 'default-m',
          name: 'Default M',
          capabilities: [],
          supportsStreaming: true,
          orderKey: 'a0'
        },
        {
          id: 'p1::override-m',
          providerId: 'p1',
          modelId: 'override-m',
          name: 'Override M',
          capabilities: [],
          supportsStreaming: true,
          orderKey: 'a1'
        }
      ])
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'builtin-target',
        type: 'pi-durable',
        name: 'Builtin Target',
        model: 'p1::default-m',
        instructions: '',
        orderKey: 'd'
      })
      .run()

    agentSessionService.update(context.sessionId, {
      subagentDelegation: {
        members: [
          { agentId: 'local-target', localModel: { kind: 'cherry', modelId: 'p1::override-m' } },
          { agentId: 'builtin-target', model: 'p1::override-m' }
        ]
      }
    })

    const affected = dbh.db.transaction((tx) => {
      tx.delete(userModelTable).where(eq(userModelTable.id, 'p1::override-m')).run()
      return clearSessionsUsingSubagentDelegationModelsTx(tx, ['p1::override-m'])
    })
    expect(affected).toContain(context.sessionId)
    expect(agentSessionService.getSubagentDelegation(context.sessionId)).toEqual({
      members: [{ agentId: 'local-target' }, { agentId: 'builtin-target' }]
    })

    // Even if a stale unreferenced model ID remains in JSON before dispatch, delegation falls back to agent default model instead of failing FK.
    agentSessionService.update(context.sessionId, {
      subagentDelegation: {
        members: [{ agentId: 'builtin-target', model: 'p1::ghost-deleted' }]
      }
    })
    const delegated = await callBuiltinTool(createServer, 'agent_delegate', {
      target_agent_id: 'builtin-target',
      message: 'Run with fallback default model'
    })
    expect(delegated.isError, toolText(delegated)).not.toBe(true)
    const receipt = JSON.parse(toolText(delegated))
    // Stale override is omitted so SQLite FK succeeds and session inherits builtin-target's default model (null session override).
    expect(agentSessionService.getById(receipt.sessionId).model).toBeNull()
  })

  it('allows omitting target_agent_id when one enabled member is configured without defaultAgentId', async () => {
    agentSessionService.update(context.sessionId, {
      subagentDelegation: { members: [{ agentId: 'local-target' }] }
    })

    const res = await callBuiltinTool(createServer, 'agent_delegate', {
      message: 'Use sole configured target'
    })
    expect(res.isError, toolText(res)).not.toBe(true)
    expect(JSON.parse(toolText(res))).toMatchObject({ ok: true, agentId: 'local-target' })
  })

  it('forbids general session_create and session_send during automatic delegation delivery turns', async () => {
    getInteractionState.mockReturnValue({
      currentTurn: 'interactive',
      userResponse: 'stream',
      deliveryTurnKind: 'delegation-reply'
    })
    const createRes = await callBuiltinTool(createServer, 'session_create', { message: 'Should be blocked' })
    expect(createRes.isError).toBe(true)
    expect(JSON.parse(toolText(createRes))).toMatchObject({ ok: false, error: { code: 'SESSION_TOOL_FORBIDDEN' } })

    const sendRes = await callBuiltinTool(createServer, 'session_send', {
      target_session_id: context.sessionId,
      message: 'Should be blocked'
    })
    expect(sendRes.isError).toBe(true)
    expect(JSON.parse(toolText(sendRes))).toMatchObject({ ok: false, error: { code: 'SESSION_TOOL_FORBIDDEN' } })

    const replyDelegate = await delegate()
    expect(replyDelegate.isError, toolText(replyDelegate)).not.toBe(true)

    getInteractionState.mockReturnValue({
      currentTurn: 'interactive',
      userResponse: 'stream',
      deliveryTurnKind: 'delegation-approval-review'
    })
    const reviewDelegate = await delegate()
    expect(reviewDelegate.isError).toBe(true)
    expect(JSON.parse(toolText(reviewDelegate))).toMatchObject({ ok: false, error: { code: 'SESSION_TOOL_FORBIDDEN' } })
  })
})
