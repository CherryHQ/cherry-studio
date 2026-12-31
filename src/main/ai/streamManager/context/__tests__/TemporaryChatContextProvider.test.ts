import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { aiStreamAdmissionReasons, type AiStreamOpenRequest } from '@shared/ai/transport'

import { AiStreamAdmissionError } from '../../admission'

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

const getByKeyMock = vi.fn()
vi.mock('@main/data/services/ModelService', () => ({
  modelService: { getByKey: getByKeyMock }
}))

const getByProviderIdMock = vi.fn()
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getByProviderId: getByProviderIdMock }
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
    getAgentMock.mockReset()
    getByKeyMock.mockReset()
    getByProviderIdMock.mockReset()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'openai::gpt-4o')

    // sensible defaults
    hasTopicMock.mockReturnValue(true)
    getTopicMock.mockReturnValue({ id: '1', agentId: 'agent-1' })
    getAgentMock.mockReturnValue({
      id: 'agent-1',
      name: 'Agent',
      type: 'pi-durable',
      model: 'openai::gpt-4o',
      mcps: [],
      knowledgeBaseIds: []
    })
    getByProviderIdMock.mockReturnValue({ id: 'openai', name: 'OpenAI', isEnabled: true })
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

  it('throws when topic.agentId does not match any unified agent', async () => {
    getTopicMock.mockReturnValueOnce({ id: '1', agentId: 'missing-agent' })
    getAgentMock.mockReturnValueOnce(null)
    await expect(provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })).rejects.toThrow(
      /Agent not found for temporary topic: missing-agent/
    )
  })

  it('uses the default model preference when topic has no agentId', async () => {
    getTopicMock.mockReturnValueOnce({ id: '1', agentId: undefined })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })

    expect(getAgentMock).not.toHaveBeenCalled()
    expect(prepared.models[0].modelId).toBe('openai::gpt-4o')
    expect(prepared.models[0].request.assistantId).toBeUndefined()
  })

  it('uses the default model preference when topic omits agentId', async () => {
    getTopicMock.mockReturnValueOnce({ id: '1' })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })

    expect(getAgentMock).not.toHaveBeenCalled()
    expect(prepared.models[0].modelId).toBe('openai::gpt-4o')
    expect(prepared.models[0].request.assistantId).toBeUndefined()
  })

  it('honours a single mentionedModelId — pins that model instead of the default preference', async () => {
    getTopicMock.mockReturnValueOnce({ id: '1', agentId: undefined })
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

  it('passes a one-shot window on to the request, so it is not offered inline UI', async () => {
    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })

    expect(prepared.models[0].request.oneShot).toBe(true)
  })

  it('retains a captured avatar before prepareDispatch first yields', async () => {
    const fileId = '019606a0-0000-7000-8000-00000000aa05'
    getAgentMock.mockReturnValue({
      id: 'agent-1',
      name: 'Author',
      type: 'pi-durable',
      model: 'openai::gpt-4o',
      mcps: [],
      knowledgeBaseIds: [],
      avatarFileId: fileId,
      configuration: { avatar: '🌟' }
    })
    const preparing = provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })
    expect(retainAvatarMock).toHaveBeenCalledWith('1', fileId)
    await preparing
  })
  it('does not retain an avatar if preparation fails before dispatch', async () => {
    getAgentMock.mockReturnValue({
      id: 'agent-1',
      name: 'Author',
      type: 'pi-durable',
      model: 'openai::gpt-4o',
      mcps: [],
      knowledgeBaseIds: [],
      avatarFileId: '019606a0-0000-7000-8000-00000000aa05'
    })
    listMessagesMock.mockImplementation(() => {
      throw new Error('history failed')
    })
    await expect(provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })).rejects.toThrow(
      'history failed'
    )
    expect(retainAvatarMock).not.toHaveBeenCalled()
  })

  it('rejects dispatch without appending messages when the provider is disabled (#29970)', async () => {
    getByProviderIdMock.mockReturnValue({ id: 'openai', name: 'OpenAI', isEnabled: false })

    const err = await provider
      .prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })
      .catch((e: unknown) => e)

    expect(err).toBeInstanceOf(AiStreamAdmissionError)
    expect((err as AiStreamAdmissionError).reason).toBe(aiStreamAdmissionReasons.PROVIDER_DISABLED)
    expect(appendMessageMock).not.toHaveBeenCalled()
  })

  it('unconditionally routes all temporary chats through ephemeral-pi-durable regardless of GenUI, oneShot, or knowledge-scope parts', async () => {
    getTopicMock.mockReturnValue({ id: '1', agentId: undefined })
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', true)

    const oneShotPrepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: true }), {
      hasLiveStream: false
    })
    expect(oneShotPrepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable'
    })

    const genUiPrepared = await provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })
    expect(genUiPrepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable'
    })

    MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', false)
    const noGenUiPrepared = await provider.prepareDispatch(makeSubscriber(), openReq(), { hasLiveStream: false })
    expect(noGenUiPrepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable'
    })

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
    expect(kbPrepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable'
    })
  })

  it('wires unified agent snapshot, context window, and ephemeral-pi-durable', async () => {
    const fileId = '019606a0-0000-7000-8000-00000000aa99'
    getTopicMock.mockReturnValue({ id: '1', agentId: 'agent-1' })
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
    getTopicMock.mockReturnValue({ id: '1', agentId: 'agent-no-model' })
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

  it('keeps ephemeral-pi-durable active and omits legacy mcpToolIds/callOverrides even when an agent configures tools/KB/mcp_mode=auto', async () => {
    getTopicMock.mockReturnValue({ id: '1', agentId: 'agent-tooled' })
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

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq({ oneShot: false }), {
      hasLiveStream: false
    })

    expect(prepared.models[0].request.runtime).toEqual({
      kind: 'ephemeral-pi-durable',
      temperature: 0.2,
      topP: 0.9,
      reasoningSummary: 'detailed'
    })
    expect(prepared.models[0].request.mcpToolIds).toBeUndefined()
    expect(prepared.models[0].request.knowledgeBaseIds).toBeUndefined()
    expect(prepared.models[0].request.callOverrides).toBeUndefined()
  })

  it('preserves AiService internal SDK execution for seeded-default Quick Assistant model (cherryai::qwen)', async () => {
    const { isPublicGatewayRoutableModel } = await import('@shared/utils/model')
    getTopicMock.mockReturnValue({ id: 'quick-1', agentId: undefined })
    const cherryAiProvider = { id: 'cherryai', name: 'CherryAI', isEnabled: true }
    const cherryAiModel = {
      id: 'cherryai::qwen',
      providerId: 'cherryai',
      apiModelId: 'qwen',
      name: 'Qwen',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true
    }
    getByProviderIdMock.mockReturnValue(cherryAiProvider)
    getByKeyMock.mockReturnValue(cherryAiModel)

    expect(isPublicGatewayRoutableModel(cherryAiModel as never, cherryAiProvider as never)).toBe(false)

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      openReq({ topicId: 'quick-1', mentionedModelIds: ['cherryai::qwen'] }),
      { hasLiveStream: false }
    )

    expect(prepared.models[0].modelId).toBe('cherryai::qwen')
    expect(prepared.models[0].request.runtime).toBeUndefined()
  })
})
