import { McpServer } from '@modelcontextprotocol/server'
import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionMessageHandlers } from '@data/api/handlers/agentSessionMessages'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { dispatchWork } from '@main/ai/agentSession/coordinatorDispatch'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BaseService } from '@main/core/lifecycle/BaseService'

import { registerAutonomyTools, type AutonomyToolsContext } from '../cherryAutonomyTools'
import { callBuiltinTool, toolText } from './builtinMcpClient'

describe('agent_delegate project and admission contract', () => {
  const dbh = setupTestDatabase()
  const getInteractionState = vi.fn()
  let context: AutonomyToolsContext

  function createServer() {
    const server = new McpServer({ name: 'cherry-tools', version: '1.0.0' })
    registerAutonomyTools(server, context)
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

  it.each(['failure', 'trash and restore', 'retained session'] as const)(
    'hides managed requests and results from ordinary delivery queries after %s',
    async (operation) => {
      runtimeDriverRegistry.register({
        type: 'claude-code',
        validateSession: async () => {},
        connect: async () => {
          throw new Error('unused')
        }
      })
      const host = seedCoordinatorTurn(dbh.db)
      pa.setLinkedSession(context.sessionId, true)
      const receipt = await dispatchWork(host.next('request', 'Managed memo'), {
        message: 'Managed memo',
        target_session_id: context.sessionId
      })
      const current = agentSessionMessageService.getSessionMessage(receipt.sessionId, receipt.deliveryId)
      if (operation === 'trash and restore') {
        dbh.db.transaction((tx) => agentSessionService.trashByIdsTx(tx, [receipt.sessionId]))
        agentSessionService.restore(receipt.sessionId)
      } else if (operation === 'retained session') {
        dbh.db.transaction((tx) =>
          agentSessionMessageService.prepareRetainedSessionAgentDeletionTx(tx, [receipt.sessionId])
        )
      } else {
        agentSessionMessageService.failSessionDelivery(current, {
          code: 'TARGET_UNAVAILABLE',
          message: 'Agent ' + host.agentId + ' has no model'
        })
      }
      const [completion] = agentSessionMessageService.listAcceptedSessionDeliveries(host.sessionId)
      expect(completion?.delivery?.inReplyTo).toBe(receipt.deliveryId)
      expect(JSON.stringify(completion.data)).not.toContain(host.agentId)
      const params = { sessionId: context.sessionId, messageId: receipt.deliveryId }
      const page = await agentSessionMessageHandlers['/agent-sessions/:sessionId/messages'].GET({
        params,
        query: { limit: 10 }
      })
      const detail = await agentSessionMessageHandlers['/agent-sessions/:sessionId/messages/:messageId'].GET({
        params,
        query: {}
      })
      for (const response of [page, detail]) {
        expect(JSON.stringify(response)).toContain('Managed memo')
        expect(JSON.stringify(response)).not.toContain(host.agentId)
        expect(JSON.stringify(response)).not.toContain(host.sessionId)
      }
      const generic = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: context.agentId,
        senderSessionId: context.sessionId,
        receiverSessionId: context.sessionId,
        content: 'Visible memo'
      })
      for (const linked of [true, false]) {
        if (!linked) pa.setLinkedSession(context.sessionId, false)
        for (const args of [
          { direction: 'incoming' },
          { direction: 'outgoing' },
          { request_id: receipt.deliveryId },
          { request_id: completion.id }
        ]) {
          const result = await callBuiltinTool(createServer, 'session_deliveries', args)
          const text = toolText(result)
          expect(result.isError, text).not.toBe(true)
          if ('direction' in args) expect(text).toContain(generic.id)
          for (const id of [receipt.deliveryId, host.sessionId, host.agentId, completion.id])
            expect(text).not.toContain(id)
        }
      }
    }
  )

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
    const result = JSON.parse(toolText(await delegate({ workspace_id: selected.id })))
    expect(agentSessionService.getById(result.sessionId).workspaceId).toBe(selected.id)
    const ordinary = await callBuiltinTool(createServer, 'session_create', {
      target_agent_id: 'local-target',
      message: 'Continue'
    })
    const receipt = JSON.parse(toolText(ordinary))
    expect(agentSessionService.getById(receipt.sessionId).workspaceId).toBe(selected.id)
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
})
