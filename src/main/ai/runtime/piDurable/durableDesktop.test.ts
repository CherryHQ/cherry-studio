import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getSystemMessageText
} from '@earendil-works/pi-ai'
import { Harness, type ToolExecutionApi, type ToolExecutionResult } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { setupTestDatabase } from '@test-helpers/db'
import { fixtureGate, piMcpApproval } from '@test-helpers/piMcpApproval'
import { callKeyOf } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import type { McpTool } from '@cherrystudio/protocol/domain/mcp'
import { agentTable } from '@data/db/schemas/agent'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { pluginTable } from '@data/db/schemas/plugin'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantDataService } from '@data/services/AssistantService'
import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { readNewUserGuideProgress, writeNewUserGuideProgressTx } from '@data/services/newUserGuideProgress'
import type { PiApprovalContext } from '@main/ai/toolApproval/piToolGate'
import { BaseService } from '@main/core/lifecycle'
import { applyPluginMcpProjectionTx } from '@main/features/plugins/projection/mcpProjector'
import { t } from '@main/i18n'
import { HostedMcpServer } from '@main/services/plugins/HostedMcpServer'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { getBinaryShimsDir } from '@main/utils/binaryEnv'
import { buildMcpToolWireId } from '@main/utils/mcpToolId'
import { getPathFromEnvironment } from '@main/utils/shellEnv'
import type { CherryMessagePart } from '@shared/data/types/message'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { TerminalTools } from '../terminal/TerminalTools'
import type { AgentRuntimeConnectInput } from '../types'
import { prepareDurableDesktop } from './durableDesktop'
import { PI_TOOL_IMAGE_RESIZE } from './gatewayModelBinding'
import { buildPiMcpToolName } from './piMcpExtension'

async function authorize(approval: PiApprovalContext, tool: string, headless = false) {
  const thread = runtimeId<'thread'>('root')
  const gate = fixtureGate(
    {
      ...approval,
      getInteractionState: () =>
        headless
          ? { currentTurn: 'headless', userResponse: 'unavailable', autoApproveHeadlessTools: true }
          : { currentTurn: 'interactive', userResponse: 'stream' }
    },
    thread,
    false
  )
  const result = await gate.authorize(
    { tool, thread, key: callKeyOf('1'), args: {}, nested: false, signal: new AbortController().signal },
    async () => false,
    (ask) => ask()
  )
  return result.kind
}

vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(async (): Promise<Record<string, string>> => ({})),
  getPathFromEnvironment: vi.fn(() => undefined)
}))

const MODEL = 'wire::default-model'

