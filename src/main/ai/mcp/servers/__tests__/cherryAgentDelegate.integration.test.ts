import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { McpServer } from '@modelcontextprotocol/server'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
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
  describe('session_create explicit working directory', () => {
    const callerWorkspaceId = () => (context.workspaceSource.type === 'user' ? context.workspaceSource.workspaceId : '')

    async function create(args: Record<string, unknown>) {
      return callBuiltinTool(createServer, 'session_create', { message: 'Read data.csv', ...args })
    }

    async function createdSession(args: Record<string, unknown>) {
      const result = await create(args)
      expect(result.isError, toolText(result)).not.toBe(true)
      return agentSessionService.getById(JSON.parse(toolText(result)).sessionId)
    }

    async function expectRejected(args: Record<string, unknown>, detail: string) {
      const before = dbh.db.select().from(agentSessionTable).all().length
      const workspacesBefore = agentWorkspaceService.list({ includeSystem: true }).length
      const result = await create(args)
      expect(result.isError).toBe(true)
      expect(toolText(result)).toContain(detail)
      expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(before)
      expect(agentWorkspaceService.list({ includeSystem: true })).toHaveLength(workspacesBefore)
    }

    function createCallerEnvironment(envPath: string) {
      return dbh.db.transaction((tx) => {
        const env = agentWorkspaceEnvironmentService.createTx(tx, {
          workspaceId: callerWorkspaceId(),
          path: envPath,
          pluginId: 'builtin.vcs',
          provisionerId: 'worktree'
        })
        agentSessionService.setEnvironmentTx(tx, context.sessionId, env.id)
        return env
      })
    }

    it.each(['workspace_id', 'cwd'])(
      'pins a cross-Agent Session with %s even after the target Agent moves to another project',
      async (field) => {
        const pinned = agentWorkspaceService.findOrCreateByPath('/tmp/delegate-pinned-project')
        const args = {
          target_agent_id: 'local-target',
          [field]: field === 'cwd' ? pinned.path : pinned.id
        }
        expect((await createdSession(args)).workspaceId).toBe(pinned.id)

        const elsewhere = agentWorkspaceService.findOrCreateByPath('/tmp/delegate-moved-project')
        agentSessionService.create({
          agentId: 'local-target',
          name: 'Opened by the user',
          workspace: { type: 'user', workspaceId: elsewhere.id }
        })
        expect((await createdSession({ target_agent_id: 'local-target' })).workspaceId).toBe(elsewhere.id)
        expect((await createdSession(args)).workspaceId).toBe(pinned.id)
      }
    )

    it('pins a same-Agent Session instead of inheriting the caller workspace', async () => {
      const pinned = agentWorkspaceService.findOrCreateByPath('/tmp/delegate-pinned-project')
      const session = await createdSession({ cwd: `${pinned.path}/` })
      expect(session).toMatchObject({ agentId: 'caller', workspaceId: pinned.id })
    })

    it('starts at the project root for workspace_id and in the worktree for its cwd', async () => {
      const environment = createCallerEnvironment('/tmp/delegate-caller-project-worktree')

      const atRoot = await createdSession({ workspace_id: callerWorkspaceId() })
      expect(atRoot.workspaceId).toBe(callerWorkspaceId())
      expect(atRoot.environmentId ?? null).toBeNull()

      const inWorktree = await createdSession({ target_agent_id: 'local-target', cwd: environment.path })
      expect(inWorktree).toMatchObject({ workspaceId: callerWorkspaceId(), environmentId: environment.id })
    })

    it('rejects the cwd of a released worktree', async () => {
      const environment = createCallerEnvironment('/tmp/delegate-caller-project-worktree')
      dbh.db.transaction((tx) => agentWorkspaceEnvironmentService.markReleasedTx(tx, environment.id))
      await expectRejected({ cwd: environment.path }, 'TARGET_WORKSPACE_NOT_FOUND')
    })

    it('matches a project registered through a symlink by its real path', async () => {
      const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'cherry-session-cwd-')))
      const link = `${directory}-link`
      try {
        symlinkSync(directory, link, 'junction')
        const linked = agentWorkspaceService.findOrCreateByPath(link)
        expect((await createdSession({ cwd: directory })).workspaceId).toBe(linked.id)

        const direct = agentWorkspaceService.findOrCreateByPath(directory)
        expect((await createdSession({ cwd: directory })).workspaceId).toBe(direct.id)
        expect((await createdSession({ cwd: link })).workspaceId).toBe(linked.id)
      } finally {
        rmSync(link, { force: true })
        rmSync(directory, { recursive: true, force: true })
      }
    })

    it('rejects unknown targets without falling back or registering a project', async () => {
      await expectRejected({ workspace_id: 'deleted-project' }, 'TARGET_WORKSPACE_NOT_FOUND')
      await expectRejected({ cwd: '/tmp/delegate-unregistered' }, 'TARGET_WORKSPACE_NOT_FOUND')
      await expectRejected({ cwd: `${context.workspacePath}/src` }, 'TARGET_WORKSPACE_NOT_FOUND')
    })

    it('rejects a managed workspace by id and by path', async () => {
      const managed = agentSessionService.create({ agentId: 'caller', name: '', workspace: { type: 'system' } })
      await expectRejected({ workspace_id: managed.workspaceId }, 'TARGET_WORKSPACE_NOT_FOUND')
      await expectRejected({ cwd: managed.workspace.path }, 'TARGET_WORKSPACE_NOT_FOUND')
    })

    it('rejects ambiguous, relative and blank targets', async () => {
      await expectRejected({ workspace_id: callerWorkspaceId(), cwd: context.workspacePath }, 'not both')
      await expectRejected({ cwd: 'delegate-caller-project' }, 'absolute path')
      await expectRejected({ cwd: '  ' }, 'cwd')
      await expectRejected({ workspace_id: '' }, 'workspace_id')
    })
  })
})
