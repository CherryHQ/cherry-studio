import * as fs from 'node:fs'
import * as path from 'node:path'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { app } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { WindowType } from '@main/core/window/types'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  broadcast: vi.fn(),
  broadcastToType: vi.fn(),
  getTopic: vi.fn(),
  updateTopic: vi.fn(),
  getMessageById: vi.fn(),
  getModelByKey: vi.fn(),
  getProviderByProviderId: vi.fn(),
  isRegistryProvider: vi.fn(),
  getAgent: vi.fn(),
  getSession: vi.fn(),
  updateSession: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiService: { generateText: mocks.generateText },
    IpcApiService: { broadcast: mocks.broadcast, broadcastToType: mocks.broadcastToType }
  } as never)
})

vi.mock('@data/services/TopicService', () => ({
  topicService: {
    getById: mocks.getTopic,
    update: mocks.updateTopic
  }
}))

vi.mock('@main/data/services/MessageService', () => ({
  messageService: {
    getById: mocks.getMessageById
  }
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: {
    getByKey: mocks.getModelByKey
  }
}))

vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: mocks.getProviderByProviderId
  }
}))

vi.mock('@data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    isRegistryProvider: mocks.isRegistryProvider
  }
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: {
    getAgent: mocks.getAgent
  }
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: {
    getById: mocks.getSession,
    update: mocks.updateSession
  }
}))

const { TopicNamingService } = await import('../TopicNamingService')

// Read the renderer catalog from disk rather than importing it, so the main/preload
// boundary lint (no renderer imports) stays satisfied while still guarding that every
// localized `common.unnamed` default name is recognized by the auto-naming service.
const rendererI18nDir = path.join(process.cwd(), 'src/renderer/i18n')
const unnamedTranslations = [
  'locales/en-us',
  'locales/zh-cn',
  'locales/de-de',
  'locales/el-gr',
  'locales/es-es',
  'locales/fr-fr',
  'locales/it-it',
  'locales/ja-jp',
  'locales/pl-pl',
  'locales/pt-pt',
  'locales/ro-ro',
  'locales/ru-ru',
  'locales/th-th',
  'locales/tr-tr',
  'locales/vi-vn',
  'locales/zh-tw'
].map((rel) => JSON.parse(fs.readFileSync(path.join(rendererI18nDir, `${rel}.json`), 'utf-8'))['common.unnamed'])

function createService() {
  return new TopicNamingService()
}

function mockRenameInputs() {
  mocks.getTopic.mockReturnValue({
    id: 'topic-1',
    name: '',
    isNameManuallyEdited: false
  })
  mocks.getMessageById.mockReturnValue({
    id: 'message-1',
    role: 'user',
    data: { parts: [{ type: 'text', text: 'Hello there' }] }
  })
  mocks.generateText.mockResolvedValue({ text: 'Generated Title' })
}

