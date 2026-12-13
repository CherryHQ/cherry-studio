import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AiStreamOpenRequest } from '@shared/ai/transport'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

// ── Service mocks ────────────────────────────────────────────────────

const getTopicMock = vi.fn()
const hasTopicMock = vi.fn()
const appendMessageMock = vi.fn()
const listMessagesMock = vi.fn()
const retainAvatarMock = vi.fn()

vi.mock('@main/data/services/TemporaryChatService', () => ({
  temporaryChatService: {
    retainAvatar: retainAvatarMock,
    getTopic: getTopicMock,
    hasTopic: hasTopicMock,
    appendMessage: appendMessageMock,
    listMessages: listMessagesMock
  }
}))

const getAgentMock = vi.fn()
vi.mock('@data/services/AgentService', () => ({
  agentService: { getAgent: getAgentMock }
}))

const getAssistantByIdMock = vi.fn()
vi.mock('@data/services/AssistantService', () => ({
  assistantDataService: { getById: getAssistantByIdMock }
}))

const getByKeyMock = vi.fn()
vi.mock('@main/data/services/ModelService', () => ({
  modelService: { getByKey: getByKeyMock }
}))

const { TemporaryChatContextProvider } = await import('../TemporaryChatContextProvider')
const { PersistenceListener } = await import('../../listeners/PersistenceListener')

// ── Helpers ──────────────────────────────────────────────────────────

function makeSubscriber() {
  return {
    id: 'wc:1:1',
    onChunk: vi.fn(),
    onDone: vi.fn(),
    onPaused: vi.fn(),
    onError: vi.fn(),
    isAlive: () => true
  }
}

function openReq(overrides: Partial<AiStreamOpenRequest> = {}): AiStreamOpenRequest {
  return {
    topicId: '1',
    trigger: 'submit-message',
    userMessageParts: [{ type: 'text', text: 'hi' }],
    ...overrides
  } as AiStreamOpenRequest
}

