import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AiStreamOpenRequest } from '@shared/ai/transport'

// ── Service mocks ────────────────────────────────────────────────────

const getTopicMock = vi.fn()
const hasTopicMock = vi.fn()
const appendMessageMock = vi.fn()
const listMessagesMock = vi.fn()
const retainAvatarMock = vi.fn()
const getMessageMock = vi.fn()
const applyToolApprovalDecisionsMock = vi.fn()

vi.mock('@main/data/services/TemporaryChatService', () => ({
  temporaryChatService: {
    retainAvatar: retainAvatarMock,
    getTopic: getTopicMock,
    hasTopic: hasTopicMock,
    appendMessage: appendMessageMock,
    listMessages: listMessagesMock,
    getMessage: getMessageMock,
    applyToolApprovalDecisions: applyToolApprovalDecisionsMock
  }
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
    getMessageMock.mockReset()
    applyToolApprovalDecisionsMock.mockReset()
    getAssistantByIdMock.mockReset()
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

  it('resumes a paused reply via continue-conversation against the in-memory store', async () => {
    const requestedPart = {
      type: 'tool-web_search',
      toolCallId: 'call-1',
      state: 'approval-requested',
      input: {},
      approval: { id: 'approval-1' }
    }
    const respondedPart = {
      ...requestedPart,
      state: 'approval-responded',
      approval: { id: 'approval-1', approved: true }
    }
    const runtimeTiming = { startedAt: 1 }
    getMessageMock.mockReturnValue({
      id: 'reply-1',
      role: 'assistant',
      modelId: 'openai::gpt-4o',
      messageSnapshot: null,
      stats: { runtimeTiming },
      data: { parts: [requestedPart] }
    })
    applyToolApprovalDecisionsMock.mockReturnValue({
      parts: [respondedPart],
      appliedApprovalIds: ['approval-1'],
      alreadySettledApprovalIds: []
    })
    listMessagesMock.mockReturnValue([
      { id: 'msg-u', role: 'user', data: { parts: [{ type: 'text', text: 'hi' }] } },
      { id: 'reply-1', role: 'assistant', data: { parts: [requestedPart] } }
    ])

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        topicId: '1',
        trigger: 'continue-conversation',
        parentAnchorId: 'reply-1',
        approvalDecisions: [{ approvalId: 'approval-1', approved: true }]
      } as never,
      { hasLiveStream: false }
    )

    // No new user row is appended; the paused reply itself continues.
    expect(appendMessageMock).not.toHaveBeenCalled()
    expect(applyToolApprovalDecisionsMock).toHaveBeenCalledWith('1', 'reply-1', [
      { approvalId: 'approval-1', approved: true }
    ])
    const request = prepared.models[0].request
    // Internal requests normalize to submit-message (as the persistent
    // provider's builder does); the trailing answered anchor marks the resume.
    expect(request.trigger).toBe('submit-message')
    expect(request.messageId).toBe('reply-1')
    expect(request.messages?.at(-1)).toMatchObject({
      id: 'reply-1',
      role: 'assistant',
      parts: [respondedPart]
    })
    expect(prepared.models[0].runtimeTimingSeed).toBe(runtimeTiming)
  })

  it('rejects continue-conversation while a turn is in flight', async () => {
    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          topicId: '1',
          trigger: 'continue-conversation',
          parentAnchorId: 'reply-1',
          approvalDecisions: [{ approvalId: 'approval-1', approved: true }]
        } as never,
        { hasLiveStream: true }
      )
    ).rejects.toThrow(/in flight/i)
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
})