describe('TopicNamingService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    mockMainLoggerService.warn.mockClear()
    mockMainLoggerService.debug.mockClear()
    MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'openai::gpt-4o-mini')
    mocks.getModelByKey.mockReturnValue({ id: 'openai::gpt-4o-mini' })
    mocks.getProviderByProviderId.mockReturnValue({ authMethods: ['api-key'] })
    mocks.isRegistryProvider.mockReturnValue(false)
    mockRenameInputs()
  })

  it.each(['topic', 'agent'])('keeps %s auto naming on the local model that answered', async (kind) => {
    const service = createService()
    const answer = { role: 'assistant', parts: [{ type: 'text', text: 'Local response' }] } as never
    const localModel = 'local-llm::qwen3.5-4b-q4_0' as const
    if (kind === 'agent') {
      mocks.getSession.mockReturnValue({ id: 'session-1', agentId: 'agent-1', name: '', model: localModel })
      await service.maybeRenameAgentSession('agent-1', 'session-1', 'User request', answer)
    } else {
      mocks.getMessageById.mockReturnValue({
        id: 'message-1',
        role: 'user',
        modelId: localModel,
        data: { parts: [{ type: 'text', text: 'Hello there' }] }
      })
      await service.maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', answer)
    }
    expect(mocks.generateText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ uniqueModelId: localModel, utilityTask: true })
    )
  })

  it('leaves reasoning un-emitted for unregistered Chat Completions models without an off selection', async () => {
    const uniqueModelId = 'claude-gateway::claude-sonnet-4-6' as const
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', uniqueModelId)
    mocks.getModelByKey.mockReturnValue({
      id: uniqueModelId,
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
        selectableEfforts: ['low', 'medium', 'high']
      }
    })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'claude-gateway',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          adapterFamily: 'openai-compatible',
          baseUrl: 'https://gateway.test/v1'
        }
      }
    })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    const request = mocks.generateText.mock.calls[0][0]
    expect(request).not.toHaveProperty('assistantId')
    expect(request).not.toHaveProperty('reasoningEffort')
  })

  it('keeps explicit reasoning off for unregistered Chat Completions models that support none', async () => {
    const uniqueModelId = 'vllm-qwen3::Qwen/Qwen3-32B' as const
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', uniqueModelId)
    mocks.getModelByKey.mockReturnValue({
      id: uniqueModelId,
      reasoning: {
        controls: [{ kind: 'toggle' }, { kind: 'budget', min: 1024, max: 38912 }],
        selectableEfforts: ['none', 'auto']
      }
    })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'vllm-qwen3',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          adapterFamily: 'openai-compatible',
          baseUrl: 'http://localhost:8000/v1'
        }
      }
    })
    mocks.isRegistryProvider.mockReturnValue(false)

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    const request = mocks.generateText.mock.calls[0][0]
    expect(request).not.toHaveProperty('assistantId')
    expect(request).toMatchObject({ uniqueModelId, reasoningEffort: 'none' })
  })

  it('omits reasoning when the naming model cannot be resolved', async () => {
    const uniqueModelId = 'missing-provider::missing-model' as const
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', uniqueModelId)
    mocks.getProviderByProviderId.mockImplementation(() => {
      throw new Error('provider not found')
    })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    const request = mocks.generateText.mock.calls[0][0]
    expect(request).not.toHaveProperty('reasoningEffort')
  })

  it('keeps explicit reasoning off for registered Chat Completions title requests', async () => {
    const uniqueModelId = 'deepseek::deepseek-flash' as const
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', uniqueModelId)
    mocks.getModelByKey.mockReturnValue({ id: uniqueModelId })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'deepseek',
      presetProviderId: 'deepseek',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'deepseek' } }
    })
    mocks.isRegistryProvider.mockImplementation((providerId: string) => providerId === 'deepseek')

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    const request = mocks.generateText.mock.calls[0][0]
    expect(request).not.toHaveProperty('assistantId')
    expect(request).toMatchObject({ uniqueModelId, reasoningEffort: 'none' })
  })

  it('keeps explicit reasoning off for non-Chat-Completions title requests', async () => {
    const uniqueModelId = 'claude-relay::claude-sonnet-4-6' as const
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', uniqueModelId)
    mocks.getModelByKey.mockReturnValue({ id: uniqueModelId })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'claude-relay',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' } }
    })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText.mock.calls[0][0]).toMatchObject({ uniqueModelId, reasoningEffort: 'none' })
  })

  it('uses the quick assistant model for normal chat summary naming', async () => {
    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation: { id: 'topic-1', topicId: 'topic-1' },
        uniqueModelId: 'openai::gpt-4o-mini',
        // Naming must keep working for a signed-out user on the built-in free model.
        utilityTask: true
      })
    )
    // A naming request must never carry the assistant id — buildAgentParams would
    // otherwise attach the assistant's tool configuration (MCP / web search /
    // knowledge bases) onto the throwaway title request.
    expect(mocks.generateText.mock.calls[0][0]).not.toHaveProperty('assistantId')
    expect(mocks.updateTopic).toHaveBeenCalledWith('topic-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
    expect(mocks.broadcast).toHaveBeenCalledWith('ai.topic.auto_renamed', { topicId: 'topic-1' })
  })

  it.each(['topic', 'work'])('bounds the first exchange sent for automatic %s naming', async (kind) => {
    const userPrefix = '计划'.repeat(1000)
    const assistantPrefix = 'Answer. '.repeat(249) + 'Answer.'
    const userText = userPrefix + ' user tail'
    const finalMessage = {
      role: 'assistant',
      parts: [{ type: 'text', text: assistantPrefix + '🎉 assistant tail' }]
    } as const
    const service = createService()

    if (kind === 'topic') {
      mocks.getMessageById.mockReturnValue({
        id: 'message-1',
        role: 'user',
        data: {
          parts: [
            { type: 'text', text: userText },
            { type: 'file', filename: 'plan.pdf' }
          ]
        }
      })
      await service.maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', finalMessage as never)
    } else {
      mocks.getSession.mockReturnValue({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'common.unnamed',
        isNameManuallyEdited: false
      })
      await service.maybeRenameAgentSession('agent-1', 'session-1', userText, finalMessage as never)
    }

    const request = mocks.generateText.mock.calls[0][0]
    expect(JSON.parse(request.prompt)).toEqual([
      { role: 'user', mainText: userPrefix, ...(kind === 'topic' ? { files: ['plan.pdf'] } : {}) },
      { role: 'assistant', mainText: assistantPrefix }
    ])
  })

  it('requests a title in the language selected in system settings', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining('Chinese (Simplified)')
      })
    )
  })

  it('follows the system locale when app.language is null', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', null)
    vi.mocked(app.getLocale).mockReturnValueOnce('zh-CN')

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining('Chinese (Simplified)')
      })
    )
  })

  it('sends a naming-failed toast event to the main window when summary generation throws', async () => {
    mocks.generateText.mockRejectedValue(new Error('Invalid signature'))

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcastToType).toHaveBeenCalledWith(WindowType.Main, 'ai.topic.naming_failed', {
      message: 'Invalid signature'
    })
  })

  it('uses the chat default model when the quick model preference is empty', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', null)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'anthropic::claude-3-haiku')

    await createService().maybeRenameFromConversationSummary('topic-1', undefined, 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: 'anthropic::claude-3-haiku'
      })
    )
    expect(mocks.generateText.mock.calls[0][0]).not.toHaveProperty('assistantId')
  })

  it('falls back to the managed CherryAI default when the quick model preference is invalid', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'bad-value')
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'anthropic::claude-3-haiku')

    await createService().maybeRenameFromConversationSummary('topic-1', undefined, 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
      })
    )
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Quick assistant model is not usable for topic naming; falling back to managed CherryAI default',
      { configured: 'bad-value' }
    )
  })

  it('falls back to the managed CherryAI default when the quick model no longer exists', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'ghost::missing')
    mocks.getModelByKey.mockImplementation(() => {
      throw new Error('missing model')
    })

    await createService().maybeRenameFromConversationSummary('topic-1', undefined, 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.getModelByKey).toHaveBeenCalledWith('ghost', 'missing')
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
      })
    )
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Quick assistant model is not usable for topic naming; falling back to managed CherryAI default',
      { configured: 'ghost::missing' }
    )
  })

  it('uses the quick assistant model for agent session summary naming', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'common.unnamed',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation: { id: 'session-1', topicId: 'session-1' },
        uniqueModelId: 'openai::gpt-4o-mini'
      })
    )
    expect(mocks.generateText.mock.calls[0][0]).not.toHaveProperty('assistantId')
    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
  })

  it.each(['agent:main:acp-bridge:uuid', 'acp-bridge:uuid', '[Working directory: ~/project…'])(
    'replaces technical titles without overriding manual names: %s',
    (name) => {
      mocks.getAgent.mockReturnValue({ localRuntime: { presetId: 'openclaw' } })
      for (const manual of [false, true]) {
        mocks.updateSession.mockClear()
        mocks.getSession.mockReturnValue({ id: 'session-1', agentId: 'agent-1', name, isNameManuallyEdited: manual })
        createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'Explain this project')
        if (manual) expect(mocks.updateSession).not.toHaveBeenCalled()
        else
          expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
            name: 'Explain this project',
            isNameManuallyEdited: false
          })
      }
    }
  )

  it('preserves an ACP title from a custom agent even when it looks like an OpenClaw bridge title', () => {
    mocks.getAgent.mockReturnValue({ localRuntime: { executableOverride: '/custom/acp' } })
    mocks.getSession.mockReturnValue({ id: 'session-1', agentId: 'agent-1', name: 'acp-bridge:my-task' })
    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'Inspect the workspace')
    expect(mocks.updateSession).not.toHaveBeenCalled()
  })

  it('renames default unnamed agent sessions from the first user message without generating a summary', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: '未命名',
      isNameManuallyEdited: false
    })
    mocks.updateSession.mockReturnValue({ id: 'session-1' })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'Inspect the renderer startup')

    expect(mocks.generateText).not.toHaveBeenCalled()
    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Inspect the renderer startup',
      isNameManuallyEdited: false
    })
    expect(mocks.broadcast).toHaveBeenCalledWith('ai.agent.session.auto_renamed', { sessionId: 'session-1' })
  })

  it('names a topic from the first user message when conversation auto naming is disabled', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', false)

    createService().maybeRenameFromFirstUserMessage('topic-1', 'message-1')

    expect(mocks.updateTopic).toHaveBeenCalledWith('topic-1', {
      name: 'Hello there',
      isNameManuallyEdited: false
    })
    expect(mocks.generateText).not.toHaveBeenCalled()
  })

  it('names an agent session from the first user message when conversation auto naming is disabled', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', false)
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'common.unnamed',
      isNameManuallyEdited: false
    })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'First user text',
      isNameManuallyEdited: false
    })
    expect(mocks.generateText).not.toHaveBeenCalled()
  })

  it.each(unnamedTranslations)('recognizes localized default agent session name "%s"', async (name) => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name,
      isNameManuallyEdited: false
    })
    mocks.updateSession.mockReturnValue({ id: 'session-1' })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'First user text',
      isNameManuallyEdited: false
    })
  })

  it('does not first-message rename a topic after a manual rename race', async () => {
    mocks.getTopic
      .mockReturnValueOnce({
        id: 'topic-1',
        name: '',
        isNameManuallyEdited: false
      })
      .mockReturnValueOnce({
        id: 'topic-1',
        name: 'Manual Topic',
        isNameManuallyEdited: true
      })
    mocks.getMessageById.mockReturnValue({
      id: 'message-1',
      role: 'user',
      data: { parts: [{ type: 'text', text: 'First user text' }] }
    })

    createService().maybeRenameFromFirstUserMessage('topic-1', 'message-1')

    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('does not summary-rename a topic after a manual rename race', async () => {
    mocks.getTopic
      .mockReturnValueOnce({
        id: 'topic-1',
        name: 'Hello there',
        isNameManuallyEdited: false
      })
      .mockReturnValueOnce({
        id: 'topic-1',
        name: 'Manual Topic',
        isNameManuallyEdited: true
      })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('does not first-message rename a topic that already has a real title', async () => {
    mocks.getTopic.mockReturnValue({
      id: 'topic-1',
      name: 'Existing Title',
      isNameManuallyEdited: false
    })

    createService().maybeRenameFromFirstUserMessage('topic-1', 'message-1')

    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('allows summary rename while the topic still has the first-message temporary title', async () => {
    mocks.getTopic.mockReturnValue({
      id: 'topic-1',
      name: 'Hello there',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.updateTopic).toHaveBeenCalledWith('topic-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
  })

  it('does not summary-rename a topic that already has a generated title', async () => {
    mocks.getTopic.mockReturnValue({
      id: 'topic-1',
      name: 'Generated Title',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).not.toHaveBeenCalled()
    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('extracts first-message agent session names from message data', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: '未命名',
      isNameManuallyEdited: false
    })
    mocks.updateSession.mockReturnValue({ id: 'session-1' })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', {
      parts: [
        { type: 'text', text: '  Inspect renderer startup  ' },
        { type: 'file', url: 'file://trace.log', mediaType: 'text/plain' },
        { type: 'text', text: 'suggest fixes' }
      ]
    } as never)

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Inspect renderer startup suggest fixes',
      isNameManuallyEdited: false
    })
  })

  it('does not first-message rename an agent session after a manual rename race', async () => {
    mocks.getSession
      .mockReturnValueOnce({
        id: 'session-1',
        agentId: 'agent-1',
        name: '未命名',
        isNameManuallyEdited: false
      })
      .mockReturnValueOnce({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'Manual Session',
        isNameManuallyEdited: true
      })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')

    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('isolates first-message agent session rename failures', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: '未命名',
      isNameManuallyEdited: false
    })
    mocks.updateSession.mockImplementation(() => {
      throw new Error('write failed')
    })

    expect(createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')).toBeUndefined()

    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Failed to auto-rename agent session from first user message',
      expect.objectContaining({
        sessionId: 'session-1',
        error: expect.any(Error)
      })
    )
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('logs read failures before skipping first-message agent session rename', async () => {
    const error = new Error('read failed')
    mocks.getSession.mockImplementation(() => {
      throw error
    })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')

    expect(mockMainLoggerService.debug).toHaveBeenCalledWith('Failed to read agent session for auto-rename', {
      sessionId: 'session-1',
      phase: 'initial',
      error
    })
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('does not first-message rename an agent session that already has a real title', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'Release planning',
      isNameManuallyEdited: true
    })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'New user text')

    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('does not summary-rename agent sessions that already have a real title', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'Release planning',
      isNameManuallyEdited: true
    })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.generateText).not.toHaveBeenCalled()
    expect(mocks.updateSession).not.toHaveBeenCalled()
  })

  it('allows summary rename after the first-message temporary agent session title', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'User request',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
  })

  it('allows summary rename after first-message extraction and summary extraction see the same message data', async () => {
    const userMessageData = {
      parts: [
        { type: 'text', text: '  first line  ' },
        { type: 'text', text: 'second line' }
      ]
    }
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'common.unnamed',
      isNameManuallyEdited: false
    })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', userMessageData as never)

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'first line second line',
      isNameManuallyEdited: false
    })

    vi.clearAllMocks()
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'first line second line',
      isNameManuallyEdited: false
    })
    mocks.generateText.mockResolvedValue({ text: 'Generated Title' })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', '  first line  \nsecond line', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
  })

  it('does not summary-rename an agent session after a manual rename race', async () => {
    mocks.getSession
      .mockReturnValueOnce({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'User request',
        isNameManuallyEdited: false
      })
      .mockReturnValueOnce({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'Manual Session',
        isNameManuallyEdited: true
      })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledOnce()

    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('falls back when the quick model points to an external-CLI (agent-only) provider', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'claude-code::haiku')
    mocks.getProviderByProviderId.mockReturnValue({ authMethods: ['external-cli'] })
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'common.unnamed',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.getModelByKey).not.toHaveBeenCalledWith('claude-code', 'haiku')
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
      })
    )
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Quick assistant model is not usable for topic naming; falling back to managed CherryAI default',
      { configured: 'claude-code::haiku' }
    )
  })

  it('uses an oauth login-based quick model (e.g. Codex/Grok) for topic naming', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'openai-codex::gpt-5')
    mocks.getProviderByProviderId.mockReturnValue({ authMethods: ['oauth'] })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.getModelByKey).toHaveBeenCalledWith('openai-codex', 'gpt-5')
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: 'openai-codex::gpt-5'
      })
    )
  })

  it('does not persist a lone surrogate when the first-message title cut lands inside an emoji', () => {
    // CJK text carries no spaces, so first-message naming falls back to a hard
    // length cut at 50 chars. Place an emoji straddling that boundary: the 49
    // CJK chars fill indices 0-48, and the emoji's high/low surrogate halves sit
    // at indices 49/50. A naive slice(0, 50) keeps the high half but drops its
    // low partner, leaving a lone surrogate (renders as the replacement glyph).
    const longText = '字'.repeat(49) + '😀' + '文'.repeat(20)
    mocks.getMessageById.mockReturnValue({
      id: 'message-1',
      role: 'user',
      data: { parts: [{ type: 'text', text: longText }] }
    })

    createService().maybeRenameFromFirstUserMessage('topic-1', 'message-1')

    expect(mocks.updateTopic).toHaveBeenCalledTimes(1)
    const renamedTo = mocks.updateTopic.mock.calls[0][1] as { name: string }
    // A lone surrogate is a high surrogate with no following low one (or a low
    // surrogate with no preceding high one) — exactly what a mid-pair cut leaves.
    const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    expect(LONE_SURROGATE.test(renamedTo.name)).toBe(false)
  })

  describe('inFlightWrites registry', () => {
    // Entries self-remove a couple of microtasks after their promise settles
    // (trackNamingWrite chains `.catch().finally()` off the returned promise).
    const flushSettles = () => new Promise((resolve) => setImmediate(resolve))

    beforeEach(async () => {
      // Let deletion chains from earlier tests land before asserting absolute sizes —
      // the registry is module-level, shared across service instances.
      await flushSettles()
    })

    it('maybeRenameAgentSession registers synchronously and self-removes on settle', async () => {
      mocks.getSession.mockReturnValue({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'common.unnamed',
        isNameManuallyEdited: false
      })
      const service = createService()

      const pending = service.maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Agent response' }]
      } as never)

      // Registered at method entry, before any await — a detached spawn is
      // captured before its caller's promise resolves.
      expect(service.inFlightWrites().size).toBe(1)

      await pending
      await flushSettles()
      expect(service.inFlightWrites().size).toBe(0)
    })

    it('maybeRenameFromConversationSummary tracks pending topic writes until they settle', async () => {
      const service = createService()

      const pending = service.maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Assistant response' }]
      } as never)

      expect(service.inFlightWrites().size).toBe(1)

      await pending
      await flushSettles()
      expect(service.inFlightWrites().size).toBe(0)
    })

    it('removes the entry and resolves even when the rename path no-ops', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', false)
      const service = createService()

      const pending = service.maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Agent response' }]
      } as never)

      // Even the disabled early return was registered first…
      expect(service.inFlightWrites().size).toBe(1)
      // …and the wrapper never rejects.
      await expect(pending).resolves.toBeUndefined()
      await flushSettles()
      expect(service.inFlightWrites().size).toBe(0)
      expect(mocks.generateText).not.toHaveBeenCalled()
    })
  })
})