describe('Pi Durable desktop tools of a user Agent', () => {
  const dbh = setupTestDatabase()
  let root: string
  let catalogTools: McpTool[]

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-durable-desktop-'))
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) => {
      if (key === 'feature.agents.command_parser_assets') return getPath(key, file)
      if (key === 'feature.agents.builtin') return path.resolve('resources/builtin-agents')
      if (key.startsWith('feature.agents.')) return path.join(root, key, file ?? '')
      if (key === 'feature.provider_registry.data') return path.resolve('packages/provider-registry/data', file ?? '')
      return getPath(key, file)
    })
    catalogTools = []
    MockApplicationUtils.setService('McpCatalogService', {
      listTools: (serverId: string) => catalogTools.filter((tool) => tool.serverId === serverId),
      warmToolsCache: async () => {},
      onToolsCacheUpdated: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('McpRuntimeService', {
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('ApiGatewayService', { getInternalGatewayOrigin: () => undefined })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      getTurnTrustedNotifyChannels: () => undefined
    })
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', MODEL)
    // Browser and computer automation need a live Electron session.
    MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        orderKey: 'a0',
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.test/v1' } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: MODEL,
        providerId: 'wire',
        modelId: 'default-model',
        name: 'Default Model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
  })

  it('shares hosted MCP tools with inherited and isolated children after late discovery', async () => {
    const owner = 'cherry.github'
    dbh.db.insert(pluginTable).values({ id: owner, source: 'official', enabled: true }).run()
    const {
      createdIds: [id]
    } = dbh.db.transaction((tx) =>
      applyPluginMcpProjectionTx(tx, owner, [{ key: 'review', name: 'review', type: 'inMemory' }], true)
    )
    const registration = new HostedMcpServer(
      owner,
      () => {
        throw new Error('unexpected call')
      },
      new AbortController().signal,
      () => () => {}
    )
    MockApplicationUtils.setService('PluginRegistryService', { getHostedMcpServer: () => registration })
    MockApplicationUtils.setService('McpRuntimeService', {
      getConnectedServerInstructions: () => undefined,
      getConnectedServerCapabilities: () => (catalogTools.length ? { tools: {} } : undefined),
      stopServer: async () => {}
    })
    registration.publish(id)
    const agent = agentService.createAgentWithId('mounted', {
      type: 'pi-durable',
      name: 'Mounted',
      model: MODEL,
      mcps: [id]
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const input: AgentRuntimeConnectInput = { sessionId: session.id, agentId: agent.id, modelId: MODEL }
    const desktop = await prepareDurableDesktop(input, { contextId: 'ctx-mounted', namespace: 'ns-mounted' })
    const tools = (config: typeof desktop.agentConfig) =>
      (config.extensions as { name: string }[]).flatMap(
        (ext) =>
          desktop.registry
            .snapshot()
            .extension(ext.name)
            ?.tools?.map((t) => t.name) ?? []
      )
    try {
      const name = 'get_pull_request'
      const piName = buildPiMcpToolName(id, name)
      catalogTools = [
        {
          id: buildMcpToolWireId({ serverId: id, serverName: 'review', toolName: name }),
          name,
          serverId: id,
          serverName: 'review',
          type: 'mcp',
          inputSchema: { type: 'object' }
        }
      ]
      await desktop.reconcile(input, false)
      for (const config of [desktop.agentConfig, desktop.inheritAgentConfig, desktop.childAgentConfig]) {
        expect(tools(config).filter((tool) => tool === piName)).toEqual([piName])
        expect(config.tools).not.toMatchObject({
          remove: expect.arrayContaining([expect.objectContaining({ name: piName })])
        })
      }
      agentService.updateAgent(agent.id, { mcps: [] })
      agentService.updateAgent(agent.id, { mcps: [id] })
      expect((await desktop.reconcile(input, false)).signature).not.toBe(desktop.snapshot.signature)
    } finally {
      await desktop.close()
      registration.dispose()
      await registration.drain()
    }
  })

  it('reads updated MCP Auto Approve rules without rebuilding the desktop', async () => {
    const server = mcpServerService.create({ name: 'Custom Docs', isActive: true })
    const safeRead = 'safe_read'
    const dangerousWrite = `dangerous_write_${'documents_'.repeat(7)}`
    catalogTools = [safeRead, dangerousWrite].map((name) => ({
      id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: name }),
      name,
      serverId: server.id,
      serverName: server.name,
      type: 'mcp',
      inputSchema: { type: 'object', properties: {} }
    }))
    mcpServerService.update(server.id, { toolSettings: { [catalogTools[1].id]: { autoApprove: false } } })
    const agent = agentService.createAgentWithId('mcp-approval-agent', {
      type: 'pi-durable',
      name: 'MCP approval agent',
      model: MODEL,
      mcps: [server.id],
      configuration: { permission_mode: 'auto' }
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const desktop = await prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL })
    try {
      const dangerousPiName = buildPiMcpToolName(server.id, dangerousWrite)
      const safePiName = buildPiMcpToolName(server.id, safeRead)
      const check = (name: string, headless = false) => authorize(desktop.approval, name, headless)
      expect(dangerousPiName).toHaveLength(64)
      expect(desktop.mcp.metadata.get(dangerousPiName)).toMatchObject({ serverName: server.id, name: dangerousWrite })
      expect(desktop.mcp.metadata.get(safePiName)).toMatchObject({ serverName: server.id, name: safeRead })

      expect(await check(dangerousPiName)).toBe('denied')
      expect(await check(safePiName, true)).toBe('granted')
      expect(await check(dangerousPiName, true)).toBe('block')
      expect(await check(safePiName)).toBe('granted')
      mcpServerService.update(server.id, { toolSettings: {} })
      expect(await check(dangerousPiName)).toBe('granted')
      mcpServerService.update(server.id, { toolSettings: { [safeRead]: { autoApprove: false } } })
      expect(await check(safePiName)).toBe('denied')
      expect(await check('mcp__web_search__web_search')).toBe('granted')
      expect(desktop.mcp.metadata.has('mcp__knowledge__kb_manage')).toBe(false)
      mockBuiltinPlugins([], { 'builtin.web-search': { tools: { mcp: { web_search: { autoApprove: false } } } } })
      expect(await check('mcp__web_search__web_search')).toBe('denied')
    } finally {
      await desktop.close()
    }
  })

  it('removes knowledge reads at startup and retains their restriction during active work', async () => {
    const base = dbh.db
      .insert(knowledgeBaseTable)
      .values({ name: 'Bound base', status: 'completed', orderKey: 'a0', chunkSize: 100, chunkOverlap: 0 })
      .returning()
      .get()
    const agent = agentService.createAgentWithId('knowledge-agent', {
      type: 'pi-durable',
      name: 'Knowledge agent',
      model: MODEL,
      knowledgeBaseIds: [base.id],
      disabledTools: ['mcp__cherry-tools__kb_search']
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const input: AgentRuntimeConnectInput = { sessionId: session.id, agentId: agent.id, modelId: MODEL }
    const reads = ['mcp__knowledge__kb_search', 'mcp__knowledge__kb_list', 'mcp__knowledge__kb_read']
    const manage = 'mcp__knowledge__kb_manage'
    const desktop = await prepareDurableDesktop(input)
    try {
      expect(desktop.agentConfig.tools).toMatchObject({
        remove: expect.arrayContaining(reads.map((name) => expect.objectContaining({ name })))
      })
      expect(desktop.mcp.metadata.has(manage)).toBe(true)
      expect(await authorize(desktop.approval, manage)).toBe('denied')

      agentService.updateAgent(agent.id, { disabledTools: [] })
      await desktop.reconcile(input, true)
      for (const name of reads) {
        expect(desktop.approval.isDisabled(name)).toBe(true)
      }
    } finally {
      await desktop.close()
    }

    const reopened = await prepareDurableDesktop(input)
    try {
      expect(reopened.agentConfig.tools).toEqual({ remove: [] })
      for (const name of reads) {
        expect(reopened.approval.isDisabled(name)).toBe(false)
      }
    } finally {
      await reopened.close()
    }
  })

  // Catches an isolated child task drawing UI that its parent, which reads only the child's final text, never sees.
  it('removes render_ui from isolated child tasks and keeps it for the session', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', true)
    const agent = agentService.createAgentWithId('gen-ui-agent', { type: 'pi-durable', name: 'UI agent', model: MODEL })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const desktop = await prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL })
    try {
      const removesRenderUi = {
        remove: expect.arrayContaining([expect.objectContaining({ name: 'mcp__gen_ui__render_ui' })])
      }
      expect(desktop.agentConfig.tools).not.toMatchObject(removesRenderUi)
      expect(desktop.childAgentConfig.tools).toMatchObject(removesRenderUi)
    } finally {
      await desktop.close()
    }
  })

  // Catches the skill script starting without its folders, or another Agent being trusted to run it unasked.
  it('gives only the Assistant what the file tasks script needs', async () => {
    const open = (id: string, builtin_role?: 'assistant') => {
      const agent = agentService.createAgentWithId(id, { type: 'pi-durable', name: id, model: MODEL })
      // Only seeding may create a built-in role.
      if (builtin_role)
        dbh.db.update(agentTable).set({ configuration: { builtin_role } }).where(eq(agentTable.id, id)).run()
      const workspace = agentWorkspaceService.findOrCreateByPath(root)
      const session = agentSessionService.create({
        agentId: agent.id,
        name: 'Session',
        workspace: { type: 'user', workspaceId: workspace.id }
      })
      return prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL })
    }
    const print = 'printf "%s|%s" "$CHERRY_STUDIO_AGENT_DATA_DIR" "$CHERRY_STUDIO_DOWNLOADS_DIR"'
    const assistant = await open('assistant', 'assistant')
    const other = await open('other')
    try {
      const { agentDataPath, fileTasks } = assistant.approval
      expect(fileTasks?.agentDataPath).toBe(agentDataPath)
      expect(fs.existsSync(fileTasks!.scriptPath)).toBe(true)
      const run = async (desktop: typeof assistant) => {
        let output = ''
        await desktop.environment.exec(print, { onOutput: (text) => (output += text) }, BACKGROUND_CONTEXT)
        return output
      }
      expect(await run(assistant)).toBe(`${agentDataPath}|${application.getPath('sys.downloads')}`)
      expect(other.approval.fileTasks).toBeUndefined()
      expect(await run(other)).toBe('|')
    } finally {
      await assistant.close()
      await other.close()
    }
  })

  // A mise shim runs what a mise.toml in the folder names before it starts the Bun behind it.
  // oxlint-disable-next-line native-platform/explicit-tags -- The two stand-ins for Bun are POSIX executables.
  it.skipIf(process.platform === 'win32')(
    'starts the file tasks script on the bundled Bun, not on a shim',
    async () => {
      vi.mocked(getPathFromEnvironment).mockImplementation((env) => env.PATH)
      const getPath = vi.mocked(application.getPath).getMockImplementation()!
      vi.mocked(application.getPath).mockImplementation((key, file) =>
        key === 'cherry.bin' || key.startsWith('feature.binary.')
          ? path.join(root, key, file ?? '')
          : getPath(key, file)
      )
      const bundled = application.getPath('cherry.bin')
      for (const [directory, name] of [
        [bundled, 'bundled'],
        [getBinaryShimsDir(), 'shim']
      ]) {
        fs.mkdirSync(directory, { recursive: true })
        fs.writeFileSync(path.join(directory, 'bun'), `#!/bin/sh\necho ${name}\n`, { mode: 0o755 })
      }
      const agent = agentService.createAgentWithId('starter', { type: 'pi-durable', name: 'Starter', model: MODEL })
      const workspace = agentWorkspaceService.findOrCreateByPath(root)
      const open = (configuration: { builtin_role?: 'assistant' }) => {
        dbh.db.update(agentTable).set({ configuration }).where(eq(agentTable.id, agent.id)).run()
        const session = agentSessionService.create({
          agentId: agent.id,
          name: 'Session',
          workspace: { type: 'user', workspaceId: workspace.id }
        })
        return prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL })
      }
      const startedBy = async (desktop: Awaited<ReturnType<typeof open>>, command: string) => {
        let output = ''
        vi.spyOn(TerminalTools.prototype, 'durableExec').mockImplementation((script, options, context) =>
          desktop.environment.exec(script, { ...options, onOutput: (text) => (output += text) }, context)
        )
        const bash = desktop.registry
          .snapshot()
          .installed()
          .flatMap((extension) => extension.tools ?? [])
          .find((tool) => tool.name === 'bash')!
        const api = {
          env: desktop.environment,
          output: vi.fn(),
          diagnostic: vi.fn(),
          retainedOutput: () => ({ text: '' })
        }
        await bash.execute({ command }, api as unknown as ToolExecutionApi, BACKGROUND_CONTEXT)
        return output.trim()
      }

      const assistant = await open({ builtin_role: 'assistant' })
      const other = await open({})
      try {
        const { scriptPath, searchPath } = assistant.approval.fileTasks!
        expect(searchPath?.split(path.delimiter)[0]).toBe(bundled)
        expect(await startedBy(assistant, `bun '${scriptPath}' scan --downloads`)).toBe('bundled')
        expect(await startedBy(assistant, 'bun other.mjs')).toBe('shim')
        expect(await startedBy(other, `bun '${scriptPath}' scan --downloads`)).toBe('shim')
      } finally {
        await assistant.close()
        await other.close()
      }
    }
  )

  // Catches the gate trusting a plan from the wrong session, or one that nobody was there to read.
  it('takes the shown plan from its own conversation, and none in a scheduled run', async () => {
    const PLAN_CALL = "bun '/skills/file-tasks.mjs' plan --scan 0123abcd"
    const plan = 'a'.repeat(32)
    const agent = agentService.createAgentWithId('planner', { type: 'pi-durable', name: 'Planner', model: MODEL })
    dbh.db
      .update(agentTable)
      .set({ configuration: { builtin_role: 'assistant' } })
      .where(eq(agentTable.id, agent.id))
      .run()
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const open = async (parts?: CherryMessagePart[]) => {
      const session = agentSessionService.create({
        agentId: agent.id,
        name: 'Session',
        workspace: { type: 'user', workspaceId: workspace.id }
      })
      if (parts)
        for (const message of [
          { role: 'assistant' as const, data: { parts } },
          { role: 'user' as const, data: { parts: [{ type: 'text' as const, text: 'Go ahead' }] } }
        ])
          agentSessionMessageService.saveMessage({ sessionId: session.id, message: { ...message, status: 'success' } })
      return prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL })
    }
    const shown = await open([
      {
        type: 'dynamic-tool',
        toolName: 'bash',
        toolCallId: 'plan',
        state: 'output-available',
        input: { command: PLAN_CALL },
        output: { content: [{ type: 'text', text: `{"ok":true,"command":"plan","plan":"${plan}"}` }] }
      },
      { type: 'text', text: 'This is the plan.' }
    ])
    const other = await open()
    try {
      const isPlanCall = async (command: string) => command === PLAN_CALL
      expect(await shown.approval.fileTasks?.shownPlan(isPlanCall)).toBe(plan)
      expect(await other.approval.fileTasks?.shownPlan(isPlanCall)).toBeUndefined()
      MockApplicationUtils.setService('AgentSessionRuntimeService', {
        getInteractionState: () => ({
          currentTurn: 'headless',
          userResponse: 'unavailable',
          autoApproveHeadlessTools: true
        })
      })
      expect(await shown.approval.fileTasks?.shownPlan(isPlanCall)).toBeUndefined()
    } finally {
      await shown.close()
      await other.close()
    }
  })

  it('keeps the pixel geometry of tool screenshots that click coordinates refer to', async () => {
    const agent = agentService.createAgentWithId('image-agent', {
      type: 'pi-durable',
      name: 'Image agent',
      model: MODEL
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const desktop = await prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL })
    try {
      // A window capture inside the 2000 px edge but above `read`'s 1.5 MiB cap; a byte fitter would shrink it.
      const png = await sharp({
        create: {
          width: 1600,
          height: 1600,
          channels: 3,
          background: '#000',
          noise: { type: 'gaussian', mean: 128, sigma: 60 }
        }
      })
        .png()
        .toBuffer()
      const data = png.toString('base64')
      expect(data.length).toBeGreaterThan(PI_TOOL_IMAGE_RESIZE.maxBytes)
      type AfterTool = (
        call: object,
        result: ToolExecutionResult,
        api: object,
        context: unknown
      ) => Promise<ToolExecutionResult | undefined>
      const afterTools = desktop.registry
        .snapshot()
        .installed()
        .flatMap((extension) => extension.hooks ?? [])
        .flatMap((hook) => {
          const afterTool = (hook.handlers as { afterTool?: AfterTool }).afterTool
          return afterTool ? [afterTool] : []
        })
      const api = {
        conversationId: 'conversation',
        snapshot: async () => ({ model: { provider: 'wire', modelId: 'default-model' } }),
        models: {
          getModel: () => ({ input: ['text', 'image'], inputLimits: { images: { resize: PI_TOOL_IMAGE_RESIZE } } })
        }
      }
      let result: ToolExecutionResult = { output: [{ type: 'image', data, mimeType: 'image/png' }] }
      for (const afterTool of afterTools) {
        result = (await afterTool({ name: 'mcp__automation__execute' }, result, api, BACKGROUND_CONTEXT)) ?? result
      }

      expect(result.output).toEqual([{ type: 'image', data, mimeType: 'image/png' }])
    } finally {
      await desktop.close()
    }
  })

  it('requires reconfiguration for an unresolved migrated MCP exclusion before opening a desktop', async () => {
    const agent = agentService.createAgentWithId('migrated-agent', {
      type: 'pi-durable',
      name: 'Migrated agent',
      model: MODEL,
      disabledTools: ['legacy-dsh:mcp__old-cherry-tools__agent_create']
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const input: AgentRuntimeConnectInput = { sessionId: session.id, agentId: agent.id, modelId: MODEL }

    await expect(prepareDurableDesktop(input)).rejects.toThrow(t('agent.session.pi.legacy_tool_policy_unresolved'))

    agentService.updateAgent(agent.id, { disabledTools: ['legacy-dsh:mcp__cherry-tools__agent_create'] })
    const desktop = await prepareDurableDesktop(input)
    try {
      expect(desktop.agentConfig.tools).toMatchObject({
        remove: expect.arrayContaining([expect.objectContaining({ name: 'mcp__workspace__agent_create' })])
      })
    } finally {
      await desktop.close()
    }
  })

  it.each([true, false])('rejects a stale legacy MCP alias during reconciliation (active: %s)', async (active) => {
    const agent = agentService.createAgentWithId('reconcile-agent', {
      type: 'pi-durable',
      name: 'Reconcile agent',
      model: MODEL,
      disabledTools: ['legacy-dsh:mcp__cherry-tools__agent_create']
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const input: AgentRuntimeConnectInput = { sessionId: session.id, agentId: agent.id, modelId: MODEL }
    const desktop = await prepareDurableDesktop(input)
    try {
      agentService.updateAgent(agent.id, { disabledTools: ['legacy-dsh:mcp__old-cherry-tools__agent_create'] })
      await expect(desktop.reconcile(input, active)).rejects.toThrow(
        t('agent.session.pi.legacy_tool_policy_unresolved')
      )
      expect(await authorize(desktop.approval, 'mcp__workspace__agent_create')).toBe('block')
    } finally {
      await desktop.close()
    }
  })

  // Catches create-tool guidance that names a call the Durable model cannot make (it once sent the model to `tool_search`).
  it("reaches a user Agent's create and settings tools through the call form its prompt gives", async () => {
    const agent = agentService.createAgentWithId('weekly', {
      type: 'pi-durable',
      name: 'Weekly reports',
      instructions: 'Write my weekly report every Friday.',
      model: MODEL
    })
    fs.mkdirSync(path.join(root, 'workspace'))
    const workspace = agentWorkspaceService.findOrCreateByPath(path.join(root, 'workspace'))
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const desktop = await prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL })
    const fake = fauxProvider({ tokensPerSecond: 100_000 })
    let systemPrompt = ''
    // The model follows only what its system prompt says: the `await tools.<name>(` calls it names.
    fake.setResponses([
      (context) => {
        const messages = context.messages.filter((message) => message.role === 'system')
        systemPrompt = messages.map(getSystemMessageText).join('\n')
        const prompt = JSON.stringify(messages)
        const named = [...prompt.matchAll(/await tools\.(mcp__\w+)\(/g)].map((match) => match[1])
        const find = (suffix: string) => named.find((name) => name.endsWith(suffix))
        const create = find('__assistant_create')
        const update = find('__config_update')
        if (!create || !update || !find('__agent_create')) return fauxAssistantMessage('No call form in the prompt.')
        const code = [
          `for (const name of ${JSON.stringify(named)}) if (!(await describeTool(name))) throw new Error('unknown ' + name)`,
          `await tools.${create}({ name: '翻译小助手', prompt: 'Translate Chinese into idiomatic English.' })`,
          `await tools.${update}({ description: 'Writes weekly reports' })`
        ].join('\n')
        return fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' })
      },
      fauxAssistantMessage('Done.')
    ])
    const models = createModels()
    models.setProvider(fake.provider)
    const approvalExtension = piMcpApproval({
      ...desktop.approval,
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' })
    })
    desktop.registry.install(approvalExtension)
    const extensions = desktop.agentConfig.extensions
    if (!Array.isArray(extensions)) throw new Error('Expected desktop extensions')
    const native = await Harness.open(new MemoryStorage(), { registry: desktop.registry, models }, BACKGROUND_CONTEXT)
    try {
      const conversation = await native.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: {
            ...desktop.agentConfig,
            extensions: [...extensions, approvalExtension],
            model: { provider: 'faux', modelId: 'faux-1' }
          }
        },
        BACKGROUND_CONTEXT
      )
      const submission = await conversation.submit(
        { type: 'input', content: '帮我创建一个助手：把中文翻译成地道英文，名字叫“翻译小助手”。', requestId: 'create' },
        BACKGROUND_CONTEXT
      )
      native.resume()
      await submission.wait(BACKGROUND_CONTEXT)
      expect(systemPrompt).toContain(`<cwd>\n${workspace.path.replaceAll('\\', '/')}\n</cwd>`)

      const entries = await conversation.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
      const result = entries.items
        .flatMap((entry) => entry.model ?? [])
        .find((message) => message.role === 'toolResult' && message.toolName === 'codemode')
      expect(result, 'the model made no codemode call').toMatchObject({ isError: false })
      expect(assistantDataService.list({ page: 1, limit: 100 }).items.map((assistant) => assistant.name)).toContain(
        '翻译小助手'
      )
      expect(agentService.getAgent(agent.id)?.description).toBe('Writes weekly reports')
    } finally {
      await native.close(BACKGROUND_CONTEXT)
      await desktop.close()
    }
  })

  it('builds an isolated childAgentConfig with only workspace context, cwd and the date', async () => {
    const workspaceDir = path.join(root, 'workspace')
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.writeFileSync(path.join(workspaceDir, 'AGENTS.md'), 'Workspace guidance marker.')
    const agent = agentService.createAgentWithId('prompt-split-agent', {
      type: 'pi-durable',
      name: 'Prompt split agent',
      instructions: 'Introduce yourself to the user and clarify requirements.',
      model: MODEL
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(workspaceDir)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const desktop = await prepareDurableDesktop(
      { sessionId: session.id, agentId: agent.id, modelId: MODEL },
      { contextId: 'ctx-1', namespace: 'ns-1' }
    )
    try {
      const rootExtensions = desktop.agentConfig.extensions as Array<{
        name: string
        sections?: Array<{ key: string }>
      }>
      const childExtensions = desktop.childAgentConfig.extensions as Array<{
        name: string
        sections?: Array<{ key: string }>
      }>
      const rootDesktop = rootExtensions.find((extension) => extension.name === 'ns-1/cherry.desktop')
      const childDesktop = childExtensions.find((extension) => extension.name === 'ns-1/cherry.desktop-child')

      expect(rootDesktop?.sections?.map((section) => section.key)).toEqual([
        'agent_identity',
        'project_context',
        'skills',
        'mcp_instructions',
        'cwd',
        'plugin_context',
        'current_date'
      ])
      expect(rootExtensions.map((extension) => extension.name)).not.toContain('ns-1/cherry.desktop-child')
      expect(desktop.agentConfig.instructions).toContain('Introduce yourself to the user')

      expect(childDesktop?.sections?.map((section) => section.key)).toEqual(['project_context', 'cwd', 'current_date'])
      expect(childExtensions.map((extension) => extension.name)).not.toContain('ns-1/cherry.desktop')
      expect(desktop.childAgentConfig.instructions).toBeNull()
      expect(desktop.childAgentConfig.cwd).toBe(workspaceDir)
    } finally {
      await desktop.close()
    }
  })

  // Catches text of the working directory reaching the model without a tool call while the guide promised to ask first,
  // and a warm connection that keeps leaving it out once the task is over (AC19, AC21).
  it('leaves the files of the working directory out of the prompt while the content rule is on', async () => {
    const workspaceDir = path.join(root, 'workspace')
    const skillDir = path.join(workspaceDir, '.claude', 'skills', 'local')
    fs.mkdirSync(skillDir, { recursive: true })
    for (const name of ['AGENTS.md', 'system.md']) fs.writeFileSync(path.join(workspaceDir, name), `MARKER ${name}`)
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: local\ndescription: MARKER skill\n---\n')
    BaseService.resetInstances()
    const plugins = new PluginRegistryService()
    await plugins.registerPlugin(
      defineServerPlugin({
        id: 'fixture.context',
        setup: (ctx) => {
          ctx.hooks.tap(agentContextProviderHook, async () => ({ id: 'x', content: 'MARKER plugin' }))
        }
      })
    )
    MockApplicationUtils.setService('PluginRegistryService', plugins)
    const agent = agentService.createAgentWithId('guide', { type: 'pi-durable', name: 'Guide', model: MODEL })
    dbh.db
      .update(agentTable)
      .set({ configuration: { builtin_role: 'assistant' } })
      .where(eq(agentTable.id, agent.id))
      .run()
    const workspace = agentWorkspaceService.findOrCreateByPath(workspaceDir)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const input = { sessionId: session.id, agentId: agent.id, modelId: MODEL } as const
    const setPhase = (phase: 'working' | 'ended') =>
      writeNewUserGuideProgressTx(dbh.db, {
        phase,
        sessionId: session.id,
        menu: 'task',
        promisedNoContents: true,
        isTaskSent: true
      })
    const markersIn = async ({ registry, agentConfig }: Awaited<ReturnType<typeof prepareDurableDesktop>>) => {
      const extensions = registry.snapshot().installed()
      const contents = await Promise.all(
        extensions
          .filter(({ name }) => name.startsWith('cherry.desktop'))
          .flatMap(({ sections }) => sections ?? [])
          .map(async (section) => section.render({} as never, {} as never))
      )
      const text = [...contents.map((content) => JSON.stringify(content) ?? ''), agentConfig.instructions].join('\n')
      return [...new Set(text.match(/MARKER [\w.]+/g))].sort()
    }

    setPhase('working')
    const guided = await prepareDurableDesktop(input)
    try {
      expect(await markersIn(guided)).toEqual([])
      const question = guided.approval.findContentQuestion!({
        tool: 'read',
        input: { path: 'AGENTS.md' },
        isFileTasksCall: false
      })
      expect(await question).toContain('AGENTS.md')
      guided.approval.onFileTasksCall!('call', 'change')
      expect(readNewUserGuideProgress(dbh.db)).toMatchObject({ fileTasksCalls: ['call'], mayHaveMovedFiles: true })
      const reportCardAnswer = vi.fn()
      MockApplicationUtils.setService('NewUserGuideService', { reportCardAnswer })
      guided.approval.onFileTasksAnswer!({ command: 'apply' }, true)
      expect(reportCardAnswer).toHaveBeenCalledWith(input.sessionId, 'apply', true)
      expect((await guided.reconcile(input, false)).signature).toBe(guided.snapshot.signature)

      setPhase('ended')
      expect((await guided.reconcile(input, false)).signature).not.toBe(guided.snapshot.signature)
    } finally {
      await guided.close()
    }
    const normal = await prepareDurableDesktop(input)
    try {
      expect(await markersIn(normal)).toEqual(['MARKER AGENTS.md', 'MARKER plugin', 'MARKER skill', 'MARKER system.md'])
    } finally {
      await normal.close()
      BaseService.resetInstances()
    }
  })

  // Catches Support on Pi Durable losing the sandbox wiring, or keeping it on a machine the backend cannot serve (AC1, AC3, AC8).
  it.each([
    ['ready', true],
    ['unavailable', false]
  ] as const)('wires the shell sandbox for Support when the MXC probe reports %s', async (status, sandboxed) => {
    const probe = vi.fn(async () => ({ status, checks: [], requirements: [], backend: null }))
    MockApplicationUtils.setService('SandboxService', { probe, start: vi.fn() })
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.mocked(application.getPath).mockImplementation((key, file) =>
      key === 'feature.sandbox.temp' ? path.join(root, 'sandbox-temp') : getPath(key, file)
    )
    const support = agentService.ensureBuiltinAgent({
      builtinRole: 'support',
      name: 'Support',
      type: 'pi-durable',
      configuration: {},
      preferredModelId: MODEL
    })
    const user = agentService.createAgentWithId('user-durable', { type: 'pi-durable', name: 'User', model: MODEL })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const open = (agentId: string) => {
      const session = agentSessionService.create({
        agentId,
        name: 'Session',
        workspace: { type: 'user', workspaceId: workspace.id }
      })
      return prepareDurableDesktop({ sessionId: session.id, agentId, modelId: MODEL })
    }
    const bashOf = (desktop: Awaited<ReturnType<typeof open>>) =>
      desktop.registry
        .snapshot()
        .installed()
        .flatMap((extension) => extension.tools ?? [])
        .find((tool) => tool.name === 'bash')!

    const desktop = await open(support.id)
    try {
      expect(desktop.approval.sandboxed).toBe(sandboxed)
      expect('dangerouslyDisableSandbox' in (bashOf(desktop).parameters as { properties: object }).properties).toBe(
        sandboxed
      )
    } finally {
      await desktop.close()
    }
    expect(fs.readdirSync(path.join(root, 'sandbox-temp'))).toEqual([])

    if (sandboxed) {
      const failing = await open(support.id)
      const cleanup = vi.spyOn(NodeExecutionEnv.prototype, 'cleanup').mockRejectedValueOnce(new Error('cleanup failed'))
      await expect(failing.close()).rejects.toThrow('cleanup failed')
      cleanup.mockRestore()
      expect(fs.readdirSync(path.join(root, 'sandbox-temp'))).toEqual([])
    }

    probe.mockClear()
    const plain = await open(user.id)
    try {
      expect(plain.approval.sandboxed).toBe(false)
      expect(probe).not.toHaveBeenCalled()
    } finally {
      await plain.close()
    }
  })

  // Catches unbounded MCP warming stalling desktop start, missing hot-sync, or spurious reconcile rebuilds.
  it('mounts a slow external MCP server as pending without stalling startup and hot-syncs without rebuilding', async () => {
    const server = mcpServerService.create({ name: 'Slow Docs', isActive: true })
    const warm = Promise.withResolvers<void>()
    const cacheListeners = new Set<(event: { serverId: string }) => void>()
    let instructions: { serverId: string; serverName: string; text: string; truncated: boolean } | undefined

    MockApplicationUtils.setService('McpCatalogService', {
      listTools: (serverId: string) => catalogTools.filter((tool) => tool.serverId === serverId),
      warmToolsCache: () => warm.promise,
      onToolsCacheUpdated: (listener: (event: { serverId: string }) => void) => {
        cacheListeners.add(listener)
        return { dispose: () => cacheListeners.delete(listener) }
      }
    })
    MockApplicationUtils.setService('McpRuntimeService', {
      getConnectedServerInstructions: () => instructions,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} })
    })

    const agent = agentService.createAgentWithId('lazy-mcp-agent', {
      type: 'pi-durable',
      name: 'Lazy MCP agent',
      model: MODEL,
      mcps: [server.id],
      configuration: { permission_mode: 'auto' }
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const input: AgentRuntimeConnectInput = { sessionId: session.id, agentId: agent.id, modelId: MODEL }

    const started = Date.now()
    const desktop = await prepareDurableDesktop(input, { contextId: 'ctx-lazy', namespace: 'ns-lazy' })
    try {
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(desktop.mcp.getPendingNamespaces()).toEqual([
        expect.objectContaining({ name: `mcp__${server.id.replace(/[^A-Za-z0-9_]/g, '_')}`, pending: true })
      ])

      const toolSearch = desktop.registry
        .snapshot()
        .installed()
        .flatMap((ext) => ext.tools ?? [])
        .find((tool) => tool.name === 'tool_search')!
      const searchResult = await toolSearch.execute(
        { query: 'docs' },
        { agent: async () => ({ deferred: [] }) } as never,
        BACKGROUND_CONTEXT
      )
      expect('kind' in searchResult).toBe(false)
      if (!('kind' in searchResult)) {
        expect(JSON.stringify(searchResult.output)).toContain('Still connecting')
        expect(JSON.stringify(searchResult.output)).toContain('Slow Docs')
      }

      const lateTool: McpTool = {
        id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: 'read_doc' }),
        name: 'read_doc',
        serverId: server.id,
        serverName: server.name,
        type: 'mcp',
        description: 'Read a doc',
        inputSchema: { type: 'object', properties: {} }
      }
      catalogTools = [lateTool]
      for (const listener of cacheListeners) listener({ serverId: server.id })
      warm.resolve()

      const piToolName = buildPiMcpToolName(server.id, 'read_doc')
      await expect
        .poll(
          () =>
            desktop.registry
              .snapshot()
              .extension('ns-lazy/cherry.mcp')
              ?.tools?.some((t) => t.name === piToolName),
          { timeout: 5_000 }
        )
        .toBe(true)
      expect(desktop.mcp.getPendingNamespaces()).toEqual([])
      expect(desktop.mcp.metadata.get(piToolName)).toMatchObject({ serverId: server.id, name: 'read_doc' })
      expect(await authorize(desktop.approval, piToolName)).toBe('granted')

      // Hot-synced tools must not cause a spurious desktop rebuild on reconcile.
      const reconciled = await desktop.reconcile(input, false)
      expect(reconciled.signature).toBe(desktop.snapshot.signature)

      // Server instructions baked into the system prompt still require a rebuild.
      instructions = {
        serverId: server.id,
        serverName: server.name,
        text: 'Always quote doc IDs.',
        truncated: false
      }
      const withInstructions = await desktop.reconcile(input, false)
      expect(withInstructions.signature).not.toBe(desktop.snapshot.signature)
    } finally {
      warm.resolve()
      await desktop.close()
    }
  })

  // Catches reconcile skipping re-sync when a disabled external MCP tool is re-enabled back to the startup signature.
  it('re-syncs external MCP tools across enabled -> disabled -> enabled toggles without rebuilding', async () => {
    const server = mcpServerService.create({ name: 'Toggle Server', isActive: true })
    const toggleTool: McpTool = {
      id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: 'ping' }),
      name: 'ping',
      serverId: server.id,
      serverName: server.name,
      type: 'mcp',
      description: 'Ping server',
      inputSchema: { type: 'object', properties: {} }
    }
    catalogTools = [toggleTool]
    MockApplicationUtils.setService('McpCatalogService', {
      listTools: (serverId: string, options?: { includeDisabled?: boolean }) => {
        const currentServer = mcpServerService.getById(serverId)
        return catalogTools.filter(
          (tool) =>
            tool.serverId === serverId &&
            (options?.includeDisabled || !currentServer || mcpToolService.resolveExternal(currentServer, tool).enabled)
        )
      },
      warmToolsCache: () => Promise.resolve(),
      onToolsCacheUpdated: () => ({ dispose() {} })
    })

    const agent = agentService.createAgentWithId('toggle-mcp-agent', {
      type: 'pi-durable',
      name: 'Toggle MCP agent',
      model: MODEL,
      mcps: [server.id],
      configuration: { permission_mode: 'auto' }
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const input: AgentRuntimeConnectInput = { sessionId: session.id, agentId: agent.id, modelId: MODEL }
    const piToolName = buildPiMcpToolName(server.id, 'ping')

    const desktop = await prepareDurableDesktop(input, { contextId: 'ctx-toggle', namespace: 'ns-toggle' })
    const syncSpy = vi.spyOn(desktop.mcp, 'syncExternalServers')
    const hasTool = () =>
      desktop.registry
        .snapshot()
        .extension('ns-toggle/cherry.mcp')
        ?.tools?.some((tool) => tool.name === piToolName) ?? false
    try {
      expect(hasTool()).toBe(true)

      mcpServerService.updateToolAccess(server.id, {
        kind: 'tool',
        server: server.name,
        name: 'ping',
        field: 'enabled',
        value: false
      })
      const disabledResult = await desktop.reconcile(input, false)
      expect(disabledResult.signature).toBe(desktop.snapshot.signature)
      expect(hasTool()).toBe(false)
      expect(syncSpy).toHaveBeenCalledTimes(1)

      // Unchanged disabled state must not re-list bridges on subsequent turns.
      const unchangedResult = await desktop.reconcile(input, false)
      expect(unchangedResult.signature).toBe(desktop.snapshot.signature)
      expect(syncSpy).toHaveBeenCalledTimes(1)

      // Re-enabling restores the startup signature and must still re-sync the tool back into the registry.
      mcpServerService.updateToolAccess(server.id, {
        kind: 'tool',
        server: server.name,
        name: 'ping',
        field: 'enabled',
        value: true
      })
      const reenabledResult = await desktop.reconcile(input, false)
      expect(reenabledResult.signature).toBe(desktop.snapshot.signature)
      expect(hasTool()).toBe(true)
      expect(syncSpy).toHaveBeenCalledTimes(2)
    } finally {
      await desktop.close()
    }
  })
})
