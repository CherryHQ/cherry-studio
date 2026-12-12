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
import { Harness, type ToolExecutionApi } from '@earendil-works/pi-durable'
import { ExecutionError } from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { JsonValue } from '@cherrystudio/agent-runtime'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantDataService } from '@data/services/AssistantService'
import { mcpServerService } from '@data/services/McpServerService'
import { buildMcpToolWireId } from '@main/ai/mcp/mcpToolId'
import { t } from '@main/i18n'
import { rtkRewrite } from '@main/utils/rtk'
import { getPathFromEnvironment, getShellEnv } from '@main/utils/shellEnv'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { McpTool } from '@shared/types/mcp'

import type { AgentRuntimeConnectInput } from '../types'
import { prepareDurableDesktop } from './durableDesktop'
import { MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL, readPiApprovalFacts } from './piApprovalFacts'
import { buildPiMcpToolName } from './piMcpExtension'

vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(async (): Promise<Record<string, string>> => ({})),
  getPathFromEnvironment: vi.fn(() => undefined)
}))

vi.mock('@main/utils/rtk', () => ({ rtkRewrite: vi.fn() }))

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

  describe.runIf(fs.existsSync('/bin/bash') && fs.existsSync('/bin/ls'))('Bash RTK rewrites', () => {
    const candidate = 'pwd && rtk ls -la'
    const input = { command: 'pwd && ls -la' }
    const hostRewrite = vi.mocked(rtkRewrite)
    let desktop: Awaited<ReturnType<typeof prepareDurableDesktop>>

    beforeEach(() => {
      hostRewrite.mockReset().mockResolvedValue(candidate)
    })

    async function openDesktop(rtkLocation?: 'login-path' | 'relative-path', bashEnv = '') {
      const bin = path.join(root, 'bin')
      fs.mkdirSync(bin)
      fs.symlinkSync('/bin/ls', path.join(bin, 'ls'))
      fs.writeFileSync(path.join(root, 'listing-marker.txt'), '')
      const shellPath = rtkLocation === 'relative-path' ? `${bin}:relative-bin` : bin
      vi.mocked(getShellEnv).mockResolvedValueOnce({ PATH: shellPath, BASH_ENV: bashEnv })
      if (rtkLocation) {
        const rtkDir = path.join(root, rtkLocation === 'relative-path' ? 'relative-bin' : 'login bin')
        fs.mkdirSync(rtkDir)
        fs.writeFileSync(path.join(rtkDir, 'rtk'), '#!/bin/bash\nprintf "fixture RTK output\\n"\n', { mode: 0o755 })
        if (rtkLocation === 'login-path') vi.mocked(getPathFromEnvironment).mockReturnValueOnce(rtkDir)
      }
      const agent = agentService.createAgentWithId('bash-agent', {
        type: 'pi-durable',
        name: 'Bash agent',
        model: MODEL
      })
      const workspace = agentWorkspaceService.findOrCreateByPath(root)
      const session = agentSessionService.create({
        agentId: agent.id,
        name: 'Session',
        workspace: { type: 'user', workspaceId: workspace.id }
      })
      desktop = await prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL }, () => {})
    }

    afterEach(async () => {
      await desktop?.close()
    })

    function runBash(args: JsonValue) {
      const bash = desktop.registry
        .snapshot()
        .installed()
        .flatMap((extension) => extension.tools ?? [])
        .find((tool) => tool.name === 'bash')!
      let output = ''
      const api: Pick<ToolExecutionApi, 'env' | 'output' | 'retainedOutput'> = {
        env: desktop.environment,
        output: (chunk) => {
          output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
        },
        retainedOutput: () => ({ text: output, truncated: false })
      }
      return bash.execute(args, api as ToolExecutionApi, BACKGROUND_CONTEXT)
    }

    it('keeps the original command when missing rtk in target Bash', async () => {
      await openDesktop()
      expect(await runBash({ command: 'command -v rtk' })).toMatchObject({ structuredOutput: { exitCode: 1 } })
      const pathBefore = await runBash({ command: 'printf "%s\\n" "$PATH"' })
      const facts = await readPiApprovalFacts(desktop.approval, 'bash', input)
      const selected = facts.rewrittenArgs ?? input
      const result = await runBash(selected)
      const pathAfter = await runBash({ command: 'printf "%s\\n" "$PATH"' })

      expect(hostRewrite).toHaveBeenCalledExactlyOnceWith(input.command)
      expect(result.structuredOutput, `Selected args: ${JSON.stringify(selected)}`).toMatchObject({
        exitCode: 0,
        output: expect.stringContaining(fs.realpathSync(root))
      })
      expect(result.structuredOutput).toMatchObject({ output: expect.stringContaining('listing-marker.txt') })
      expect(facts).not.toHaveProperty('rewrittenArgs')
      expect(pathAfter).toEqual(pathBefore)
    })

    it('keeps the original command when target Bash finds a non-executable rtk', async () => {
      await openDesktop()
      fs.writeFileSync(path.join(root, 'bin', 'rtk'), '#!/bin/bash\nexit 126\n', { mode: 0o644 })

      const facts = await readPiApprovalFacts(desktop.approval, 'bash', input)
      const selected = facts.rewrittenArgs ?? input

      expect(hostRewrite).toHaveBeenCalledExactlyOnceWith(input.command)
      expect(facts).not.toHaveProperty('rewrittenArgs')
      expect(selected).toEqual(input)
      expect(await runBash(selected)).toMatchObject({
        structuredOutput: { exitCode: 0, output: expect.stringContaining('listing-marker.txt') }
      })
    })

    it('skips discovery shell startup hooks before a Bash command is denied', async () => {
      const hook = path.join(root, 'bash-env')
      const marker = path.join(root, 'hook-ran.txt')
      fs.writeFileSync(hook, ': > hook-ran.txt\n')
      await openDesktop('login-path', hook)
      const lookup = vi.spyOn(desktop.environment, 'exec')
      const command = `${input.command} && rm -rf build`
      hostRewrite.mockResolvedValueOnce(`${candidate} && rm -rf build`)

      const facts = await readPiApprovalFacts({ ...desktop.approval, builtinRole: 'assistant' }, 'bash', { command })

      expect(hostRewrite).toHaveBeenCalledExactlyOnceWith(command)
      expect(facts).toMatchObject({
        mandatoryBlock: expect.any(String),
        commandPolicy: {
          details: {
            rules: expect.arrayContaining([expect.objectContaining({ ruleId: 'builtin-destructive-command' })])
          }
        }
      })
      expect(fs.existsSync(marker)).toBe(false)
      expect(lookup).not.toHaveBeenCalled()
      expect(facts).not.toHaveProperty('rewrittenArgs')
    })

    it('keeps the original command when BASH_ENV contains only whitespace', async () => {
      await openDesktop('login-path', ' ')
      const lookup = vi.spyOn(desktop.environment, 'exec')

      const facts = await readPiApprovalFacts(desktop.approval, 'bash', input)

      expect(hostRewrite).toHaveBeenCalledExactlyOnceWith(input.command)
      expect(facts).not.toHaveProperty('rewrittenArgs')
      expect(lookup).not.toHaveBeenCalled()
    })

    it.each([input.command, 'printf "%s\\n" "$PATH" && ls -la'])(
      'keeps the rewrite when the Bash prefix makes rtk visible for %s',
      async (command) => {
        await openDesktop('login-path')
        const rewritten = command.replace('ls -la', 'rtk ls -la')
        hostRewrite.mockResolvedValueOnce(rewritten)
        const facts = await readPiApprovalFacts(desktop.approval, 'bash', { command })

        expect(facts.rewrittenArgs).toEqual({ command: rewritten })
        expect(await runBash(facts.rewrittenArgs!)).toMatchObject({
          structuredOutput: { exitCode: 0, output: expect.stringContaining('fixture RTK output') }
        })
      }
    )

    it('keeps the original command when changing directories would lose a relative rtk path', async () => {
      await openDesktop('relative-path')
      fs.mkdirSync(path.join(root, 'subdir'))
      fs.writeFileSync(path.join(root, 'subdir', 'subdir-marker.txt'), '')
      const original = { command: 'cd subdir && ls -la' }
      hostRewrite.mockResolvedValueOnce('cd subdir && rtk ls -la')
      expect(await runBash({ command: 'command -v rtk' })).toMatchObject({
        structuredOutput: { exitCode: 0, output: expect.stringContaining('relative-bin/rtk') }
      })

      const facts = await readPiApprovalFacts(desktop.approval, 'bash', original)
      expect(await runBash(facts.rewrittenArgs ?? original)).toMatchObject({
        structuredOutput: { exitCode: 0, output: expect.stringContaining('subdir-marker.txt') }
      })
      expect(facts).not.toHaveProperty('rewrittenArgs')
    })

    it.each([
      ['PATH=/usr/bin:/bin ls -la', true],
      ['env PATH=/usr/bin:/bin ls -la', false],
      ['export PATH=/usr/bin:/bin; pwd && ls -la', true],
      ['export "PATH"=/usr/bin:/bin; ls -la', true],
      ["export 'PATH'=/usr/bin:/bin; ls -la", true],
      ['PATH+=-missing; ls -la', true],
      ['bash -c "PATH=/usr/bin:/bin ls -la"', false]
    ])('skips the rewrite for %s even when rtk is visible at startup', async (command, execute) => {
      await openDesktop('login-path')
      expect(await runBash({ command: 'command -v rtk' })).toMatchObject({ structuredOutput: { exitCode: 0 } })
      hostRewrite.mockResolvedValueOnce(command.replace('ls -la', 'rtk ls -la'))
      const original = { command }
      const facts = await readPiApprovalFacts(desktop.approval, 'bash', original)
      const selected = facts.rewrittenArgs ?? original

      if (execute) expect(await runBash(selected)).toMatchObject({ structuredOutput: { exitCode: 0 } })
      expect(hostRewrite).not.toHaveBeenCalled()
      expect(facts).not.toHaveProperty('rewrittenArgs')
    })

    it('does not look up rtk when the host supplies no rewrite', async () => {
      await openDesktop()
      hostRewrite.mockResolvedValueOnce(null)
      const lookup = vi.spyOn(desktop.environment, 'exec')

      expect(await readPiApprovalFacts(desktop.approval, 'bash', input)).not.toHaveProperty('rewrittenArgs')
      expect(hostRewrite).toHaveBeenCalledExactlyOnceWith(input.command)
      expect(lookup).not.toHaveBeenCalled()
    })

    it.each(['timeout', 'rejection'])('keeps the original command on lookup %s', async (failure) => {
      await openDesktop()
      const lookup = vi.spyOn(desktop.environment, 'exec')
      if (failure === 'timeout') {
        lookup.mockResolvedValueOnce({ ok: false, error: new ExecutionError('timeout', 'fixture timeout') })
      } else {
        lookup.mockRejectedValueOnce(new Error('fixture lookup failure'))
      }

      const facts = await readPiApprovalFacts(desktop.approval, 'bash', input)
      expect(await runBash(facts.rewrittenArgs ?? input)).toMatchObject({
        structuredOutput: { exitCode: 0, output: expect.stringContaining('listing-marker.txt') }
      })
      expect(facts).not.toHaveProperty('rewrittenArgs')
    })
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
    mcpServerService.update(server.id, { disabledAutoApproveTools: [catalogTools[1].id] })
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
    const desktop = await prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL }, () => {})
    try {
      const dangerousPiName = buildPiMcpToolName(server.id, dangerousWrite)
      const safePiName = buildPiMcpToolName(server.id, safeRead)
      const facts = (name: string) => readPiApprovalFacts(desktop.approval, name, {})
      expect(dangerousPiName).toHaveLength(64)
      expect(desktop.mcp.metadata.get(dangerousPiName)).toMatchObject({ serverName: server.id, name: dangerousWrite })
      expect(desktop.mcp.metadata.get(safePiName)).toMatchObject({ serverName: server.id, name: safeRead })

      const restrictedFacts = {
        approvalRequired: true,
        nonBypassable: false,
        unattendedReason: MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL
      }
      expect(await facts(dangerousPiName)).toMatchObject(restrictedFacts)
      const initialSafe = await facts(safePiName)
      expect(initialSafe).toMatchObject({ approvalRequired: false })
      expect(initialSafe).not.toHaveProperty('unattendedReason')

      mcpServerService.update(server.id, { disabledAutoApproveTools: [] })
      const newlyAllowed = await facts(dangerousPiName)
      expect(newlyAllowed).toMatchObject({ approvalRequired: false })
      expect(newlyAllowed).not.toHaveProperty('unattendedReason')

      mcpServerService.update(server.id, { disabledAutoApproveTools: [safeRead] })
      expect(await facts(safePiName)).toMatchObject(restrictedFacts)
      expect(await facts('mcp__cherry_tools__web_search')).toMatchObject({
        autoApproved: true,
        approvalRequired: false
      })
      const knowledgeManage = await facts('mcp__cherry_tools__kb_manage')
      expect(knowledgeManage).toMatchObject({ approvalRequired: true })
      expect(knowledgeManage).not.toHaveProperty('unattendedReason')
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
    const reads = ['mcp__cherry_tools__kb_search', 'mcp__cherry_tools__kb_list', 'mcp__cherry_tools__kb_read']
    const manage = 'mcp__cherry_tools__kb_manage'
    const desktop = await prepareDurableDesktop(input, () => {})
    try {
      expect(desktop.agentConfig.tools).toMatchObject({
        remove: expect.arrayContaining(reads.map((name) => expect.objectContaining({ name })))
      })
      expect(await readPiApprovalFacts(desktop.approval, manage, {})).toMatchObject({
        disabled: false,
        approvalRequired: true
      })

      agentService.updateAgent(agent.id, { disabledTools: [] })
      await desktop.reconcile(input, true)
      for (const name of reads) {
        expect(await readPiApprovalFacts(desktop.approval, name, {})).toMatchObject({ disabled: true })
      }
    } finally {
      await desktop.close()
    }

    const reopened = await prepareDurableDesktop(input, () => {})
    try {
      expect(reopened.agentConfig.tools).toEqual({ remove: [] })
      for (const name of reads) {
        expect(await readPiApprovalFacts(reopened.approval, name, {})).toMatchObject({ disabled: false })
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
    const desktop = await prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL }, () => {})
    try {
      const removesRenderUi = {
        remove: expect.arrayContaining([expect.objectContaining({ name: 'mcp__cherry_tools__render_ui' })])
      }
      expect(desktop.agentConfig.tools).not.toMatchObject(removesRenderUi)
      expect(desktop.childAgentConfig.tools).toMatchObject(removesRenderUi)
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

    await expect(prepareDurableDesktop(input, () => {})).rejects.toThrow(
      t('agent.session.pi.legacy_tool_policy_unresolved')
    )

    agentService.updateAgent(agent.id, { disabledTools: ['legacy-dsh:mcp__cherry-tools__agent_create'] })
    const desktop = await prepareDurableDesktop(input, () => {})
    try {
      expect(desktop.agentConfig.tools).toMatchObject({
        remove: expect.arrayContaining([expect.objectContaining({ name: 'mcp__cherry_tools__agent_create' })])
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
    const desktop = await prepareDurableDesktop(input, () => {})
    try {
      agentService.updateAgent(agent.id, { disabledTools: ['legacy-dsh:mcp__old-cherry-tools__agent_create'] })
      await expect(desktop.reconcile(input, active)).rejects.toThrow(
        t('agent.session.pi.legacy_tool_policy_unresolved')
      )
      expect(await readPiApprovalFacts(desktop.approval, 'mcp__cherry_tools__agent_create', {})).toMatchObject({
        disabled: true
      })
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
    const desktop = await prepareDurableDesktop({ sessionId: session.id, agentId: agent.id, modelId: MODEL }, () => {})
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
    const native = await Harness.open(new MemoryStorage(), { registry: desktop.registry, models }, BACKGROUND_CONTEXT)
    try {
      const conversation = await native.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: { ...desktop.agentConfig, model: { provider: 'faux', modelId: 'faux-1' } }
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

  it('builds an isolated childAgentConfig with only workspace context and cwd', async () => {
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
      () => {},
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
        'cwd'
      ])
      expect(rootExtensions.map((extension) => extension.name)).not.toContain('ns-1/cherry.desktop-child')
      expect(desktop.agentConfig.instructions).toContain('Introduce yourself to the user')

      expect(childDesktop?.sections?.map((section) => section.key)).toEqual(['project_context', 'cwd'])
      expect(childExtensions.map((extension) => extension.name)).not.toContain('ns-1/cherry.desktop')
      expect(desktop.childAgentConfig.instructions).toBeNull()
      expect(desktop.childAgentConfig.cwd).toBe(workspaceDir)
    } finally {
      await desktop.close()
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
      return prepareDurableDesktop({ sessionId: session.id, agentId, modelId: MODEL }, () => {})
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

  it('wires maxTurns and compaction settings from unified agent configuration and clears when unset', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.threshold_percent', 80)

    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const configured = agentService.createAgentWithId('configured-durable', {
      type: 'pi-durable',
      name: 'Configured',
      model: MODEL,
      configuration: {
        enable_max_tool_calls: true,
        max_tool_calls: 7,
        context_settings: {
          compress: { thresholdPercent: 75 }
        }
      }
    })
    const configuredSession = agentSessionService.create({
      agentId: configured.id,
      name: 'Configured Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const configuredDesktop = await prepareDurableDesktop(
      { sessionId: configuredSession.id, agentId: configured.id, modelId: MODEL },
      () => {}
    )
    try {
      expect(configuredDesktop.agentConfig.maxTurns).toBe(7)
      // DEFAULT_AGENT_CONTEXT_WINDOW is 256_000 -> 25% reserveTokens = 64_000
      expect(configuredDesktop.agentConfig.compaction).toEqual({
        enabled: true,
        reserveTokens: 64_000
      })
      expect(configuredDesktop.childAgentConfig.maxTurns).toBeUndefined()
      expect(configuredDesktop.childAgentConfig.compaction).toBeUndefined()
    } finally {
      await configuredDesktop.close()
    }

    const plain = agentService.createAgentWithId('unconfigured-durable', {
      type: 'pi-durable',
      name: 'Plain',
      model: MODEL,
      configuration: {}
    })
    const plainSession = agentSessionService.create({
      agentId: plain.id,
      name: 'Plain Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const plainDesktop = await prepareDurableDesktop(
      { sessionId: plainSession.id, agentId: plain.id, modelId: MODEL },
      () => {}
    )
    try {
      expect(plainDesktop.agentConfig.maxTurns).toBeNull()
      expect(plainDesktop.agentConfig.compaction).toBeNull()
    } finally {
      await plainDesktop.close()
    }
  })

  it('mounts active non-browser MCP tools deferred behind tool_search when mcp_mode is auto and omits them when disabled', async () => {
    const activeServer = mcpServerService.create({ name: 'Auto Server', isActive: true })
    const inactiveServer = mcpServerService.create({ name: 'Inactive Server', isActive: false })
    catalogTools = [
      {
        id: buildMcpToolWireId({ serverId: activeServer.id, serverName: activeServer.name, toolName: 'auto_tool' }),
        name: 'auto_tool',
        serverId: activeServer.id,
        serverName: activeServer.name,
        type: 'mcp',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        id: buildMcpToolWireId({
          serverId: inactiveServer.id,
          serverName: inactiveServer.name,
          toolName: 'inactive_tool'
        }),
        name: 'inactive_tool',
        serverId: inactiveServer.id,
        serverName: inactiveServer.name,
        type: 'mcp',
        inputSchema: { type: 'object', properties: {} }
      }
    ]
    const workspace = agentWorkspaceService.findOrCreateByPath(root)

    const autoAgent = agentService.createAgentWithId('mcp-auto-agent', {
      type: 'pi-durable',
      name: 'Auto MCP Agent',
      model: MODEL,
      mcps: [],
      configuration: { mcp_mode: 'auto' }
    })
    const autoSession = agentSessionService.create({
      agentId: autoAgent.id,
      name: 'Auto MCP Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const autoDesktop = await prepareDurableDesktop(
      { sessionId: autoSession.id, agentId: autoAgent.id, modelId: MODEL },
      () => {}
    )
    try {
      const autoToolName = buildPiMcpToolName(activeServer.id, 'auto_tool')
      const inactiveToolName = buildPiMcpToolName(inactiveServer.id, 'inactive_tool')
      const registered = autoDesktop.mcp.extension.tools ?? []
      expect(registered.find((t) => t.name === autoToolName)).toMatchObject({ deferred: true })
      expect(registered.find((t) => t.name === inactiveToolName)).toBeUndefined()
      expect(
        (Array.isArray(autoDesktop.agentConfig.extensions) ? autoDesktop.agentConfig.extensions : []).flatMap((ext) =>
          (ext.tools ?? []).map((t) => t.name)
        )
      ).toContain('tool_search')
    } finally {
      await autoDesktop.close()
    }

    const disabledAgent = agentService.createAgentWithId('mcp-disabled-agent', {
      type: 'pi-durable',
      name: 'Disabled MCP Agent',
      model: MODEL,
      mcps: [activeServer.id],
      configuration: { mcp_mode: 'disabled' }
    })
    const disabledSession = agentSessionService.create({
      agentId: disabledAgent.id,
      name: 'Disabled MCP Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const disabledDesktop = await prepareDurableDesktop(
      { sessionId: disabledSession.id, agentId: disabledAgent.id, modelId: MODEL },
      () => {}
    )
    try {
      const autoToolName = buildPiMcpToolName(activeServer.id, 'auto_tool')
      expect((disabledDesktop.mcp.extension.tools ?? []).find((t) => t.name === autoToolName)).toBeUndefined()
    } finally {
      await disabledDesktop.close()
    }
  })
})