describe('TemporaryChatContextProvider', () => {
  let provider: InstanceType<typeof TemporaryChatContextProvider>

  beforeEach(() => {
    provider = new TemporaryChatContextProvider()
    getTopicMock.mockReset()
    hasTopicMock.mockReset()
    appendMessageMock.mockReset()
    listMessagesMock.mockReset()
    retainAvatarMock.mockReset()
    getAssistantByIdMock.mockReset()
    getAgentMock.mockReset()
    getAgentMock.mockReturnValue(null)
    getByKeyMock.mockReset()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'openai::gpt-4o')

    // sensible defaults
    hasTopicMock.mockReturnValue(true)
    getTopicMock.mockReturnValue({ id: '1', assistantId: 'asst_1' })
    getAssistantByIdMock.mockReturnValue({ id: 'asst_1', modelId: 'openai::gpt-4o' })
    getByKeyMock.mockReturnValue({
      id: 'openai::gpt-4o',
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      name: 'GPT-4o'
    })
    appendMessageMock.mockImplementation((_topicId, input) => ({
      id: 'service-generated-id',
      ...input
    }))
    listMessagesMock.mockReturnValue([
      {
        id: 'msg-u',
        role: 'user',
        data: { parts: [{ type: 'text', text: 'hi' }] }
      }
    ])
  })

  it('canHandle is state-based (hasTopic), not prefix-based', () => {
    hasTopicMock.mockReturnValueOnce(true)
    expect(provider.canHandle('1')).toBe(true)
    hasTopicMock.mockReturnValueOnce(false)
    expect(provider.canHandle('some-uuid')).toBe(false)
    // Even a temp-prefixed id returns false once service no longer holds it.
    hasTopicMock.mockReturnValueOnce(false)
    expect(provider.canHandle('vanished')).toBe(false)
  })

  it('rejects regenerate-message — temp chats are immutable append-only', async () => {
    await expect(
      provider.prepareDispatch(makeSubscriber(), openReq({ trigger: 'regenerate-message' }), { hasLiveStream: false })
    ).rejects.toThrow(/regenerate-message is not supported/i)
  })

  it('rejects a submit while a turn is in flight — temp chats have no steer queue', async () => {
    await expect(provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: true })).rejects.toThrow(
      /while a turn is in flight/i
    )
  })

  it('throws when topic does not exist', async () => {
    getTopicMock.mockReturnValueOnce(null)
    await expect(provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })).rejects.toThrow(
      /Temporary topic not found/i
    )
  })

  it('uses the default model preference when topic has no assistantId', async () => {
    getTopicMock.mockReturnValueOnce({ id: '1', assistantId: null })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })

    expect(getAssistantByIdMock).not.toHaveBeenCalled()
    expect(prepared.models[0].modelId).toBe('openai::gpt-4o')
    expect(prepared.models[0].request.assistantId).toBeUndefined()
  })

  it('uses the default model preference when topic.assistantId is undefined', async () => {
    getTopicMock.mockReturnValueOnce({ id: '1', assistantId: undefined })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })

    expect(getAssistantByIdMock).not.toHaveBeenCalled()
    expect(prepared.models[0].modelId).toBe('openai::gpt-4o')
    expect(prepared.models[0].request.assistantId).toBeUndefined()
  })

  it('honours a single mentionedModelId — pins that model instead of the default preference', async () => {
    getTopicMock.mockReturnValueOnce({ id: '1', assistantId: undefined })
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', null)
    getByKeyMock.mockReset()
    getByKeyMock.mockImplementation((providerId: string, modelId: string) => ({
      id: `${providerId}::${modelId}`,
      providerId,
      apiModelId: modelId,
      name: `${providerId}/${modelId}`
    }))

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      openReq({ mentionedModelIds: ['anthropic::claude-sonnet-4-5'] }),
      { hasLiveStream: false }
    )

    expect(getByKeyMock).toHaveBeenCalledWith('anthropic', 'claude-sonnet-4-5')
    expect(prepared.models[0].modelId).toBe('anthropic::claude-sonnet-4-5')
  })

  it('appends the user message, then returns a PreparedDispatch with a TemporaryChatBackend listener', async () => {
    const subscriber = makeSubscriber()

    const prepared = await provider.prepareDispatch(subscriber, openReq(), { hasLiveStream: false })

    expect(prepared.topicId).toBe('1')
    expect(provider.isPersistentConversation).toBe(false)

    // user message was appended (service allocates the id)
    expect(appendMessageMock).toHaveBeenCalledTimes(1)
    const [topicId, userInput] = appendMessageMock.mock.calls[0]
    expect(topicId).toBe('1')
    expect(userInput.role).toBe('user')
    expect(userInput.id).toBeUndefined()

    expect(prepared.models).toHaveLength(1)
    expect(prepared.models[0].modelId).toBe('openai::gpt-4o')

    const listeners = prepared.listeners
    // Persistence is strategy-based: a PersistenceListener wrapping the
    // in-memory temp backend. We assert via the public `backendKind` getter
    // rather than reaching into private fields.
    const persist = listeners[1]
    expect((persist as InstanceType<typeof PersistenceListener>).backendKind).toBe('temp')

    // history was built from listMessages (post-append) → 1 user message visible to AI SDK
    const request = prepared.models[0].request
    expect(request.messages).toBeDefined()
    expect(request.messages!).toHaveLength(1)
    expect(request.messages![0].role).toBe('user')
  })

  it('reads the knowledge scope from the submitted user-message parts', async () => {
    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      openReq({
        userMessageParts: [
          { type: 'text', text: 'search this' },
          { type: 'data-knowledge-scope', data: { baseIds: ['kb-1', 'kb-1', 'kb-2'] } }
        ]
      }),
      { hasLiveStream: false }
    )

    expect(prepared.models[0].request.knowledgeBaseIds).toEqual(['kb-1', 'kb-2'])
  })

  it('passes a one-shot window on to the request, so it is not offered inline UI', async () => {
    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })

    expect(prepared.models[0].request.oneShot).toBe(true)
  })

  it('retains a captured avatar before prepareDispatch first yields', async () => {
    const fileId = '019606a0-0000-7000-8000-00000000aa05'
    getAssistantByIdMock.mockReturnValue({
      id: 'asst_1',
      name: 'Author',
      emoji: '🌟',
      avatarFileId: fileId,
      modelId: 'openai::gpt-4o'
    })
    const preparing = provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })
    expect(retainAvatarMock).toHaveBeenCalledWith('1', fileId)
    await preparing
  })
  it('does not retain an avatar if preparation fails before dispatch', async () => {
    getAssistantByIdMock.mockReturnValue({
      id: 'asst_1',
      avatarFileId: '019606a0-0000-7000-8000-00000000aa05',
      modelId: 'openai::gpt-4o'
    })
    listMessagesMock.mockImplementation(() => {
      throw new Error('history failed')
    })
    await expect(provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })).rejects.toThrow(
      'history failed'
    )
    expect(retainAvatarMock).not.toHaveBeenCalled()
  })

  it('routes tool-free oneShot and non-GenUI temporary chats through ephemeral-pi-durable, while keeping assistant/KB/GenUI chats on default path', async () => {
    getTopicMock.mockReturnValue({ id: '1', assistantId: null })
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', true)

    // oneShot without assistant or KB -> ephemeral-pi-durable
    const oneShotPrepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })
    expect(oneShotPrepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable'
    })

    // Non-oneShot with GenUI disabled and no assistant/KB -> ephemeral-pi-durable
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', false)
    const noGenUiPrepared = await provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })
    expect(noGenUiPrepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable'
    })

    // Non-oneShot with GenUI enabled stays on default streamSdkText path
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', true)
    const genUiPrepared = await provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })
    expect(genUiPrepared.models[0].request.runtime).toBeUndefined()

    // KB-scoped temporary chat stays on default path even when oneShot
    const kbPrepared = await provider.prepareDispatch(
      makeSubscriber(),
      openReq({
        oneShot: true,
        userMessageParts: [
          { type: 'text', text: 'search' },
          { type: 'data-knowledge-scope', data: { baseIds: ['kb-1'] } }
        ]
      }),
      { hasLiveStream: false }
    )
    expect(kbPrepared.models[0].request.runtime).toBeUndefined()

    // Assistant-backed temporary chat with NO tools/KB/search/image/browser routes through ephemeral-pi-durable
    getTopicMock.mockReturnValue({ id: '1', assistantId: 'asst_prompt_only' })
    getAssistantByIdMock.mockReturnValue({
      id: 'asst_prompt_only',
      prompt: 'Respond succinctly.',
      modelId: 'openai::gpt-4o',
      mcpServerIds: [],
      knowledgeBaseIds: [],
      settings: {
        ...DEFAULT_ASSISTANT_SETTINGS,
        temperature: 0.3,
        enableTemperature: true,
        maxTokens: 1024,
        enableMaxTokens: true,
        reasoning_effort: 'medium',
        replyLanguage: { mode: 'custom', language: 'Japanese' }
      }
    })
    const promptOnlyPrepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })
    expect(promptOnlyPrepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable',
      instructions: 'Respond succinctly.',
      temperature: 0.3,
      maxOutputTokens: 1024,
      effectiveLanguage: 'Japanese'
    })
    expect(promptOnlyPrepared.models[0].request.reasoningEffort).toBe('medium')

    // replyLanguage: { mode: 'off' } omits effectiveLanguage
    getAssistantByIdMock.mockReturnValue({
      id: 'asst_lang_off',
      prompt: 'Respond succinctly.',
      modelId: 'openai::gpt-4o',
      mcpServerIds: [],
      knowledgeBaseIds: [],
      settings: {
        ...DEFAULT_ASSISTANT_SETTINGS,
        replyLanguage: { mode: 'off' }
      }
    })
    const langOffPrepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })
    expect(langOffPrepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable',
      instructions: 'Respond succinctly.'
    })

    // Assistant with webSearch enabled stays on default streamSdkText path
    getAssistantByIdMock.mockReturnValue({
      id: 'asst_search',
      prompt: 'Search.',
      modelId: 'openai::gpt-4o',
      mcpServerIds: [],
      knowledgeBaseIds: [],
      settings: {
        ...DEFAULT_ASSISTANT_SETTINGS,
        enableWebSearch: true
      }
    })
    const searchAssistantPrepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })
    expect(searchAssistantPrepared.models[0].request.runtime).toBeUndefined()

    // Partial assistant mock (no settings) stays safely on default path
    getTopicMock.mockReturnValue({ id: '1', assistantId: 'asst_1' })
    getAssistantByIdMock.mockReturnValue({ id: 'asst_1', modelId: 'openai::gpt-4o' })
    const assistantPrepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })
    expect(assistantPrepared.models[0].request.runtime).toBeUndefined()
  })

  it('resolves unified agents ahead of legacy assistants, wiring snapshot, context window, and ephemeral-pi-durable', async () => {
    const fileId = '019606a0-0000-7000-8000-00000000aa99'
    getTopicMock.mockReturnValue({ id: '1', assistantId: 'agent-1' })
    getAgentMock.mockReturnValue({
      id: 'agent-1',
      name: 'Unified Writer',
      type: 'pi-durable',
      model: 'openai::gpt-4o',
      instructions: 'Be concise.',
      mcps: [],
      knowledgeBaseIds: [],
      avatarFileId: fileId,
      configuration: {
        avatar: '✍️',
        enable_temperature: true,
        temperature: 0.4,
        enable_max_tokens: true,
        max_tokens: 512,
        reasoning_effort: 'low',
        service_tier: 'flex',
        reasoning_summary: 'auto',
        language: 'French',
        context_settings: { maxMessages: 6 }
      }
    })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })

    expect(getAssistantByIdMock).not.toHaveBeenCalled()
    expect(retainAvatarMock).toHaveBeenCalledWith('1', fileId)
    expect(listMessagesMock).toHaveBeenCalledWith('1', 6)
    expect(prepared.models[0].modelId).toBe('openai::gpt-4o')
    expect(prepared.models[0].request).toMatchObject({
      assistantId: 'agent-1',
      reasoningEffort: 'low',
      serviceTier: 'flex',
      runtime: {
        kind: 'ephemeral-pi-durable',
        instructions: 'Be concise.',
        temperature: 0.4,
        maxOutputTokens: 512,
        reasoningSummary: 'auto',
        effectiveLanguage: 'French'
      }
    })
    const persist = prepared.listeners[1] as InstanceType<typeof PersistenceListener>
    expect(persist.backendKind).toBe('temp')
  })

  it('falls back to chat.default_model_id when a unified agent has model: null', async () => {
    getTopicMock.mockReturnValue({ id: '1', assistantId: 'agent-no-model' })
    getAgentMock.mockReturnValue({
      id: 'agent-no-model',
      name: 'Defaulted Agent',
      type: 'pi-durable',
      model: null,
      mcps: [],
      knowledgeBaseIds: []
    })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })

    expect(prepared.models[0].modelId).toBe('openai::gpt-4o')
    expect(prepared.models[0].request.runtime).toMatchObject({ kind: 'ephemeral-pi-durable' })
  })

  it('disables ephemeral-pi-durable and forwards mcpToolIds, knowledgeBaseIds, and callOverrides when an agent has tools/KB/mcp_mode=auto', async () => {
    getTopicMock.mockReturnValue({ id: '1', assistantId: 'agent-tooled' })
    getAgentMock.mockReturnValue({
      id: 'agent-tooled',
      name: 'Tooled Agent',
      type: 'pi-durable',
      model: 'openai::gpt-4o',
      mcps: ['mcp-1'],
      knowledgeBaseIds: ['kb-agent-1'],
      configuration: {
        mcp_mode: 'auto',
        enable_temperature: true,
        temperature: 0.2,
        enable_top_p: true,
        top_p: 0.9,
        reasoning_summary: 'detailed'
      }
    })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })

    expect(prepared.models[0].request.runtime).toBeUndefined()
    expect(prepared.models[0].request.mcpToolIds).toEqual(['mcp-1'])
    expect(prepared.models[0].request.knowledgeBaseIds).toEqual(['kb-agent-1'])
    expect(prepared.models[0].request.callOverrides).toEqual({
      temperature: 0.2,
      topP: 0.9
    })
  })
})
