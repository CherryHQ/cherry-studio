import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as SkillServiceModule from '@main/ai/skills/SkillService'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

const mocks = vi.hoisted(() => ({
  gatewayOrigin: 'http://127.0.0.1:9000',
  getSession: vi.fn(),
  getAgent: vi.fn(),
  getProvider: vi.fn(),
  getModel: vi.fn(),
  getApiKeysForRuntime: vi.fn(),
  listSkills: vi.fn(),
  listLocalSkillPaths: vi.fn(),
  getInstalledSkillDirectory: vi.fn(),
  findMcp: vi.fn(),
  listTools: vi.fn(),
  warmToolsCache: vi.fn(),
  getInstructions: vi.fn(),
  findBySessionId: vi.fn(),
  getTurnTrustedNotifyChannels: vi.fn(),
  isRunSession: vi.fn(() => false),
  listChannelLinkedAgentIds: vi.fn(() => [] as string[]),
  hasBoundChannel: vi.fn(() => false)
}))

vi.mock('@main/ai/agents/builtin/BuiltinAgentProvisioner', () => ({
  getBuiltinAgentPluginDirectory: () => '/support',
  loadBuiltinAgentDefinition: () => ({ skills: ['cherry-assistant-guide', 'cherry-studio-feedback'] })
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const get = result.application.getContainer().get.bind(result.application.getContainer())
  result.application.get.mockImplementation((name: string) => {
    if (name === 'ApiGatewayService') return { getInternalGatewayOrigin: () => mocks.gatewayOrigin }
    if (name === 'McpCatalogService') return { listTools: mocks.listTools, warmToolsCache: mocks.warmToolsCache }
    if (name === 'McpRuntimeService') return { getConnectedServerInstructions: mocks.getInstructions }
    if (name === 'AgentSessionRuntimeService')
      return { getTurnTrustedNotifyChannels: mocks.getTurnTrustedNotifyChannels }
    return get(name)
  })
  return result
})
vi.mock('@data/services/AgentSessionService', () => ({ agentSessionService: { getById: mocks.getSession } }))
vi.mock('@data/services/AgentService', () => ({ agentService: { getAgent: mocks.getAgent } }))
vi.mock('@data/services/AgentTaskRunService', () => ({
  agentTaskRunService: { isRunSession: mocks.isRunSession }
}))
vi.mock('@data/services/ProviderService', () => ({
  providerService: { getByProviderId: mocks.getProvider, getApiKeysForRuntime: mocks.getApiKeysForRuntime }
}))
vi.mock('@data/services/ModelService', () => ({ modelService: { getByKey: mocks.getModel } }))
vi.mock('@data/services/McpServerService', () => ({ mcpServerService: { findByIdOrName: mocks.findMcp } }))
vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: {
    findBySessionId: mocks.findBySessionId,
    listChannelLinkedAgentIds: mocks.listChannelLinkedAgentIds,
    hasBoundChannel: mocks.hasBoundChannel
  }
}))
vi.mock('@main/ai/skills/SkillService', () => ({
  skillService: {
    list: mocks.listSkills,
    listLocalSkillPaths: mocks.listLocalSkillPaths,
    getInstalledSkillDirectory: mocks.getInstalledSkillDirectory
  }
}))
const { capturePiConnectionSnapshot } = await import('./piConnectionSignature')
const { MAX_AGENT_MCP_WARM_TIMEOUT_MS, warmAgentMcpToolCatalogs } = await import('../agentMcpServers')

const agent = {
  id: 'agent-1',
  type: 'pi-durable',
  model: 'provider::model',
  mcps: ['mcp-1'],
  knowledgeBaseIds: [],
  configuration: { permission_mode: 'acceptEdits' }
} as unknown as AgentEntity

