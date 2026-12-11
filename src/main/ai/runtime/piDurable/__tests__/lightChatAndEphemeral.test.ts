import fs from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { normalizeContext } from '@earendil-works/pi-ai'
import type * as PiCodemode from '@earendil-works/pi-codemode'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import type { TextStreamPart, ToolSet } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { createAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import type { AiSingleStepStreamInput, AiSingleStepStreamResult } from '@main/ai/AiService'
import { getShellEnv } from '@main/utils/shellEnv'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { ENDPOINT_TYPE, type Model, ModelSchema } from '@shared/data/types/model'
import { type Provider, ProviderSchema } from '@shared/data/types/provider'
import { getRawModelId } from '@shared/utils/model'

import { prepareDurableDesktop } from '../durableDesktop'
import { buildDurablePrompt } from '../durablePrompt'
import { readDurableRequest, saveDurableRequest } from '../durableRequest'
import { prepareDurableSandbox } from '../durableSandbox'
import type * as DurableSandbox from '../durableSandbox'
import { createEphemeralPiDurableSession, type EphemeralSessionEvent } from '../ephemeralSession'
import { createPiGatewayModelBinding } from '../gatewayModelBinding'
import { capturePiConnectionSnapshot } from '../piConnectionSignature'
import { loadPiSdk } from '../piSdk'

const hoisted = vi.hoisted(() => ({
  codemodeConstructed: 0
}))

vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(async (): Promise<Record<string, string>> => ({ PATH: '/usr/bin:/bin' })),
  getPathFromEnvironment: vi.fn(() => undefined)
}))

vi.mock('../durableSandbox', async (original) => {
  const actual = await original<typeof DurableSandbox>()
  return {
    ...actual,
    prepareDurableSandbox: vi.fn(actual.prepareDurableSandbox)
  }
})

vi.mock('@earendil-works/pi-codemode', async (original) => {
  const actual = await original<typeof PiCodemode>()
  class SpyCodemodeSandbox extends actual.CodemodeSandbox {
    constructor(...args: ConstructorParameters<typeof actual.CodemodeSandbox>) {
      super(...args)
      hoisted.codemodeConstructed += 1
    }
  }
  return {
    ...actual,
    CodemodeSandbox: SpyCodemodeSandbox
  }
})

const TEST_MODEL_ID = 'wire::default-model'

function registerGatewayModels(dbh: ReturnType<typeof setupTestDatabase>, provider: Provider, models: Model[]) {
  dbh.db
    .insert(userProviderTable)
    .values({
      providerId: provider.id,
      name: provider.name,
      isEnabled: true,
      apiKeys: [{ id: 'fixture-key-1', key: 'fixture-secret', isEnabled: true }],
      defaultChatEndpoint: provider.defaultChatEndpoint,
      endpointConfigs: provider.endpointConfigs,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(userModelTable)
    .values(
      models.map((model, index) => ({
        id: model.id,
        providerId: provider.id,
        modelId: getRawModelId(model),
        name: model.name,
        capabilities: model.capabilities,
        endpointTypes: model.endpointTypes,
        maxOutputTokens: model.maxOutputTokens,
        supportsStreaming: model.supportsStreaming,
        isEnabled: true,
        orderKey: `a${index}`
      }))
    )
    .run()
}

function makeTextFullStream(
  chunks: string[],
  options?: { delayMs?: number; signal?: AbortSignal }
): AsyncIterable<TextStreamPart<ToolSet>> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'start' }
      yield { type: 'text-start', id: 'txt-1' }
      for (const chunk of chunks) {
        if (options?.signal?.aborted) {
          yield { type: 'abort', reason: options.signal.reason } as unknown as TextStreamPart<ToolSet>
          return
        }
        if (options?.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs))
        }
        if (options?.signal?.aborted) {
          yield { type: 'abort', reason: options.signal.reason } as unknown as TextStreamPart<ToolSet>
          return
        }
        yield { type: 'text-delta', id: 'txt-1', text: chunk }
      }
      yield { type: 'text-end', id: 'txt-1' }
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        rawFinishReason: 'stop',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokenDetails: { reasoningTokens: 0 }
        },
        response: { id: 'resp-1', modelId: 'default-model', timestamp: new Date() },
        warnings: [],
        providerMetadata: undefined
      } as unknown as TextStreamPart<ToolSet>
      yield {
        type: 'finish',
        finishReason: 'stop',
        rawFinishReason: 'stop',
        totalUsage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokenDetails: { reasoningTokens: 0 }
        }
      } as unknown as TextStreamPart<ToolSet>
    }
  }
}