beforeEach(() => {
  mocks.getInstructions.mockReturnValue(undefined)
  mocks.getAgent.mockReturnValue(agent)
  mocks.getSession.mockReturnValue({
    id: 'session-1',
    agentId: 'agent-1',
    workspaceId: 'workspace-1',
    workspace: { id: 'workspace-1', path: '/workspace', type: 'user' }
  })
  mocks.getProvider.mockReturnValue({ id: 'provider', updatedAt: 1 })
  mocks.getModel.mockReturnValue({ id: 'provider::model', updatedAt: 1 })
  mocks.getApiKeysForRuntime.mockReturnValue([{ id: 'key-1', key: 'secret', enabled: true }])
  mocks.listSkills.mockResolvedValue([{ id: 'skill-1', isEnabled: true, updatedAt: 1 }])
  mocks.listLocalSkillPaths.mockResolvedValue([])
  mocks.getInstalledSkillDirectory.mockImplementation((skill: { folderName: string }) => `/skills/${skill.folderName}`)
  mocks.findMcp.mockReturnValue({ id: 'mcp-1', name: 'server', updatedAt: 1 })
  mocks.listTools.mockReturnValue([{ name: 'search', inputSchema: { type: 'object' } }])
  mocks.findBySessionId.mockReturnValue(null)
  mocks.listChannelLinkedAgentIds.mockReturnValue([])
  mocks.hasBoundChannel.mockReturnValue(false)
  MockMainPreferenceServiceUtils.setPreferenceValue('agent.language', null)
  mocks.getTurnTrustedNotifyChannels.mockReturnValue(undefined)
})