describe('Pi Durable light-chat, inference forwarding, and ephemeral session', () => {
  const dbh = setupTestDatabase()
  let root: string
  let capturedStreams: AiSingleStepStreamInput[]

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-pi-light-chat-'))
    hoisted.codemodeConstructed = 0
    capturedStreams = []
    vi.mocked(getShellEnv).mockClear()
    vi.mocked(prepareDurableSandbox).mockClear()

    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) => {
      if (key === 'feature.agents.command_parser_assets') return getPath(key, file)
      if (key === 'feature.agents.builtin') return path.resolve('resources/builtin-agents', file ?? '')
      if (key === 'feature.provider_registry.data') return path.resolve('packages/provider-registry/data', file ?? '')
      if (key.startsWith('feature.agents.')) return path.join(root, key, file ?? '')
      return getPath(key, file)
    })

    providerRegistryService.clearCache()

    MockApplicationUtils.setService('McpCatalogService', {
      listTools: () => [],
      warmToolsCache: async () => {},
      onToolsCacheUpdated: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('McpRuntimeService', {
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('ApiGatewayService', {
      getInternalGatewayOrigin: () => undefined,
      resolveInProcessAgentUsage: (arg: { sessionId: string; headers?: Record<string, string | null> }) => ({
        agentSessionId: arg.headers?.['x-cherry-agent-session-id']?.trim() || arg.sessionId
      })
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      getTurnTrustedNotifyChannels: () => undefined
    })
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', TEST_MODEL_ID)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('agent.language', null)
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
    MockApplicationUtils.resetServices()
    providerRegistryService.clearCache()
    vi.restoreAllMocks()
  })

  describe('buildDurablePrompt prompt_mode', () => {
    it('omits identity, project context, skills, cwd, and coding-agent blocks in instructions-only mode', async () => {
      const workspaceDir = path.join(root, 'workspace')
      const skillDir = path.join(root, 'skills', 'demo-skill')
      await mkdir(workspaceDir, { recursive: true })
      await mkdir(skillDir, { recursive: true })
      await writeFile(path.join(workspaceDir, 'AGENTS.md'), 'WORKSPACE_AGENTS_MARKER')
      await writeFile(path.join(workspaceDir, 'CLAUDE.md'), 'WORKSPACE_CLAUDE_MARKER')
      await writeFile(path.join(workspaceDir, 'system.md'), 'WORKSPACE_SYSTEM_MARKER')
      await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo\n---\nSkill body')

      const agentDataPath = await createAgentDataDirectory(application.getPath('feature.agents.data'), 'light-agent')
      await writeFile(path.join(agentDataPath, 'SOUL.md'), 'SOUL_PERSONA_MARKER')

      const pi = await loadPiSdk()
      const baseAgent: Pick<AgentEntity, 'name' | 'instructions' | 'configuration' | 'modelName' | 'type'> = {
        type: 'pi-durable',
        name: 'Light Chat',
        instructions: 'You are a concise assistant using {{model_name}}.',
        modelName: 'GPT-5',
        configuration: { prompt_mode: 'instructions-only' }
      }

      const light = await buildDurablePrompt(pi, {
        agent: baseAgent,
        cwd: workspaceDir,
        agentDataPath,
        effectiveLanguage: null,
        modelName: 'GPT-5',
        channelLinked: false,
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: [skillDir],
        mcpInstructions: undefined
      })

      expect(light.sections).toEqual([])
      expect(light.childSections).toEqual([])
      expect(light.skillPaths).toEqual([])
      expect(light.instructions).toBe('You are a concise assistant using GPT-5.')
      expect(light.blocks).toEqual([
        { key: 'instructions', kind: 'instructions', text: 'You are a concise assistant using GPT-5.' }
      ])
      expect(light.instructions).not.toContain('SOUL.md')
      expect(light.instructions).not.toContain('CLAUDE.md')
      expect(light.instructions).not.toContain('AGENTS.md')
      expect(light.instructions).not.toContain('Instruction Precedence')
      expect(light.instructions).not.toContain('Reporting deliverables')
      expect(light.instructions).not.toContain('WORKSPACE_SYSTEM_MARKER')

      const withMcpAndLanguage = await buildDurablePrompt(pi, {
        agent: {
          ...baseAgent,
          configuration: {
            prompt_mode: 'instructions-only',
            reply_language: { mode: 'custom', language: 'Japanese' }
          }
        },
        cwd: workspaceDir,
        agentDataPath,
        effectiveLanguage: 'English',
        modelName: 'GPT-5',
        channelLinked: false,
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: [skillDir],
        mcpInstructions: 'Use custom MCP search carefully.'
      })

      expect(withMcpAndLanguage.sections.map((s) => s.key)).toEqual(['mcp_instructions'])
      const renderedMcp = await withMcpAndLanguage.sections[0].render()
      expect(renderedMcp).toEqual({
        text: 'Use custom MCP search carefully.',
        source: { kind: 'mcp-instructions' }
      })
      expect(withMcpAndLanguage.instructions).toContain('You are a concise assistant using GPT-5.')
      expect(withMcpAndLanguage.instructions).toContain('respond in Japanese')
      expect(withMcpAndLanguage.instructions).not.toContain('English')
      expect(withMcpAndLanguage.instructions).not.toContain('SOUL.md')

      const replyOff = await buildDurablePrompt(pi, {
        agent: {
          ...baseAgent,
          configuration: {
            prompt_mode: 'instructions-only',
            reply_language: { mode: 'off' }
          }
        },
        cwd: workspaceDir,
        agentDataPath,
        effectiveLanguage: 'English',
        channelLinked: false,
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: []
      })
      expect(replyOff.instructions).toBe('You are a concise assistant using GPT-5.')

      const composed = await buildDurablePrompt(pi, {
        agent: {
          ...baseAgent,
          configuration: { prompt_mode: 'composed', bootstrap_completed: true }
        },
        cwd: workspaceDir,
        agentDataPath,
        effectiveLanguage: 'English',
        channelLinked: false,
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: [skillDir]
      })
      expect(composed.sections.map((s) => s.key)).toEqual([
        'agent_identity',
        'project_context',
        'skills',
        'mcp_instructions',
        'cwd'
      ])
      expect(composed.childSections.map((s) => s.key)).toEqual(['project_context', 'cwd'])
      expect(composed.skillPaths).toEqual([skillDir])
      expect(composed.instructions).toContain('WORKSPACE_SYSTEM_MARKER')
      expect(composed.instructions).toContain('Instruction Precedence')
    })
  })

  describe('prepareDurableDesktop tool pruning', () => {
    it('skips getShellEnv, prepareDurableSandbox, CodemodeSandbox, and shell tools when disabled', async () => {
      const workspaceDir = path.join(root, 'workspace')
      await mkdir(workspaceDir, { recursive: true })
      const provider = ProviderSchema.parse({
        id: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        apiKeys: [],
        authType: 'api-key',
        settings: {},
        reportsActualCost: false,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://openai.test/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = ModelSchema.parse({
        id: TEST_MODEL_ID,
        providerId: 'wire',
        name: 'Default Model',
        capabilities: [],
        isEnabled: true,
        isHidden: false,
        supportsStreaming: true
      })
      registerGatewayModels(dbh, provider, [model])

      const agent = agentService.createAgentWithId('light-desktop-agent', {
        type: 'pi-durable',
        name: 'Light Desktop Agent',
        model: TEST_MODEL_ID,
        disabledTools: ['bash', 'powershell', 'codemode', 'write']
      })
      const workspace = agentWorkspaceService.findOrCreateByPath(workspaceDir)
      const session = agentSessionService.create({
        agentId: agent.id,
        name: 'Session',
        workspace: { type: 'user', workspaceId: workspace.id }
      })

      const desktop = await prepareDurableDesktop(
        { sessionId: session.id, agentId: agent.id, modelId: TEST_MODEL_ID },
        () => {}
      )
      try {
        expect(getShellEnv).not.toHaveBeenCalled()
        expect(prepareDurableSandbox).not.toHaveBeenCalled()
        expect(hoisted.codemodeConstructed).toBe(0)
        expect(desktop.approval.sandboxed).toBe(false)

        const installedTools = desktop.registry
          .snapshot()
          .installed()
          .flatMap((ext) => ext.tools ?? [])
          .map((tool) => tool.name)

        expect(installedTools).not.toContain('bash')
        expect(installedTools).not.toContain('powershell')
        expect(installedTools).not.toContain('codemode')
        for (const fileTool of ['read', 'edit', 'write']) {
          expect(installedTools).toContain(fileTool)
        }
        expect(desktop.agentConfig.tools).toMatchObject({
          remove: expect.arrayContaining([expect.objectContaining({ name: 'write' })])
        })
      } finally {
        await desktop.close()
      }
    })
  })

  describe('gatewayModelBinding and piConnectionSignature unified inference params', () => {
    it('forwards temperature, topP, maxOutputTokens, and reasoningSummary via callOverrides', async () => {
      MockApplicationUtils.setService('AiService', {
        streamSingleStep: async (input: AiSingleStepStreamInput): Promise<AiSingleStepStreamResult> => {
          capturedStreams.push(input)
          return {
            fullStream: makeTextFullStream(['ok']),
            endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
            adapter: 'openai',
            providerOptionsKey: 'openai',
            replayRouteId: 'route-1',
            requiresPlainToolReasoning: false
          }
        }
      })

      const provider = ProviderSchema.parse({
        id: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        isEnabled: true,
        apiKeys: [],
        authType: 'api-key',
        settings: {},
        reportsActualCost: false,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            adapterFamily: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            dialect: { reasoningSummary: true }
          }
        }
      })
      const model = ModelSchema.parse({
        id: 'openai::gpt-5',
        providerId: 'openai',
        apiModelId: 'gpt-5',
        name: 'GPT-5',
        capabilities: ['reasoning'],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
        maxOutputTokens: 4096,
        isEnabled: true,
        isHidden: false,
        supportsStreaming: true
      })
      registerGatewayModels(dbh, provider, [model])

      const binding = await createPiGatewayModelBinding(
        {
          sessionId: 'session-params',
          reasoningEffort: 'high',
          temperature: 0.4,
          topP: 0.85,
          maxOutputTokens: 8000,
          reasoningSummary: 'detailed'
        },
        provider,
        model
      )

      const reply = await binding.modelRuntime.completeSimple(
        binding.model,
        normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })
      )
      expect(reply.stopReason, reply.errorMessage).toBe('stop')
      expect(capturedStreams).toHaveLength(1)
      expect(capturedStreams[0].callOverrides).toEqual({
        temperature: 0.4,
        topP: 0.85,
        // Clamped by model.maxOutputTokens (4096).
        maxOutputTokens: 4096,
        providerOptions: {
          openai: { reasoningSummary: 'detailed' }
        }
      })

      // Explicit per-call options override input defaults.
      await binding.modelRuntime.completeSimple(
        binding.model,
        normalizeContext({ messages: [{ role: 'user', content: 'hi2', timestamp: 2 }] }),
        { temperature: 0.1, maxTokens: 512 }
      )
      expect(capturedStreams[1].callOverrides).toEqual({
        temperature: 0.1,
        topP: 0.85,
        maxOutputTokens: 512,
        providerOptions: {
          openai: { reasoningSummary: 'detailed' }
        }
      })

      // Non-Responses endpoints omit reasoningSummary even when supplied on input.
      const chatProvider = ProviderSchema.parse({
        id: 'wire',
        name: 'Wire',
        isEnabled: true,
        apiKeys: [],
        authType: 'api-key',
        settings: {},
        reportsActualCost: false,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            adapterFamily: 'openai-compatible',
            baseUrl: 'https://wire.test/v1'
          }
        }
      })
      const chatModel = ModelSchema.parse({
        id: TEST_MODEL_ID,
        providerId: 'wire',
        name: 'Wire Model',
        capabilities: [],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
        isEnabled: true,
        isHidden: false,
        supportsStreaming: true
      })
      registerGatewayModels(dbh, chatProvider, [chatModel])
      const chatBinding = await createPiGatewayModelBinding(
        {
          sessionId: 'session-chat',
          temperature: 0.2,
          topP: 0.9,
          maxOutputTokens: 1024,
          reasoningSummary: 'detailed'
        },
        chatProvider,
        chatModel
      )
      await chatBinding.modelRuntime.completeSimple(
        chatBinding.model,
        normalizeContext({ messages: [{ role: 'user', content: 'hi3', timestamp: 3 }] })
      )
      expect(capturedStreams[2].callOverrides).toEqual({
        temperature: 0.2,
        topP: 0.9,
        maxOutputTokens: 1024
      })
    })

    it('reflects prompt_mode and assistant inference/context keys in piConnectionSignature', async () => {
      const workspaceDir = path.join(root, 'sig-workspace')
      await mkdir(workspaceDir, { recursive: true })
      const provider = ProviderSchema.parse({
        id: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        apiKeys: [],
        authType: 'api-key',
        settings: {},
        reportsActualCost: false,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://openai.test/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = ModelSchema.parse({
        id: TEST_MODEL_ID,
        providerId: 'wire',
        name: 'Default Model',
        capabilities: [],
        isEnabled: true,
        isHidden: false,
        supportsStreaming: true
      })
      registerGatewayModels(dbh, provider, [model])

      const agent = agentService.createAgentWithId('sig-agent', {
        type: 'pi-durable',
        name: 'Sig Agent',
        model: TEST_MODEL_ID,
        configuration: {}
      })
      const workspace = agentWorkspaceService.findOrCreateByPath(workspaceDir)
      const session = agentSessionService.create({
        agentId: agent.id,
        name: 'Session',
        workspace: { type: 'user', workspaceId: workspace.id }
      })

      const baseline = await capturePiConnectionSnapshot(session.id, agent.id, TEST_MODEL_ID)

      const configVariants: Record<string, unknown>[] = [
        { prompt_mode: 'instructions-only' },
        { temperature: 0.3, enable_temperature: true },
        { top_p: 0.8, enable_top_p: true },
        { max_tokens: 1024, enable_max_tokens: true },
        { reasoning_summary: 'detailed' },
        { reply_language: { mode: 'custom', language: 'French' } },
        { context_settings: { maxMessages: 12 } }
      ]

      for (const patch of configVariants) {
        agentService.updateAgent(agent.id, { configuration: patch })
        const updated = await capturePiConnectionSnapshot(session.id, agent.id, TEST_MODEL_ID)
        expect(updated.signature).not.toBe(baseline.signature)
      }

      agentService.updateAgent(agent.id, {
        configuration: {
          prompt_mode: 'instructions-only',
          reply_language: { mode: 'off' }
        }
      })
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.language', 'English')
      const offSnap = await capturePiConnectionSnapshot(session.id, agent.id, TEST_MODEL_ID)
      expect(offSnap.effectiveLanguage).toBeNull()
      expect(offSnap.additionalSkillPaths).toEqual([])
    })
  })

  describe('createEphemeralPiDurableSession', () => {
    it('runs multi-turn MemoryStorage sessions through AiService.streamSingleStep with zero SQLite files on disk', async () => {
      const durableStoresDir = application.getPath('feature.agents.durable.stores')
      let callCount = 0
      MockApplicationUtils.setService('AiService', {
        streamSingleStep: async (input: AiSingleStepStreamInput): Promise<AiSingleStepStreamResult> => {
          capturedStreams.push(input)
          callCount += 1
          const chunks = callCount === 1 ? ['Hello ', 'world!'] : ['Second ', 'turn.']
          return {
            fullStream: makeTextFullStream(chunks, { signal: input.signal }),
            endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
            adapter: 'openai-compatible',
            providerOptionsKey: 'openai-compatible',
            replayRouteId: 'route-ephemeral',
            requiresPlainToolReasoning: false
          }
        }
      })

      const provider = ProviderSchema.parse({
        id: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        apiKeys: [],
        authType: 'api-key',
        settings: {},
        reportsActualCost: false,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://openai.test/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = ModelSchema.parse({
        id: TEST_MODEL_ID,
        providerId: 'wire',
        name: 'Default Model',
        capabilities: [],
        isEnabled: true,
        isHidden: false,
        supportsStreaming: true
      })
      registerGatewayModels(dbh, provider, [model])

      const events: EphemeralSessionEvent[] = []
      const session = await createEphemeralPiDurableSession({
        provider,
        model,
        instructions: 'Answer briefly.',
        promptMode: 'instructions-only',
        temperature: 0.6,
        topP: 0.9,
        maxOutputTokens: 512,
        reasoningEffort: 'low',
        serviceTier: 'flex',
        onEvent: (event) => events.push(event)
      })

      try {
        const turn1 = await session.sendPrompt('Hi there')
        expect(turn1.status).toBe('done')
        expect(turn1.text).toBe('Hello world!')
        expect(turn1.messages).toHaveLength(2)
        expect(capturedStreams[0].system).toContain('Answer briefly.')
        expect(capturedStreams[0].callOverrides).toMatchObject({
          temperature: 0.6,
          topP: 0.9,
          maxOutputTokens: 512
        })
        expect(capturedStreams[0].reasoningEffort).toBe('low')
        expect(capturedStreams[0].serviceTier).toBe('flex')

        const turn2 = await session.sendPrompt('Follow up')
        expect(turn2.status).toBe('done')
        expect(turn2.text).toBe('Second turn.')
        expect(turn2.messages).toHaveLength(4)
        // Second turn sees prior conversation messages in context.
        expect(capturedStreams[1].messages.length).toBeGreaterThanOrEqual(3)

        const allMessages = await session.getMessages()
        expect(allMessages).toHaveLength(4)
        expect(events.some((e) => e.type === 'text-delta')).toBe(true)
        expect(events.some((e) => e.type === 'turn-complete')).toBe(true)

        // Zero durable SQLite files written to disk.
        expect(fs.existsSync(durableStoresDir)).toBe(false)
      } finally {
        await session.dispose()
      }

      await expect(session.sendPrompt('After dispose')).rejects.toThrow('disposed')
    })

    it('resolves provider and model from modelId when omitted', async () => {
      MockApplicationUtils.setService('AiService', {
        streamSingleStep: async (): Promise<AiSingleStepStreamResult> => ({
          fullStream: makeTextFullStream(['Resolved OK']),
          endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          adapter: 'openai-compatible',
          providerOptionsKey: 'openai-compatible',
          replayRouteId: 'route-model-id',
          requiresPlainToolReasoning: false
        })
      })

      const provider = ProviderSchema.parse({
        id: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        apiKeys: [],
        authType: 'api-key',
        settings: {},
        reportsActualCost: false,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://openai.test/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = ModelSchema.parse({
        id: TEST_MODEL_ID,
        providerId: 'wire',
        name: 'Default Model',
        capabilities: [],
        isEnabled: true,
        isHidden: false,
        supportsStreaming: true
      })
      registerGatewayModels(dbh, provider, [model])

      const session = await createEphemeralPiDurableSession({
        modelId: TEST_MODEL_ID,
        instructions: 'Direct modelId session.'
      })
      try {
        const result = await session.sendPrompt('Ping')
        expect(result.status).toBe('done')
        expect(result.text).toBe('Resolved OK')
      } finally {
        await session.dispose()
      }
    })

    it('supports aborting an in-flight ephemeral turn', async () => {
      MockApplicationUtils.setService('AiService', {
        streamSingleStep: async (input: AiSingleStepStreamInput): Promise<AiSingleStepStreamResult> => {
          return {
            fullStream: makeTextFullStream(['part1 ', 'part2 ', 'part3'], { delayMs: 80, signal: input.signal }),
            endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
            adapter: 'openai-compatible',
            providerOptionsKey: 'openai-compatible',
            replayRouteId: 'route-abort',
            requiresPlainToolReasoning: false
          }
        }
      })

      const provider = ProviderSchema.parse({
        id: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        apiKeys: [],
        authType: 'api-key',
        settings: {},
        reportsActualCost: false,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://openai.test/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = ModelSchema.parse({
        id: TEST_MODEL_ID,
        providerId: 'wire',
        name: 'Default Model',
        capabilities: [],
        isEnabled: true,
        isHidden: false,
        supportsStreaming: true
      })
      registerGatewayModels(dbh, provider, [model])

      const session = await createEphemeralPiDurableSession({
        provider,
        model,
        instructions: 'Test abort.'
      })
      try {
        const controller = new AbortController()
        const pending = session.sendPrompt('Slow turn', { signal: controller.signal })
        setTimeout(() => controller.abort(), 30)
        const result = await pending
        expect(result.status).toBe('aborted')
      } finally {
        await session.dispose()
      }
    })

    it('streams post-tool text and thinking deltas when prefixes differ across generations and opts out of persistent usage', async () => {
      const [{ createRegistry, defineExtension, Harness, MemoryStorage }, { BACKGROUND_CONTEXT }] = await Promise.all([
        import('@earendil-works/pi-durable'),
        import('@earendil-works/chord/context')
      ])
      let stepCount = 0
      MockApplicationUtils.setService('AiService', {
        streamSingleStep: async (input: AiSingleStepStreamInput): Promise<AiSingleStepStreamResult> => {
          capturedStreams.push(input)
          stepCount += 1
          const parts: Array<TextStreamPart<ToolSet>> =
            stepCount === 1
              ? [
                  { type: 'start' },
                  { type: 'reasoning-start', id: 'r-1' },
                  { type: 'reasoning-delta', id: 'r-1', text: 'Inspecting with tool' },
                  { type: 'reasoning-end', id: 'r-1' },
                  { type: 'text-start', id: 't-1' },
                  { type: 'text-delta', id: 't-1', text: 'Pre-tool prefix: checking...' },
                  { type: 'text-end', id: 't-1' },
                  { type: 'tool-input-start', id: 'call_1', toolName: 'echo_probe' },
                  { type: 'tool-input-end', id: 'call_1' },
                  {
                    type: 'tool-call',
                    toolCallId: 'call_1',
                    toolName: 'echo_probe',
                    input: { value: 'ok' }
                  },
                  {
                    type: 'finish-step',
                    finishReason: 'tool-calls',
                    rawFinishReason: 'tool_calls',
                    usage: {
                      inputTokens: 10,
                      outputTokens: 5,
                      totalTokens: 15,
                      inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
                      outputTokenDetails: { reasoningTokens: 3 }
                    },
                    response: { id: 'resp-1', modelId: 'default-model', timestamp: new Date() },
                    warnings: [],
                    providerMetadata: undefined
                  } as unknown as TextStreamPart<ToolSet>,
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    rawFinishReason: 'tool_calls',
                    totalUsage: {
                      inputTokens: 10,
                      outputTokens: 5,
                      totalTokens: 15,
                      inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
                      outputTokenDetails: { reasoningTokens: 3 }
                    }
                  } as unknown as TextStreamPart<ToolSet>
                ]
              : [
                  { type: 'start' },
                  { type: 'reasoning-start', id: 'r-2' },
                  { type: 'reasoning-delta', id: 'r-2', text: 'Fresh post-tool reasoning' },
                  { type: 'reasoning-end', id: 'r-2' },
                  { type: 'text-start', id: 't-2' },
                  { type: 'text-delta', id: 't-2', text: 'Different post-tool answer!' },
                  { type: 'text-end', id: 't-2' },
                  {
                    type: 'finish-step',
                    finishReason: 'stop',
                    rawFinishReason: 'stop',
                    usage: {
                      inputTokens: 12,
                      outputTokens: 6,
                      totalTokens: 18,
                      inputTokenDetails: { noCacheTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
                      outputTokenDetails: { reasoningTokens: 4 }
                    },
                    response: { id: 'resp-2', modelId: 'default-model', timestamp: new Date() },
                    warnings: [],
                    providerMetadata: undefined
                  } as unknown as TextStreamPart<ToolSet>,
                  {
                    type: 'finish',
                    finishReason: 'stop',
                    rawFinishReason: 'stop',
                    totalUsage: {
                      inputTokens: 12,
                      outputTokens: 6,
                      totalTokens: 18,
                      inputTokenDetails: { noCacheTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
                      outputTokenDetails: { reasoningTokens: 4 }
                    }
                  } as unknown as TextStreamPart<ToolSet>
                ]

          return {
            fullStream: {
              async *[Symbol.asyncIterator]() {
                for (const part of parts) {
                  yield part
                  if (part.type === 'reasoning-delta' || part.type === 'text-delta') {
                    await new Promise((resolve) => setTimeout(resolve, 25))
                  }
                }
              }
            },
            endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
            adapter: 'openai-compatible',
            providerOptionsKey: 'openai-compatible',
            replayRouteId: 'route-tool-round',
            requiresPlainToolReasoning: false
          }
        }
      })

      const provider = ProviderSchema.parse({
        id: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        apiKeys: [],
        authType: 'api-key',
        settings: {},
        reportsActualCost: false,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://openai.test/v1',
            adapterFamily: 'openai-compatible'
          }
        }
      })
      const model = ModelSchema.parse({
        id: TEST_MODEL_ID,
        providerId: 'wire',
        name: 'Default Model',
        capabilities: [],
        isEnabled: true,
        isHidden: false,
        supportsStreaming: true
      })
      registerGatewayModels(dbh, provider, [model])

      const toolExt = defineExtension({
        name: 'test.echo_probe',
        tools: [
          {
            name: 'echo_probe',
            label: 'Echo Probe',
            description: 'Returns input value',
            parameters: {
              type: 'object',
              properties: { value: { type: 'string' } },
              required: ['value']
            } as any,
            async execute(args: unknown) {
              const { value } = args as { value: string }
              return { content: [{ type: 'text', text: `echo:${value}` }], details: {} }
            }
          }
        ]
      })

      const events: EphemeralSessionEvent[] = []
      const session = await createEphemeralPiDurableSession({
        provider,
        model,
        instructions: 'Use tools carefully.',
        extensions: [toolExt],
        onEvent: (event) => events.push(event)
      })
      try {
        const result = await session.sendPrompt('Run tool')
        expect(result.status).toBe('done')
        expect(result.text).toBe('Different post-tool answer!')
        expect(capturedStreams).toHaveLength(2)
        expect(typeof capturedStreams[0].usageContext?.recordInvocation).toBe('function')

        const textDeltas = events
          .filter(
            (event): event is Extract<EphemeralSessionEvent, { type: 'text-delta' }> => event.type === 'text-delta'
          )
          .map((event) => event.delta)
        expect(textDeltas.join('')).toBe('Pre-tool prefix: checking...Different post-tool answer!')

        const thinkingDeltas = events
          .filter(
            (event): event is Extract<EphemeralSessionEvent, { type: 'thinking-delta' }> =>
              event.type === 'thinking-delta'
          )
          .map((event) => event.delta)
        expect(thinkingDeltas.join('')).toBe('Inspecting with toolFresh post-tool reasoning')
      } finally {
        await session.dispose()
      }

      // Verify durableRequest round-trips inference overrides as well.
      const storage = new MemoryStorage()
      const reqBinding = await createPiGatewayModelBinding({ sessionId: 'req-roundtrip' }, provider, model)
      const harness = await Harness.open(
        storage,
        {
          registry: createRegistry(),
          models: reqBinding.modelRuntime
        },
        BACKGROUND_CONTEXT
      )
      try {
        const conv = await harness.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT)
        await saveDurableRequest({ durable: harness } as any, String(conv.id), {
          sessionId: 's-1',
          agentId: 'a-1',
          modelId: TEST_MODEL_ID,
          reasoningEffort: 'medium',
          serviceTier: 'flex',
          fastMode: true,
          temperature: 0.4,
          topP: 0.85,
          maxOutputTokens: 2048,
          reasoningSummary: 'concise'
        })
        const restored = await readDurableRequest(storage, String(conv.id))
        expect(restored).toEqual({
          modelId: TEST_MODEL_ID,
          reasoningEffort: 'medium',
          serviceTier: 'flex',
          fastMode: true,
          temperature: 0.4,
          topP: 0.85,
          maxOutputTokens: 2048,
          reasoningSummary: 'concise'
        })
      } finally {
        await harness.close(BACKGROUND_CONTEXT)
      }
    })
  })
})