describe('capturePiConnectionSnapshot', () => {
  it('invalidates a warm local agent when the per-slot or input limit changes without mutating the catalog', async () => {
    const bundle = 'qwen3.5-4b-q4_k_m'
    const id = 'local-llm::qwen3.5-4b-q4_k_m'
    const model = { id, providerId: 'local-llm', contextWindow: 262144 }
    mocks.getProvider.mockReturnValue({ id: 'local-llm' })
    mocks.getModel.mockReturnValue(model)
    const snapshot = (contextSize: number, maxInputTokens = 0) => {
      MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
        'feature.local_model.chat_settings': {
          [bundle]: { contextSize, maxInputTokens, temperature: 0.7, topK: 20, topP: 0.9 }
        }
      })
      return capturePiConnectionSnapshot('session-1', agent.id, id)
    }
    const first = await snapshot(32768)
    const second = await snapshot(65536)
    const limited = await snapshot(65536, 24576)
    expect([first, second, limited].map(({ model }) => model.contextWindow)).toEqual([32768, 65536, 24576])
    expect(new Set([first.signature, second.signature, limited.signature]).size).toBe(3)
    expect(model.contextWindow).toBe(262144)
  })

  // AC6: the result check is part of the connection, so a session that becomes a run session rebuilds.
  it('reports and signs whether the session is a task run session', async () => {
    const conversation = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    mocks.isRunSession.mockReturnValue(true)
    const run = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')

    expect(mocks.isRunSession).toHaveBeenCalledWith('session-1')
    expect([conversation.taskRunResult, run.taskRunResult]).toEqual([false, true])
    expect(run.signature).not.toBe(conversation.signature)
    mocks.isRunSession.mockReturnValue(false)
  })

  it.each([
    'mcp__schedules__cron',
    'mcp__cherry-tools__cron',
    'mcp__cherry_tools__cron',
    'mcp__cherryTools__cron',
    'mcp__schedules__*',
    'mcp__cherry-tools__*',
    'mcp__*'
  ])('omits guidance for a disabled scheduling tool (%s)', async (rule) => {
    mocks.getAgent.mockReturnValue({ ...agent, disabledTools: [rule] })
    const snapshot = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(snapshot.mcpInstructions ?? '').not.toContain('cron')
  })

  it('uses the current Agent restrictions after catalog discovery and keeps that scope for the connection', async () => {
    mocks.warmToolsCache.mockImplementationOnce(async () => {
      mocks.getAgent.mockReturnValue({ ...agent, disabledTools: ['mcp__knowledge__*'] })
    })
    const snapshot = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model', ['selected'], true)
    expect(snapshot.builtinMcp.allowsTool('knowledge', 'kb_list')).toBe(false)
    expect(snapshot.mcpInstructions ?? '').not.toContain('kb_list')
    mocks.getAgent.mockReturnValue(agent)
    const next = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model', ['selected'])
    expect(next.builtinMcp.allowsTool('knowledge', 'kb_list')).toBe(true)
    expect(next.mcpInstructions).toContain('kb_list')
    expect(next.signature).not.toBe(snapshot.signature)
  })

  it('reuses a warm session for live approval changes but rebuilds for tool changes', async () => {
    const signature = async () =>
      (await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')).signature
    const before = await signature()
    mockBuiltinPlugins([], { 'builtin.web-search': { tools: { mcp: { web_search: { autoApprove: false } } } } })
    expect(await signature()).toBe(before)
    mockBuiltinPlugins([], { 'builtin.web-search': { tools: { mcp: { web_search: { enabled: false } } } } })
    expect(await signature()).not.toBe(before)
  })

  it('rebuilds when a bundled role skill disappears even if its tools stay enabled', async () => {
    mocks.getAgent.mockReturnValue({ ...agent, configuration: { builtin_role: 'support' } })
    const signature = async () =>
      (await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')).signature
    const before = await signature()
    mocks.listLocalSkillPaths.mockResolvedValue(['/workspace/unrelated'])
    expect(await signature()).toBe(before)
    mockBuiltinPlugins([], { 'builtin.app': { disabledSkills: ['cherry-studio-feedback'] } })
    expect(await signature()).not.toBe(before)
  })

  it('ignores changes to unmounted knowledge and doctor tools', async () => {
    const signature = async () =>
      (await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')).signature
    const before = await signature()
    mockBuiltinPlugins(['builtin.knowledge'], { 'builtin.app': { tools: { mcp: { doctor_fix: { enabled: false } } } } })
    expect(await signature()).toBe(before)
  })

  it('limits plugin guidance to the selected bases and permitted tools across warm connections', async () => {
    mocks.getAgent.mockReturnValue({
      ...agent,
      disabledTools: ['mcp__web-search__web_search', 'mcp__knowledge__kb_search']
    })
    const snapshot = (bases: string[]) => capturePiConnectionSnapshot('session-1', agent.id, 'provider::model', bases)
    const unbound = await snapshot([])
    expect(unbound.mcpInstructions).not.toContain('kb_')
    expect(unbound.mcpInstructions).not.toContain('tools available in this session')
    const scoped = await snapshot(['selected'])
    expect(scoped.mcpInstructions).not.toMatch(/kb_|web_search|cherry-knowledge-base/)
    mockBuiltinPlugins(['builtin.web-search'])
    try {
      const disabled = await snapshot(['selected'])
      expect(disabled.signature).not.toBe(scoped.signature)
      expect(disabled.mcpInstructions).not.toContain('web_fetch')
      expect(disabled.mcpInstructions).not.toContain('tools available in this session')
    } finally {
      mockBuiltinPlugins([])
    }
  })

  it.each(['builtin.app', 'builtin.files', 'builtin.workspace', 'builtin.extensions'])(
    'rebuilds cached servers when %s changes without a skill list change',
    async (id) => {
      const snapshot = () => capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
      const before = await snapshot()
      mockBuiltinPlugins([id])
      try {
        expect((await snapshot()).signature).not.toBe(before.signature)
      } finally {
        mockBuiltinPlugins([])
      }
    }
  )
  it('drops scheduling guidance and rebuilds after Schedules is disabled', async () => {
    const enabled = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(enabled.mcpInstructions).toContain('cron')
    mockBuiltinPlugins(['builtin.schedules'])
    try {
      const disabled = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
      expect(disabled.signature).not.toBe(enabled.signature)
      expect(disabled.mcpInstructions ?? '').not.toContain('cron')
    } finally {
      mockBuiltinPlugins([])
    }
  })

  it('retains knowledge guidance only while the referenced tool is available', async () => {
    const snapshot = () => capturePiConnectionSnapshot('session-1', agent.id, 'provider::model', ['selected'])
    mockBuiltinPlugins([], { 'builtin.knowledge': { tools: { mcp: { kb_search: { enabled: false } } } } })
    expect((await snapshot()).mcpInstructions).toContain('Use kb_list')
    mockBuiltinPlugins([], { 'builtin.knowledge': { tools: { mcp: { kb_list: { enabled: false } } } } })
    expect((await snapshot()).mcpInstructions ?? '').not.toContain('Use kb_list')
  })

  it('keeps live external approval settings out of the signature', async () => {
    const snapshot = () => capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    const before = await snapshot()
    mocks.findMcp.mockReturnValue({
      id: 'mcp-1',
      name: 'server',
      updatedAt: 1,
      toolSettings: { search: { autoApprove: false } }
    })
    const after = await snapshot()
    expect(after.signature).toBe(before.signature)
    expect(after.mcpServerSnapshots.get('mcp-1')?.toolSettings?.search.autoApprove).toBe(false)
    mocks.listTools.mockReturnValue([])
    expect((await snapshot()).signature).not.toBe(after.signature)
  })

  it('rebuilds a warm connection when server instructions arrive or disappear', async () => {
    const cold = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    mocks.getInstructions.mockReturnValue({
      serverId: 'mcp-1',
      serverName: 'server',
      text: 'Read before writing.',
      truncated: false
    })
    const connected = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(connected.mcpInstructions).toContain('Read before writing.')
    expect(connected.signature).not.toBe(cold.signature)
    mocks.getInstructions.mockReturnValue(undefined)
    const disconnected = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(disconnected.mcpInstructions).toBe(cold.mcpInstructions)
    expect(disconnected.signature).not.toBe(connected.signature)
  })

  it('ignores the live permission mode but covers every reconcilable external input', async () => {
    const baseline = (await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')).signature
    mocks.getAgent.mockReturnValueOnce({
      ...agent,
      configuration: { ...agent.configuration, permission_mode: 'bypassPermissions' }
    })
    const withPermissionChange = (await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')).signature
    expect(withPermissionChange).toBe(baseline)

    const mutations = [
      () => mocks.getAgent.mockReturnValueOnce({ ...agent, disabledTools: ['bash'] }),
      () =>
        mocks.getSession.mockReturnValueOnce({
          id: 'session-1',
          agentId: 'agent-1',
          workspaceId: 'workspace-2',
          workspace: { id: 'workspace-2', path: '/other', type: 'user' }
        }),
      () => mocks.getProvider.mockReturnValueOnce({ id: 'provider', updatedAt: 2 }),
      () => mocks.getModel.mockReturnValueOnce({ id: 'provider::model', updatedAt: 2 }),
      () => mocks.getApiKeysForRuntime.mockReturnValueOnce([{ id: 'key-2', key: 'rotated', enabled: true }]),
      () => mocks.listSkills.mockResolvedValueOnce([{ id: 'skill-2', isEnabled: true, updatedAt: 1 }]),
      () => mocks.listLocalSkillPaths.mockResolvedValueOnce(['/workspace/.agents/skills/review']),
      () => mocks.findMcp.mockReturnValueOnce({ id: 'mcp-1', name: 'server', updatedAt: 2 }),
      () => mocks.listTools.mockReturnValueOnce([{ name: 'changed' }]),
      () => mocks.findBySessionId.mockReturnValueOnce({ id: 'channel-1', agentId: agent.id }),
      // Rebuild fact: a language change must invalidate the warm connection so the new
      // language instruction is baked into the next system prompt.
      () =>
        mocks.getAgent.mockReturnValueOnce({
          ...agent,
          configuration: { ...agent.configuration, language: 'Thai' }
        }),
      () =>
        mocks.getAgent.mockReturnValueOnce({
          ...agent,
          configuration: { ...agent.configuration, subagent_context: 'inherit' }
        }),
      // Rebuild fact via the global preference alone: the Agent is unchanged, only
      // `agent.language` moves — this input is not hashed through agent.configuration.
      () => MockMainPreferenceServiceUtils.setPreferenceValue('agent.language', 'English')
    ]

    for (const mutate of mutations) {
      mutate()
      await expect(capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')).resolves.not.toMatchObject({
        signature: baseline
      })
    }
  })

  it('rebuilds a warm connection when only Responses summary permission changes', async () => {
    const provider = {
      id: 'provider',
      updatedAt: 1,
      endpointConfigs: { 'openai-responses': { dialect: { reasoningSummary: false } } }
    }
    mocks.getProvider.mockReturnValue(provider)
    const before = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    mocks.getProvider.mockReturnValue({
      ...provider,
      endpointConfigs: { 'openai-responses': { dialect: { reasoningSummary: true } } }
    })
    const after = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')

    expect(after.signature).not.toBe(before.signature)
  })

  it('returns the exact provider, model, skills, MCP, and channel facts signed by the snapshot', async () => {
    mocks.listSkills.mockResolvedValue([{ id: 'skill-1', folderName: 'pdf', isEnabled: true }])
    mocks.listLocalSkillPaths.mockResolvedValue(['/workspace/.agents/skills/review'])
    mocks.findBySessionId.mockReturnValue({ id: 'channel-1', type: 'telegram', agentId: agent.id })

    const snapshot = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')

    expect(snapshot).toMatchObject({
      provider: { id: 'provider' },
      model: { id: 'provider::model' },
      additionalSkillPaths: ['/skills/pdf', '/workspace/.agents/skills/review'],
      linkedChannel: { id: 'channel-1', type: 'telegram' }
    })
    expect(snapshot.mcpServerSnapshots.get('mcp-1')).toMatchObject({ id: 'mcp-1', name: 'server' })
  })

  it.each(['Release Notes', '..archive'])(
    'passes the installed directory of an enabled local Skill (%s)',
    async (folderName) => {
      const library = await mkdtemp(path.join(os.tmpdir(), 'pi-managed-skills-'))
      const descriptor = '---\nname: release-notes\ndescription: Writes release notes\n---\n# Release notes'
      const getPath = vi.mocked(application.getPath).getMockImplementation()!
      const pathSpy = vi
        .spyOn(application, 'getPath')
        .mockImplementation((key, filename) => (key === 'feature.agents.skills' ? library : getPath(key, filename)))
      try {
        const directory = path.join(library, folderName)
        await mkdir(directory)
        await writeFile(path.join(directory, 'SKILL.md'), descriptor)
        const { skillService } = await vi.importActual<typeof SkillServiceModule>('@main/ai/skills/SkillService')
        mocks.getInstalledSkillDirectory.mockImplementationOnce(
          skillService.getInstalledSkillDirectory.bind(skillService)
        )
        mocks.listSkills.mockResolvedValueOnce([{ id: 'local-skill', source: 'local', folderName, isEnabled: true }])

        const snapshot = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
        const [runtimeDirectory] = snapshot.additionalSkillPaths
        await expect(readFile(path.join(runtimeDirectory, 'SKILL.md'), 'utf8')).resolves.toBe(descriptor)
      } finally {
        pathSpy.mockRestore()
        await rm(library, { recursive: true, force: true })
      }
    }
  )

  it('resolves an enabled package-backed plugin Skill directly from feature.plugins.packages', async () => {
    const packagesRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-plugin-skills-'))
    const descriptor = '---\nname: acme-lint\ndescription: Runs lint rules\n---\n# Acme lint'
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    const pathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key, filename) =>
        key === 'feature.plugins.packages'
          ? filename
            ? path.join(packagesRoot, filename)
            : packagesRoot
          : getPath(key, filename)
      )
    try {
      const directory = path.join(packagesRoot, 'acme-tools', 'skills', 'lint')
      await mkdir(directory, { recursive: true })
      await writeFile(path.join(directory, 'SKILL.md'), descriptor)
      const { skillService } = await vi.importActual<typeof SkillServiceModule>('@main/ai/skills/SkillService')
      mocks.getInstalledSkillDirectory.mockImplementationOnce(
        skillService.getInstalledSkillDirectory.bind(skillService)
      )
      mocks.listSkills.mockResolvedValueOnce([
        {
          id: 'plugin-skill',
          source: 'plugin',
          sourcePluginId: 'acme-tools',
          sourcePluginSkillPath: 'skills/lint',
          folderName: 'acme-tools--lint',
          isEnabled: true
        }
      ])

      const snapshot = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
      expect(snapshot.additionalSkillPaths).toEqual([path.resolve(directory)])
      await expect(readFile(path.join(snapshot.additionalSkillPaths[0], 'SKILL.md'), 'utf8')).resolves.toBe(descriptor)
    } finally {
      pathSpy.mockRestore()
      await rm(packagesRoot, { recursive: true, force: true })
    }
  })

  it('signs current turn notification recipients independent of input order', async () => {
    mocks.getTurnTrustedNotifyChannels.mockReturnValue([
      { id: 'channel-2', type: 'feishu' },
      { id: 'channel-1', type: 'telegram' }
    ])
    const first = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    mocks.getTurnTrustedNotifyChannels.mockReturnValue([
      { id: 'channel-1', type: 'telegram' },
      { id: 'channel-2', type: 'feishu' }
    ])
    const reordered = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    mocks.getTurnTrustedNotifyChannels.mockReturnValue([{ id: 'channel-3', type: 'telegram' }])
    const changed = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')

    expect(reordered.signature).toBe(first.signature)
    expect(changed.signature).not.toBe(first.signature)
  })

  it('does not rebuild when unrelated source-channel fields change', async () => {
    mocks.findBySessionId.mockReturnValue({
      id: 'channel-1',
      type: 'telegram',
      agentId: agent.id,
      name: 'Before',
      activeChatIds: ['chat-1']
    })
    const first = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    mocks.findBySessionId.mockReturnValue({
      id: 'channel-1',
      type: 'telegram',
      agentId: agent.id,
      name: 'After',
      activeChatIds: ['chat-1', 'chat-2']
    })

    const changed = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')

    expect(changed.signature).toBe(first.signature)
  })

  it('does not attach a session link owned by another agent', async () => {
    mocks.findBySessionId.mockReturnValue({ id: 'channel-1', agentId: 'agent-2' })

    await expect(capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')).resolves.toMatchObject({
      linkedChannel: null
    })
  })

  it.each([
    ['Agent browser control', 'app.browser.agent_control.enabled'],
    ['the inline UI switch', 'chat.gen_ui.enabled']
  ] as const)('invalidates cached tools when %s changes', async (_name, key) => {
    MockMainPreferenceServiceUtils.setPreferenceValue(key, false)
    const disabled = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    MockMainPreferenceServiceUtils.setPreferenceValue(key, true)
    const enabled = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(enabled.signature).not.toBe(disabled.signature)
    MockMainPreferenceServiceUtils.setPreferenceValue(key, false)
    expect((await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')).signature).toBe(
      disabled.signature
    )
  })

  it('serves a session model override after the agent default is cleared', async () => {
    mocks.getAgent.mockReturnValue({ ...agent, model: null })

    const snapshot = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')

    expect(snapshot.model).toMatchObject({ id: 'provider::model' })
  })

  it('still rejects a modelless agent when no session override is passed', async () => {
    mocks.getAgent.mockReturnValue({ ...agent, model: null })

    await expect(capturePiConnectionSnapshot('session-1', agent.id)).rejects.toThrow('Invalid Pi session snapshot')
  })

  it('rebuilds when the recorded shared-profile source stops being eligible or the recipient becomes channel-bound', async () => {
    const recipient = { ...agent, configuration: { shared_user_profile_source_agent_id: 'source-agent' } }
    const source = { id: 'source-agent', configuration: {} }
    const withSource = (id: string) => (id === 'source-agent' ? source : recipient)
    mocks.getAgent.mockImplementation(withSource)

    const eligible = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')

    // Source trashed: `getAgent` no longer returns it, so eligibility flips
    // and the warm connection must not keep presenting its profile.
    mocks.getAgent.mockImplementation((id: string) => (id === 'source-agent' ? undefined : recipient))
    const ineligible = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(ineligible.signature).not.toBe(eligible.signature)
    // The policy fact is structural, so the warm-connection reconcile must
    // rebuild rather than reuse the snapshot signature for a catalog sync.
    expect(ineligible.structuralSignature).not.toBe(eligible.structuralSignature)

    mocks.getAgent.mockImplementation(withSource)
    mocks.hasBoundChannel.mockReturnValue(true)
    const bound = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(bound.signature).not.toBe(eligible.signature)
    expect(bound.structuralSignature).not.toBe(eligible.structuralSignature)
    mocks.hasBoundChannel.mockReturnValue(false)
    mocks.getAgent.mockReturnValue(agent)
  })

  it('hands the global Context Management threshold to an ordinary session', async () => {
    const initial = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(initial.compactionPercent).toBe(80)

    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.threshold_percent', 60)
    const lowered = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(lowered.compactionPercent).toBe(60)
    expect(lowered.signature).not.toBe(initial.signature)

    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.threshold_percent', 80)
  })

  it('leaves the threshold unset while context management or auto-compression is off', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', false)
    const compressOff = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(compressOff.compactionPercent).toBeUndefined()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', true)

    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', false)
    const contextOff = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(contextOff.compactionPercent).toBeUndefined()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', true)
  })

  it('keeps the object connection when the unrelated HTTP listener changes', async () => {
    const before = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    mocks.gatewayOrigin = 'http://127.0.0.1:9001'
    const after = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(after.signature).toBe(before.signature)
  })

  // Catches app-only MCP tools leaking into the Pi model connection signature.
  it('lists external MCP tools for the model audience with disabled tools excluded', async () => {
    mocks.listTools.mockClear()
    await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model')
    expect(mocks.listTools).toHaveBeenCalledWith('mcp-1', { audience: 'model', includeDisabled: false })
  })

  it('bounds catalog warming and reports still-connecting servers as pending', async () => {
    const hung = Promise.withResolvers<void>()
    mocks.warmToolsCache.mockImplementationOnce(() => hung.promise)
    const started = Date.now()
    try {
      const snapshot = await capturePiConnectionSnapshot('session-1', agent.id, 'provider::model', undefined, {
        timeoutMs: 25
      })
      expect(Date.now() - started).toBeLessThan(2_000)
      expect([...(snapshot.pendingMcpServerIds ?? [])]).toEqual(['mcp-1'])
      expect(snapshot.mcpWarmPromises?.has('mcp-1')).toBe(true)
    } finally {
      hung.resolve()
    }
  })

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, MAX_AGENT_MCP_WARM_TIMEOUT_MS + 1])(
    'rejects invalid warmAgentMcpToolCatalogs timeoutMs (%s)',
    async (timeoutMs) => {
      await expect(warmAgentMcpToolCatalogs(['mcp-1'], { timeoutMs })).rejects.toThrow(RangeError)
    }
  )
})
