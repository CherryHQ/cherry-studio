import { setupTestDatabase, withRoot } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fileEntryTable } from '@data/db/schemas/file'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { assistantDataService } from '@data/services/AssistantService'
import { fileRefService } from '@data/services/FileRefService'
import { messageService } from '@data/services/MessageService'
import { temporaryChatService } from '@data/services/TemporaryChatService'
import { topicService } from '@data/services/TopicService'
import { generateOrderKeySequence } from '@data/services/utils/orderKey'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import type { FileEntryId } from '@shared/data/types/file'
import { createUniqueModelId } from '@shared/data/types/model'
import { getKnowledgeBaseIdsFromParts } from '@shared/data/types/uiParts'

import { toModelMessages } from '../../../messages/messageRules'
import { startAiChildTurnSpan } from '../../../observability'
import { AiStreamAdmissionError } from '../../admission'
import { PersistenceListener } from '../../listeners/PersistenceListener'
import type { StreamListener } from '../../types'
import type { MainSteerContinuationRequest } from '../dispatch'
import type * as ModelResolution from '../modelResolution'
import { resolveAssistantModelId, resolveModels, resolvePersistentSiblingsGroupId } from '../modelResolution'
import { TemporaryChatContextProvider } from '../TemporaryChatContextProvider'

// Stub model resolution + tracing so the test drives the REAL DB history path
// (`createUserMessageWithPlaceholders` → `getPathToNode`) without provider/model
// resolution machinery. The history is what we assert on.
const MODEL_ID = createUniqueModelId('openai', 'gpt-4o')
const aiStreamManager = vi.hoisted(() => ({
  admitLiveExecutionChange: vi.fn(),
  awaitExecutionRetry: vi.fn(),
  broadcastTopicError: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('../../../../../../tests/__mocks__/main/application')
  const base = mockApplicationFactory()
  const originalGet = base.application.get
  base.application.get = vi.fn((name: string) => (name === 'AiStreamManager' ? aiStreamManager : originalGet(name)))
  return base
})

vi.mock('../modelResolution', () => ({
  resolveAssistantModelId: vi.fn(() => ({ assistantId: undefined, defaultModelId: MODEL_ID })),
  resolveModels: vi.fn(() => [{ id: MODEL_ID, name: 'GPT-4o', providerId: 'openai', apiModelId: 'gpt-4o' }]),
  resolvePersistentSiblingsGroupId: vi.fn(() => 1)
}))

vi.mock('../../../observability', () => ({
  startAiChildTurnSpan: vi.fn(() => ({ rootSpan: { end: vi.fn() }, traceId: 'trace-1' })),
  deriveRootSpanId: vi.fn(() => '1'.repeat(16)),
  applyTurnInputAttributes: vi.fn()
}))

const { PersistentChatContextProvider } = await import('../PersistentChatContextProvider')

function makeSubscriber(): StreamListener {
  return { id: 'wc:1', onChunk: vi.fn(), onDone: vi.fn(), onPaused: vi.fn(), onError: vi.fn(), isAlive: () => true }
}

/** Flatten a history message to `{ role, text }` for order-sensitive assertions. */
function flatten(messages: { role: string; parts: Array<{ type: string; text?: string }> }[]) {
  return messages.map((m) => ({
    role: m.role,
    text: m.parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join('')
  }))
}

describe('PersistentChatContextProvider — steer continuation history', () => {
  const dbh = setupTestDatabase()
  const provider = new PersistentChatContextProvider()

  // The text a prior turn produced before it yielded to the steer; the steer continuation's
  // history must include it (it was persisted on the assistant row by the normal terminal path).
  const PARTIAL = 'partial answer so far'

  beforeEach(async () => {
    vi.mocked(resolveAssistantModelId).mockReturnValue({ assistantId: undefined, defaultModelId: MODEL_ID })
    const [providerKey, modelKey] = generateOrderKeySequence(2)
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'openai', name: 'OpenAI', isEnabled: true, orderKey: providerKey })
    await dbh.db.insert(userModelTable).values({
      id: MODEL_ID,
      providerId: 'openai',
      modelId: 'gpt-4o',
      presetModelId: 'gpt-4o',
      name: 'GPT-4o',
      isEnabled: true,
      isHidden: false,
      orderKey: modelKey
    })

    await dbh.db.insert(topicTable).values({ id: 'topic-1', activeNodeId: 'a1', orderKey: 'a0' })
    await dbh.db.insert(messageTable).values(
      withRoot('topic-1', [
        {
          id: 'u1',
          parentId: null,
          topicId: 'topic-1',
          role: 'user',
          data: { parts: [{ type: 'text', text: 'first question' }] },
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 100,
          updatedAt: 100
        },
        {
          id: 'a1',
          parentId: 'u1',
          topicId: 'topic-1',
          role: 'assistant',
          data: { parts: [{ type: 'text', text: PARTIAL }] },
          status: 'paused',
          siblingsGroupId: 1,
          modelId: MODEL_ID,
          createdAt: 200,
          updatedAt: 200
        }
      ])
    )
  })

  it('routes two model prompts independently and persists the frozen pair map for history and regeneration', async () => {
    const second = {
      id: createUniqueModelId('openai', 'gpt-4.1'),
      providerId: 'openai',
      name: 'GPT-4.1',
      apiModelId: 'gpt-4.1'
    }
    const first = { id: MODEL_ID, providerId: 'openai', name: 'GPT-4o', apiModelId: 'gpt-4o' }
    await dbh.db.insert(userModelTable).values({
      id: second.id,
      providerId: 'openai',
      modelId: 'gpt-4.1',
      presetModelId: 'gpt-4.1',
      name: 'GPT-4.1',
      orderKey: 'z1'
    })
    vi.mocked(resolveModels).mockReturnValueOnce([first, second] as any)
    const pairs = [
      { modelId: MODEL_ID, systemPrompt: 'Explain briefly' },
      { modelId: second.id, systemPrompt: 'Explain with proofs' }
    ]
    const result = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        mentionedModelIds: [MODEL_ID, second.id],
        modelPrompts: pairs,
        userMessageParts: [{ type: 'text', text: 'compare' }]
      },
      { hasLiveStream: false }
    )
    expect(result.models.map((entry) => entry.request.systemPromptOverride)).toEqual([
      'Explain briefly',
      'Explain with proofs'
    ])
    const replies = result.reservedMessages!.filter((message) => message.role === 'assistant')
    expect(replies).toHaveLength(2)
    for (const reply of replies) {
      expect(reply.metadata?.turnOptions?.modelPrompts).toEqual(pairs)
      expect(messageService.getById(reply.id).data.turnOptions?.modelPrompts).toEqual(pairs)
    }
    const user = result.reservedMessages!.find((message) => message.role === 'user')!
    const again = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: user.id,
        mentionedModelIds: [MODEL_ID]
      },
      { hasLiveStream: false }
    )
    expect(again.models[0].request.systemPromptOverride).toBe('Explain briefly')
  })

  it('snapshots the fallback prompt only for the unoverridden model, including intentional empty overrides', async () => {
    const second = {
      id: createUniqueModelId('openai', 'gpt-4.1'),
      providerId: 'openai',
      name: 'GPT-4.1',
      apiModelId: 'gpt-4.1'
    }
    await dbh.db.insert(userModelTable).values({
      id: second.id,
      providerId: 'openai',
      modelId: 'gpt-4.1',
      presetModelId: 'gpt-4.1',
      name: 'GPT-4.1',
      orderKey: 'z1'
    })
    vi.mocked(resolveModels).mockReturnValueOnce([
      { id: MODEL_ID, providerId: 'openai', name: 'GPT-4o' },
      second
    ] as any)
    const result = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        mentionedModelIds: [MODEL_ID, second.id],
        modelPrompts: [{ modelId: MODEL_ID, systemPrompt: 'Only for the first' }],
        userMessageParts: [{ type: 'text', text: 'compare' }]
      },
      { hasLiveStream: false }
    )
    expect(result.models[0].request.systemPromptOverride).toBe('Only for the first')
    expect(result.models[1].request.systemPromptOverride).toBe('')
    expect(result.models[1].request.systemPromptOverride).not.toBe(result.models[0].request.systemPromptOverride)
  })

  it('captures the current assistant fallback at submit time and does not read it again for regeneration', async () => {
    const assistant = assistantDataService.create({
      name: 'Prompt owner',
      modelId: MODEL_ID,
      prompt: 'Original assistant prompt'
    })
    topicService.update('topic-1', { assistantId: assistant.id })
    vi.mocked(resolveAssistantModelId).mockReturnValue({ assistantId: assistant.id, defaultModelId: MODEL_ID })
    const second = { id: createUniqueModelId('openai', 'gpt-4.1'), providerId: 'openai', name: 'GPT-4.1' }
    await dbh.db.insert(userModelTable).values({
      id: second.id,
      providerId: 'openai',
      modelId: 'gpt-4.1',
      presetModelId: 'gpt-4.1',
      name: 'GPT-4.1',
      orderKey: 'z1'
    })
    vi.mocked(resolveModels).mockReturnValueOnce([
      { id: MODEL_ID, providerId: 'openai', name: 'GPT-4o' },
      second
    ] as any)
    const result = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        mentionedModelIds: [MODEL_ID, second.id],
        modelPrompts: [{ modelId: second.id, systemPrompt: 'Second override' }],
        userMessageParts: [{ type: 'text', text: 'compare' }]
      },
      { hasLiveStream: false }
    )
    expect(result.models[0].request.systemPromptOverride).toBe('Original assistant prompt')
    assistantDataService.update(assistant.id, { prompt: 'Changed assistant prompt' })
    const user = result.reservedMessages!.find((message) => message.role === 'user')!
    const again = await provider.prepareDispatch(
      makeSubscriber(),
      { trigger: 'regenerate-message', topicId: 'topic-1', parentAnchorId: user.id, mentionedModelIds: [MODEL_ID] },
      { hasLiveStream: false }
    )
    expect(again.models[0].request.systemPromptOverride).toBe('Original assistant prompt')
    vi.mocked(resolveAssistantModelId).mockReturnValue({ assistantId: undefined, defaultModelId: MODEL_ID })
  })

  it('snapshots every selected fallback when a comparison submit sends an empty override list', async () => {
    const assistant = assistantDataService.create({
      name: 'Prompt owner',
      modelId: MODEL_ID,
      prompt: 'Inherited assistant prompt'
    })
    topicService.update('topic-1', { assistantId: assistant.id })
    vi.mocked(resolveAssistantModelId).mockReturnValue({ assistantId: assistant.id, defaultModelId: MODEL_ID })
    const second = { id: createUniqueModelId('openai', 'gpt-4.1'), providerId: 'openai', name: 'GPT-4.1' }
    await dbh.db.insert(userModelTable).values({
      id: second.id,
      providerId: 'openai',
      modelId: 'gpt-4.1',
      presetModelId: 'gpt-4.1',
      name: 'GPT-4.1',
      orderKey: 'z1'
    })
    vi.mocked(resolveModels).mockReturnValueOnce([
      { id: MODEL_ID, providerId: 'openai', name: 'GPT-4o' },
      second
    ] as any)
    const result = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        mentionedModelIds: [MODEL_ID, second.id],
        modelPrompts: [],
        userMessageParts: [{ type: 'text', text: 'compare' }]
      },
      { hasLiveStream: false }
    )
    expect(result.models.map((entry) => entry.request.systemPromptOverride)).toEqual([
      'Inherited assistant prompt',
      'Inherited assistant prompt'
    ])
    const replies = result.reservedMessages!.filter((message) => message.role === 'assistant')
    expect(replies).toHaveLength(2)
    for (const reply of replies) {
      expect(reply.metadata?.turnOptions?.modelPrompts).toEqual([
        { modelId: MODEL_ID, systemPrompt: 'Inherited assistant prompt' },
        { modelId: second.id, systemPrompt: 'Inherited assistant prompt' }
      ])
    }
    // An assistant edit after the snapshot must not reach the comparison's regeneration.
    assistantDataService.update(assistant.id, { prompt: 'Edited assistant prompt' })
    const user = result.reservedMessages!.find((message) => message.role === 'user')!
    const again = await provider.prepareDispatch(
      makeSubscriber(),
      { trigger: 'regenerate-message', topicId: 'topic-1', parentAnchorId: user.id, mentionedModelIds: [MODEL_ID] },
      { hasLiveStream: false }
    )
    expect(again.models[0].request.systemPromptOverride).toBe('Inherited assistant prompt')
    vi.mocked(resolveAssistantModelId).mockReturnValue({ assistantId: undefined, defaultModelId: MODEL_ID })
  })

  it('recovers stored sibling prompts for selected models missing from a narrowed resend map', async () => {
    const second = {
      id: createUniqueModelId('openai', 'gpt-4.1'),
      providerId: 'openai',
      name: 'GPT-4.1',
      apiModelId: 'gpt-4.1'
    }
    await dbh.db.insert(userModelTable).values({
      id: second.id,
      providerId: 'openai',
      modelId: 'gpt-4.1',
      presetModelId: 'gpt-4.1',
      name: 'GPT-4.1',
      orderKey: 'z1'
    })
    vi.mocked(resolveModels).mockReturnValueOnce([
      { id: MODEL_ID, providerId: 'openai', name: 'GPT-4o' },
      second
    ] as any)
    const result = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        mentionedModelIds: [MODEL_ID, second.id],
        modelPrompts: [
          { modelId: MODEL_ID, systemPrompt: 'Prompt A' },
          { modelId: second.id, systemPrompt: 'Prompt B' }
        ],
        userMessageParts: [{ type: 'text', text: 'compare' }]
      },
      { hasLiveStream: false }
    )
    const user = result.reservedMessages!.find((message) => message.role === 'user')!
    // A single-model regeneration narrowed the active map, then an edit-and-resend
    // selects both models again with only A's entry explicit.
    vi.mocked(resolveModels).mockReturnValueOnce([
      { id: MODEL_ID, providerId: 'openai', name: 'GPT-4o' },
      second
    ] as any)
    const again = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: user.id,
        mentionedModelIds: [MODEL_ID, second.id],
        modelPrompts: [{ modelId: MODEL_ID, systemPrompt: 'Prompt A' }]
      },
      { hasLiveStream: false }
    )
    expect(again.models.map((entry) => entry.request.systemPromptOverride)).toEqual(['Prompt A', 'Prompt B'])
  })

  it('rejects duplicate model prompt pairs on regeneration before merging stored copies', async () => {
    const submitted = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        mentionedModelIds: [MODEL_ID],
        modelPrompts: [{ modelId: MODEL_ID, systemPrompt: 'stored' }],
        userMessageParts: [{ type: 'text', text: 'compare' }]
      },
      { hasLiveStream: false }
    )
    const user = submitted.reservedMessages!.find((message) => message.role === 'user')!
    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'regenerate-message',
          topicId: 'topic-1',
          parentAnchorId: user.id,
          mentionedModelIds: [MODEL_ID],
          modelPrompts: [
            { modelId: MODEL_ID, systemPrompt: 'one' },
            { modelId: MODEL_ID, systemPrompt: 'two' }
          ]
        },
        { hasLiveStream: false }
      )
    ).rejects.toThrow('Duplicate model prompt')
  })

  it('rejects prompts for unselected models and duplicate pairs before writing user messages', async () => {
    const count = messageService.getChildrenByParentId('a1').length
    for (const modelPrompts of [
      [{ modelId: createUniqueModelId('wrong', 'model'), systemPrompt: 'bad' }],
      [
        { modelId: MODEL_ID, systemPrompt: 'one' },
        { modelId: MODEL_ID, systemPrompt: 'two' }
      ]
    ]) {
      await expect(
        provider.prepareDispatch(
          makeSubscriber(),
          {
            trigger: 'submit-message',
            topicId: 'topic-1',
            parentAnchorId: 'a1',
            modelPrompts,
            userMessageParts: [{ type: 'text', text: 'must not write' }]
          },
          { hasLiveStream: false }
        )
      ).rejects.toThrow()
    }
    expect(messageService.getChildrenByParentId('a1')).toHaveLength(count)
  })

  it('does not leak an earlier comparison override into a fresh subsequent user turn', async () => {
    messageService.update('a1', {
      data: { turnOptions: { modelPrompts: [{ modelId: MODEL_ID, systemPrompt: 'old' }] } }
    })
    const result = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        userMessageParts: [{ type: 'text', text: 'new' }]
      },
      { hasLiveStream: false }
    )
    expect(result.models[0].request.systemPromptOverride).toBeUndefined()
  })

  it('rebuilds a prompt that carries the paused partial when the new turn anchors on the paused row', async () => {
    // Steering: renderer's `activeNodeId` (the streaming/paused assistant row) is sent as
    // `parentAnchorId`, so the new user message is parented on the paused row.
    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        userMessageParts: [{ type: 'text', text: 'actually, change direction' }]
      },
      { hasLiveStream: false }
    )

    const history = prepared.models[0].request.messages
    expect(provider.isPersistentConversation).toBe(true)
    expect(history).toBeDefined()
    expect(flatten(history!)).toEqual([
      { role: 'user', text: 'first question' },
      // The paused partial survives into the rebuilt prompt — this is the B4 efficacy guarantee.
      { role: 'assistant', text: PARTIAL },
      { role: 'user', text: 'actually, change direction' }
    ])
  })

  it.each([{ parts: [] }, { parts: [{ type: 'step-start' as const }] }])(
    'does not replay a question stopped before an answer when the next user message arrives (%j)',
    async ({ parts }) => {
      messageService.finalizeAssistantMessage('a1', { status: 'paused', data: { parts } })
      const prepared = await provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'submit-message',
          topicId: 'topic-1',
          parentAnchorId: 'a1',
          userMessageParts: [{ type: 'text', text: 'Say hello in one short sentence.' }]
        },
        { hasLiveStream: false }
      )

      expect(await toModelMessages(prepared.models[0].request.messages!)).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Say hello in one short sentence.' }] }
      ])
      expect(messageService.getById('u1').data.parts).toEqual([{ type: 'text', text: 'first question' }])
      expect(messageService.getById('a1').status).toBe('paused')
    }
  )

  it('omits a cold-stopped question from temporary chat requests without deleting its transcript', async () => {
    const topic = temporaryChatService.createTopic({ name: 'Stopped temporary chat' })
    try {
      temporaryChatService.appendMessage(topic.id, {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Describe twenty road-trip stops.' }] }
      })
      temporaryChatService.appendMessage(topic.id, { role: 'assistant', status: 'paused', data: { parts: [] } })
      const prepared = await new TemporaryChatContextProvider().prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'submit-message',
          topicId: topic.id,
          mentionedModelIds: [MODEL_ID],
          userMessageParts: [{ type: 'text', text: 'Say hello in one short sentence.' }]
        },
        { hasLiveStream: false }
      )

      expect(await toModelMessages(prepared.models[0].request.messages!)).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Say hello in one short sentence.' }] }
      ])
      expect(temporaryChatService.listMessages(topic.id).map((entry) => entry.status)).toEqual([
        'success',
        'paused',
        'success'
      ])
    } finally {
      temporaryChatService.deleteTopic(topic.id)
    }
  })

  it('rejects duplicate mentioned models before reserving any rows', async () => {
    const childrenBefore = messageService.getChildrenByParentId('a1')

    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'submit-message',
          topicId: 'topic-1',
          parentAnchorId: 'a1',
          userMessageParts: [{ type: 'text', text: 'compare twice' }],
          mentionedModelIds: [MODEL_ID, MODEL_ID]
        },
        { hasLiveStream: false }
      )
    ).rejects.toThrow('mentionedModelIds must not contain duplicate model ids')

    expect(messageService.getChildrenByParentId('a1')).toEqual(childrenBefore)
  })

  it('fills a reserved branch and creates its assistant placeholder when the topic is idle', async () => {
    const reservedBranch = messageService.reserveBranch('a1', false)

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: reservedBranch.id,
        userMessageParts: [{ type: 'text', text: 'continue on reserved branch' }],
        targetMode: 'reserved-branch'
      },
      { hasLiveStream: false }
    )

    expect(prepared.reservedMessages?.find((message) => message.role === 'user')?.id).toBe(reservedBranch.id)
    expect(messageService.getById(reservedBranch.id)).toMatchObject({
      data: { parts: [{ type: 'text', text: 'continue on reserved branch' }] },
      modelId: MODEL_ID
    })
    expect(messageService.getChildrenByParentId(reservedBranch.id)).toHaveLength(1)
    expect(flatten(prepared.models[0].request.messages!)).toEqual([
      { role: 'user', text: 'first question' },
      { role: 'assistant', text: PARTIAL },
      { role: 'user', text: 'continue on reserved branch' }
    ])
  })

  it('rejects a reserved-branch submit during a live stream without changing the reservation', async () => {
    const reservedBranch = messageService.reserveBranch('a1', false)

    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'submit-message',
          topicId: 'topic-1',
          parentAnchorId: reservedBranch.id,
          userMessageParts: [{ type: 'text', text: 'wait for the current turn' }],
          targetMode: 'reserved-branch'
        },
        { hasLiveStream: true }
      )
    ).rejects.toThrow('Cannot submit a reserved branch while a stream is live on this topic')

    expect(messageService.getById(reservedBranch.id).data).toEqual({ parts: [] })
    expect(messageService.getChildrenByParentId(reservedBranch.id)).toEqual([])
  })

  it('does not degrade stale reserved intent into a steer after the node has already been filled', async () => {
    const reservedBranch = messageService.reserveBranch('a1', false)
    messageService.update(reservedBranch.id, { data: { parts: [{ type: 'text', text: 'already filled' }] } })

    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'submit-message',
          topicId: 'topic-1',
          parentAnchorId: reservedBranch.id,
          userMessageParts: [{ type: 'text', text: 'duplicate send' }],
          targetMode: 'reserved-branch'
        },
        { hasLiveStream: true }
      )
    ).rejects.toThrow('Cannot submit a reserved branch while a stream is live on this topic')

    expect(messageService.getById(reservedBranch.id).data.parts).toEqual([{ type: 'text', text: 'already filled' }])
    expect(messageService.getChildrenByParentId(reservedBranch.id)).toEqual([])
  })

  it('carries the persisted model of a completed assistant reply into the next request', async () => {
    await dbh.db.update(messageTable).set({ status: 'success' }).where(eq(messageTable.id, 'a1'))
    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        userMessageParts: [{ type: 'text', text: 'follow up' }]
      },
      { hasLiveStream: false }
    )

    expect(prepared.models[0].request.messages?.find((message) => message.id === 'a1')).toMatchObject({
      metadata: { modelId: MODEL_ID }
    })
  })

  it('sends only messages after the latest clear marker on the selected branch', async () => {
    await dbh.db.insert(messageTable).values([
      {
        id: 'clear-1',
        parentId: 'a1',
        topicId: 'topic-1',
        role: 'user',
        data: { parts: [{ type: 'data-clear', data: {} }] },
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 300,
        updatedAt: 300
      },
      {
        id: 'u2',
        parentId: 'clear-1',
        topicId: 'topic-1',
        role: 'user',
        data: { parts: [{ type: 'text', text: 'after boundary' }] },
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 400,
        updatedAt: 400
      },
      {
        id: 'clear-2',
        parentId: 'u2',
        topicId: 'topic-1',
        role: 'user',
        data: { parts: [{ type: 'data-clear', data: {} }] },
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 500,
        updatedAt: 500
      },
      {
        id: 'u3',
        parentId: 'clear-2',
        topicId: 'topic-1',
        role: 'user',
        data: { parts: [{ type: 'text', text: 'after latest boundary' }] },
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 600,
        updatedAt: 600
      }
    ])

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'u3',
        userMessageParts: [{ type: 'text', text: 'new question' }]
      },
      { hasLiveStream: false }
    )

    expect(flatten(prepared.models[0].request.messages!)).toEqual([
      { role: 'user', text: 'after latest boundary' },
      { role: 'user', text: 'new question' }
    ])
  })

  it('keeps the full history when the selected branch does not pass through a clear marker', async () => {
    await dbh.db.insert(messageTable).values([
      {
        id: 'clear-other-branch',
        parentId: 'a1',
        topicId: 'topic-1',
        role: 'user',
        data: { parts: [{ type: 'data-clear', data: {} }] },
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 300,
        updatedAt: 300
      },
      {
        id: 'u-old-branch',
        parentId: 'a1',
        topicId: 'topic-1',
        role: 'user',
        data: { parts: [{ type: 'text', text: 'branch without boundary' }] },
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 400,
        updatedAt: 400
      }
    ])

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'u-old-branch',
        userMessageParts: [{ type: 'text', text: 'continue old branch' }]
      },
      { hasLiveStream: false }
    )

    expect(flatten(prepared.models[0].request.messages!)).toEqual([
      { role: 'user', text: 'first question' },
      { role: 'assistant', text: PARTIAL },
      { role: 'user', text: 'branch without boundary' },
      { role: 'user', text: 'continue old branch' }
    ])
  })

  it('restores the composer-selected knowledge bases when regenerating a response', async () => {
    const knowledgeBaseIds = ['kb-selected-this-turn']
    const submitted = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        userMessageParts: [
          { type: 'text', text: 'search my selected knowledge base' },
          { type: 'data-knowledge-scope', data: { baseIds: knowledgeBaseIds } }
        ]
      },
      { hasLiveStream: false }
    )
    const userMessageId = submitted.reservedMessages?.find((message) => message.role === 'user')?.id as string

    expect(getKnowledgeBaseIdsFromParts(messageService.getById(userMessageId).data.parts ?? [])).toEqual(
      knowledgeBaseIds
    )

    const regenerated = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: userMessageId
      },
      { hasLiveStream: false }
    )

    expect(regenerated.models[0].request.knowledgeBaseIds).toEqual(knowledgeBaseIds)
  })

  it('steer-continuation: opens an assistant turn under the steer user row and preserves its content', async () => {
    // u1 → a1 → u2, where u2 is the steer the user sent mid-turn (child of the assistant row).
    await dbh.db.insert(messageTable).values({
      id: 'u2',
      parentId: 'a1',
      topicId: 'topic-1',
      role: 'user',
      data: {
        parts: [
          { type: 'text', text: 'actually do X instead' },
          { type: 'data-knowledge-scope', data: { baseIds: ['kb-selected-for-steer'] } }
        ]
      },
      status: 'success',
      siblingsGroupId: 0,
      modelId: MODEL_ID,
      createdAt: 300,
      updatedAt: 300
    })

    vi.mocked(resolveAssistantModelId).mockClear()
    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'steer-continuation',
        topicId: 'topic-1',
        userMessageId: 'u2',
        serviceTier: 'flex',
        fastMode: false
      } satisfies MainSteerContinuationRequest,
      { hasLiveStream: false }
    )

    expect(resolveAssistantModelId).not.toHaveBeenCalled()
    expect(resolveModels).toHaveBeenLastCalledWith([MODEL_ID], MODEL_ID)
    expect(prepared.models[0].request.knowledgeBaseIds).toEqual(['kb-selected-for-steer'])
    expect(prepared.models[0].request.serviceTier).toBe('flex')

    // A fresh assistant placeholder is created under u2 — no new user row.
    const children = messageService.getChildrenByParentId('u2')
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({ role: 'assistant', status: 'pending' })

    // The persisted steer row is untouched (only the model-facing copy is wrapped).
    const u2 = messageService.getById('u2')
    expect(flatten([{ role: 'user', parts: u2.data.parts ?? [] }])[0].text).toBe('actually do X instead')

    // History is the full path; only the trailing steer message is system-reminder wrapped.
    const history = prepared.models[0].request.messages!
    expect(history).toHaveLength(3)
    expect(flatten([history[0]])[0]).toEqual({ role: 'user', text: 'first question' })
    expect(flatten([history[1]])[0]).toEqual({ role: 'assistant', text: PARTIAL })
    const lastText = flatten([history[2]])[0].text
    expect(history[2].role).toBe('user')
    expect(lastText).toContain('actually do X instead')
  })

  it('drops the paused partial when the new turn does not anchor on it (precondition is necessary)', async () => {
    // Counter-case: anchoring on the prior user message (not the paused assistant row) rebuilds
    // a prompt WITHOUT the partial — proving the efficacy hinges on `parentAnchorId` = paused row.
    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'u1',
        userMessageParts: [{ type: 'text', text: 'retry from before' }]
      },
      { hasLiveStream: false }
    )

    expect(flatten(prepared.models[0].request.messages!)).toEqual([
      { role: 'user', text: 'first question' },
      { role: 'user', text: 'retry from before' }
    ])
  })

  describe('persisted assistant model resolution', () => {
    const modelB = createUniqueModelId('openai', 'model-b')
    const modelC = createUniqueModelId('openai', 'model-c')
    const regenerate = { trigger: 'regenerate-message', topicId: 'topic-1', parentAnchorId: 'u1' } as const

    beforeEach(async () => {
      const actual = await vi.importActual<typeof ModelResolution>('../modelResolution')
      vi.mocked(resolveAssistantModelId).mockImplementation(actual.resolveAssistantModelId)
      vi.mocked(resolveModels).mockImplementation(actual.resolveModels)
      return () => {
        vi.mocked(resolveAssistantModelId).mockReset()
        vi.mocked(resolveModels).mockReset()
        MockMainPreferenceServiceUtils.resetMocks()
      }
    })

    function attachAssistant(modelId: typeof MODEL_ID | null) {
      const config = { providerId: 'openai', capabilities: [], supportsStreaming: true, isEnabled: true }
      const assistant = assistantDataService.create({ name: 'Topic assistant', modelId })
      dbh.db.update(topicTable).set({ assistantId: assistant.id }).where(eq(topicTable.id, 'topic-1')).run()
      dbh.db.update(messageTable).set({ status: 'success' }).where(eq(messageTable.id, 'a1')).run()
      dbh.db
        .insert(userModelTable)
        .values([
          { ...config, id: modelB, modelId: 'model-b', name: 'Model B', orderKey: 'b0' },
          { ...config, id: modelC, modelId: 'model-c', name: 'Model C', orderKey: 'b1' }
        ])
        .run()
      return assistant
    }

    it('regenerates with the picked model repeatedly without binding the assistant', async () => {
      const assistant = attachAssistant(null)
      const request = { ...regenerate, appendToLiveGroupMessageId: 'a1', mentionedModelIds: [modelB] }
      const prepared = await provider.prepareDispatch(makeSubscriber(), request, { hasLiveStream: false })

      expect(prepared.models).toMatchObject([
        { modelId: modelB, request: { uniqueModelId: modelB, assistantId: assistant.id } }
      ])
      const id = prepared.models[0].request.messageId!
      expect(messageService.getById(id)).toMatchObject({
        parentId: 'u1',
        role: 'assistant',
        status: 'pending',
        modelId: modelB,
        data: { modelSelection: 'explicit' },
        messageSnapshot: {
          id: assistant.id,
          name: assistant.name,
          model: { id: 'model-b', name: 'Model B', provider: 'openai' }
        }
      })
      expect(assistantDataService.getById(assistant.id).modelId).toBeNull()

      const listener = prepared.listeners.find((entry) => entry instanceof PersistenceListener)!
      await listener.onDone({
        status: 'success',
        modelId: modelB,
        finalMessage: { id, role: 'assistant', parts: [{ type: 'text', text: 'answer B' }] }
      })
      const next = await provider.prepareDispatch(
        makeSubscriber(),
        { ...request, appendToLiveGroupMessageId: id, mentionedModelIds: [modelC] },
        { hasLiveStream: false }
      )
      expect(next.models[0].request.uniqueModelId).toBe(modelC)
      expect(assistantDataService.getById(assistant.id).modelId).toBeNull()
    })

    it.each([{}, { mentionedModelIds: [] }])(
      'rejects selection %j without borrowing the global default',
      async (selection) => {
        const assistant = attachAssistant(null)
        MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', MODEL_ID)
        const children = messageService.getChildrenByParentId('u1')
        await expect(
          provider.prepareDispatch(makeSubscriber(), { ...regenerate, ...selection }, { hasLiveStream: false })
        ).rejects.toThrow(new Error(`Assistant ${assistant.id} has no model configured`))
        expect(messageService.getChildrenByParentId('u1')).toEqual(children)
      }
    )

    it.each([
      { selection: [modelB], expected: modelB },
      { selection: undefined, expected: MODEL_ID }
    ])('keeps the bound default on the user row when submitting with $selection', async ({ selection, expected }) => {
      const assistant = attachAssistant(MODEL_ID)
      const prepared = await provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'submit-message',
          topicId: 'topic-1',
          parentAnchorId: 'a1',
          mentionedModelIds: selection,
          userMessageParts: [{ type: 'text', text: 'next question' }]
        },
        { hasLiveStream: false }
      )
      expect(prepared.models[0].request.uniqueModelId).toBe(expected)
      expect(messageService.getChildrenByParentId('a1')).toMatchObject([{ role: 'user', modelId: MODEL_ID }])
      expect(assistantDataService.getById(assistant.id).modelId).toBe(MODEL_ID)
    })

    it('reserves replies in selection order without a bound default', async () => {
      const assistant = attachAssistant(null)
      const prepared = await provider.prepareDispatch(
        makeSubscriber(),
        { ...regenerate, mentionedModelIds: [modelB, modelC] },
        { hasLiveStream: false }
      )
      expect(prepared.models.map(({ request }) => request.uniqueModelId)).toEqual([modelB, modelC])
      expect(prepared.models.map(({ request }) => messageService.getById(request.messageId!).modelId)).toEqual([
        modelB,
        modelC
      ])
      expect(assistantDataService.getById(assistant.id).modelId).toBeNull()
    })
  })

  it('uses an explicit assistant-less model without reading the default preference', async () => {
    const selectedModelId = createUniqueModelId('anthropic', 'claude-sonnet-4-5')
    const [providerKey, modelKey] = generateOrderKeySequence(2)
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'Anthropic', isEnabled: true, orderKey: providerKey })
    await dbh.db.insert(userModelTable).values({
      id: selectedModelId,
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      presetModelId: 'claude-sonnet-4-5',
      name: 'Claude Sonnet 4.5',
      isEnabled: true,
      isHidden: false,
      orderKey: modelKey
    })
    vi.mocked(resolveAssistantModelId).mockClear()
    vi.mocked(resolveModels).mockReturnValueOnce([
      {
        id: selectedModelId,
        name: 'Claude Sonnet 4.5',
        providerId: 'anthropic',
        apiModelId: 'claude-sonnet-4-5'
      }
    ] as ReturnType<typeof resolveModels>)

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'u1',
        mentionedModelIds: [selectedModelId],
        userMessageParts: [{ type: 'text', text: 'use the selected model' }]
      },
      { hasLiveStream: false }
    )

    expect(resolveAssistantModelId).not.toHaveBeenCalled()
    expect(resolveModels).toHaveBeenLastCalledWith([selectedModelId], selectedModelId)
    expect(prepared.models[0].modelId).toBe(selectedModelId)
    const userMessageId = prepared.reservedMessages?.find((message) => message.role === 'user')?.id as string
    expect(messageService.getById(userMessageId).modelId).toBe(selectedModelId)
    expect(messageService.getChildrenByParentId(userMessageId)[0].modelId).toBe(selectedModelId)
  })

  it('keeps a composer single-model snapshot on the default regeneration policy', async () => {
    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        mentionedModelIds: [MODEL_ID],
        userMessageParts: [{ type: 'text', text: 'ordinary single-model question' }]
      },
      { hasLiveStream: false }
    )
    const reserved = prepared.reservedMessages!.find((message) => message.role === 'assistant')!
    expect(messageService.getById(reserved.id).data.modelSelection).toBe('default')
  })

  it.each(['default', 'explicit'] as const)(
    'retains %s model selection through reservation and stream completion',
    async (modelSelection) => {
      const request = { trigger: 'regenerate-message' as const, topicId: 'topic-1', parentAnchorId: 'u1' }
      const prepared = await provider.prepareDispatch(
        makeSubscriber(),
        modelSelection === 'explicit'
          ? { ...request, mentionedModelIds: [MODEL_ID], appendToLiveGroupMessageId: 'a1' }
          : request,
        { hasLiveStream: false }
      )
      const reserved = prepared.reservedMessages!.find((message) => message.role === 'assistant')!
      expect(reserved.metadata?.modelSelection).toBe(modelSelection)
      expect(messageService.getById(reserved.id).data.modelSelection).toBe(modelSelection)

      const listener = prepared.listeners.find((entry) => entry instanceof PersistenceListener)!
      await listener.onDone({
        status: 'success',
        modelId: MODEL_ID,
        finalMessage: { id: reserved.id, role: 'assistant', parts: [{ type: 'text', text: 'completed answer' }] }
      })

      expect(messageService.getById(reserved.id)).toMatchObject({
        status: 'success',
        data: { parts: [{ type: 'text', text: 'completed answer' }], modelSelection }
      })
    }
  )

  it.each(['submit-message', 'steer-continuation'] as const)(
    'freezes the current assistant image into %s placeholders',
    async (trigger) => {
      const fileId = '019606a0-0000-7000-8000-00000000aa06' as FileEntryId
      dbh.db
        .insert(fileEntryTable)
        .values({
          id: fileId,
          origin: 'internal',
          name: 'avatar',
          ext: 'webp',
          size: 1,
          cleanupPolicy: 'delete_when_unreferenced'
        })
        .run()
      const assistant = assistantDataService.create({ name: 'Frozen author', modelId: MODEL_ID })
      dbh.db.update(topicTable).set({ assistantId: assistant.id }).where(eq(topicTable.id, 'topic-1')).run()
      dbh.db.transaction((tx) => assistantDataService.setAvatarSlotTx(tx, assistant.id, fileId))
      vi.mocked(resolveAssistantModelId).mockReturnValueOnce({ assistantId: assistant.id, defaultModelId: MODEL_ID })
      const request =
        trigger === 'steer-continuation'
          ? { topicId: 'topic-1', trigger, userMessageId: 'u1', fastMode: false }
          : { topicId: 'topic-1', trigger, userMessageParts: [{ type: 'text' as const, text: 'question' }] }
      const result = await provider.prepareDispatch(makeSubscriber(), request, { hasLiveStream: false })
      const placeholder = messageService.getById(result.models[0].request.messageId!)
      expect(placeholder.messageSnapshot).toMatchObject({
        id: assistant.id,
        name: assistant.name,
        emoji: assistant.emoji,
        avatarFileId: fileId
      })
      expect(fileRefService.findBySource({ sourceType: 'chat_message', sourceId: placeholder.id })).toEqual([
        expect.objectContaining({ role: 'author_avatar', fileEntryId: fileId })
      ])
    }
  )

  it('fans out @-mentioned siblings: shared siblingsGroupId, one placeholder per model, aligned placeholders[i]/turnRootSpans[i]', async () => {
    // Two @-mentioned models → two assistant placeholders sharing one siblings group.
    // All placeholders share the container traceId now; assert the per-model row and span
    // line up by index (keyed on modelId) so a fan-out never crosses streams.
    const MODEL_A = createUniqueModelId('openai', 'gpt-4o') // already seeded in beforeEach
    const MODEL_B = createUniqueModelId('anthropic', 'claude-sonnet-4-5')
    // Placeholder rows FK to user_model(id) — seed the second @-mentioned model.
    const [bProviderKey, bModelKey] = generateOrderKeySequence(2)
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'Anthropic', isEnabled: true, orderKey: bProviderKey })
    await dbh.db.insert(userModelTable).values({
      id: MODEL_B,
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      presetModelId: 'claude-sonnet-4-5',
      name: 'Claude Sonnet 4.5',
      isEnabled: true,
      isHidden: false,
      orderKey: bModelKey
    })
    vi.mocked(resolveModels).mockReturnValueOnce([
      { id: MODEL_A, name: 'GPT-4o', providerId: 'openai', apiModelId: 'gpt-4o' },
      { id: MODEL_B, name: 'Claude Sonnet 4.5', providerId: 'anthropic', apiModelId: 'claude-sonnet-4-5' }
    ] as ReturnType<typeof resolveModels>)
    vi.mocked(resolvePersistentSiblingsGroupId).mockReturnValueOnce(42)
    // Distinct span per call so index alignment is observable.
    const spanA = { end: vi.fn() }
    const spanB = { end: vi.fn() }
    vi.mocked(startAiChildTurnSpan)
      .mockReturnValueOnce({ rootSpan: spanA } as unknown as ReturnType<typeof startAiChildTurnSpan>)
      .mockReturnValueOnce({ rootSpan: spanB } as unknown as ReturnType<typeof startAiChildTurnSpan>)

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'u1',
        mentionedModelIds: [MODEL_A, MODEL_B],
        userMessageParts: [{ type: 'text', text: 'ask both models' }]
      },
      { hasLiveStream: false }
    )

    // Shared sibling group.
    expect(prepared.siblingsGroupId).toBe(42)

    // One execution per model, in mention order, each carrying its own root span.
    expect(prepared.models.map((m) => m.modelId)).toEqual([MODEL_A, MODEL_B])
    expect(prepared.models[0].rootSpan).toBe(spanA)
    expect(prepared.models[1].rootSpan).toBe(spanB)

    // One persisted placeholder per model, both in the shared group, each routed to its
    // own request — placeholders[i]/turnRootSpans[i] alignment proven via per-row modelId.
    const userMessageId = prepared.reservedMessages?.find((message) => message.role === 'user')?.id as string
    const placeholders = messageService.getChildrenByParentId(userMessageId)
    expect(placeholders).toHaveLength(2)
    const byModel = new Map(placeholders.map((p) => [p.modelId, p]))
    const phA = byModel.get(MODEL_A)
    const phB = byModel.get(MODEL_B)
    expect(phA?.modelId).toBe(MODEL_A)
    expect(phB?.modelId).toBe(MODEL_B)
    expect(phA?.siblingsGroupId).toBe(42)
    expect(phB?.siblingsGroupId).toBe(42)
    expect(phA?.data.modelSelection).toBe('explicit')
    expect(phB?.data.modelSelection).toBe('explicit')
    expect(prepared.models[0].request.messageId).toBe(phA?.id)
    expect(prepared.models[1].request.messageId).toBe(phB?.id)

    // One PersistenceListener per placeholder — no missing/extra/duplicate listener for a fan-out.
    const persistenceListeners = prepared.listeners.filter((l) => l instanceof PersistenceListener)
    expect(persistenceListeners).toHaveLength(2)
    // Each listener is keyed (via its sqlite-backed id `persistence:sqlite:<topicId>:<modelId>`) to the
    // model whose execution carries the matching placeholder messageId — so terminal events route to the
    // right row. modelId order matches the per-model executions, proving listener[i] ↔ placeholder[i].
    expect(persistenceListeners.map((l) => l.id)).toEqual([
      `persistence:sqlite:topic-1:${MODEL_A}`,
      `persistence:sqlite:topic-1:${MODEL_B}`
    ])

    // One trace tree per topic: both models' `ai.turn` spans are parented under the
    // same container trace, and that id is the topic's persisted ensureTraceId.
    const containerTraceId = topicService.ensureTraceId('topic-1')
    const [callA, callB] = vi.mocked(startAiChildTurnSpan).mock.calls.slice(-2)
    expect(callA[3]).toBe(containerTraceId)
    expect(callB[3]).toBe(containerTraceId)
  })

  it('appends an @-selected model through another sibling in the live reply group', async () => {
    const appendedModelId = createUniqueModelId('anthropic', 'claude-sonnet-4-5')
    const settledSiblingModelId = createUniqueModelId('openai', 'gpt-4.1')
    const [providerKey, modelKey, settledSiblingModelKey] = generateOrderKeySequence(3)
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'Anthropic', isEnabled: true, orderKey: providerKey })
    await dbh.db.insert(userModelTable).values([
      {
        id: appendedModelId,
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        presetModelId: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        isEnabled: true,
        isHidden: false,
        orderKey: modelKey
      },
      {
        id: settledSiblingModelId,
        providerId: 'openai',
        modelId: 'gpt-4.1',
        presetModelId: 'gpt-4.1',
        name: 'GPT-4.1',
        isEnabled: true,
        isHidden: false,
        orderKey: settledSiblingModelKey
      }
    ])
    vi.mocked(resolveModels).mockReturnValueOnce([
      {
        id: appendedModelId,
        name: 'Claude Sonnet 4.5',
        providerId: 'anthropic',
        apiModelId: 'claude-sonnet-4-5'
      }
    ] as ReturnType<typeof resolveModels>)
    vi.mocked(resolvePersistentSiblingsGroupId).mockReturnValueOnce(1)
    await dbh.db.insert(messageTable).values({
      id: 'a2',
      parentId: 'u1',
      topicId: 'topic-1',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'settled sibling' }] },
      status: 'success',
      siblingsGroupId: 1,
      modelId: settledSiblingModelId,
      createdAt: 250,
      updatedAt: 250
    })
    const userSelectedBranch = messageService.reserveBranch('a2', true)
    aiStreamManager.admitLiveExecutionChange.mockReturnValueOnce({
      mode: 'append-live',
      groupAnchorMessageId: 'a1'
    })

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'u1',
        appendToLiveGroupMessageId: 'a2',
        mentionedModelIds: [appendedModelId]
      },
      { hasLiveStream: true }
    )

    const children = messageService.getChildrenByParentId('u1')
    const appended = children.find((message) => message.modelId === appendedModelId)
    expect(appended).toMatchObject({ parentId: 'u1', status: 'pending', siblingsGroupId: 1 })
    expect(prepared).toMatchObject({
      liveExecutionChange: {
        mode: 'append',
        groupAnchorMessageId: 'a1',
        parentAnchorId: 'u1',
        siblingsGroupId: 1,
        activateFallback: true
      },
      preserveActiveNode: true,
      siblingsGroupId: 1
    })
    expect(prepared.models[0].request.messageId).toBe(appended?.id)
    expect(messageService.getById(userSelectedBranch.id).parentId).toBe('a2')
    expect(topicService.getById('topic-1')?.activeNodeId).toBe(userSelectedBranch.id)
  })

  it('rejects an @-selected model when only another reply group is live', async () => {
    aiStreamManager.admitLiveExecutionChange.mockImplementationOnce(() => {
      throw new AiStreamAdmissionError(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)
    })
    await dbh.db.insert(messageTable).values({
      id: 'a2',
      parentId: 'u1',
      topicId: 'topic-1',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'different group' }] },
      status: 'success',
      siblingsGroupId: 2,
      modelId: MODEL_ID,
      createdAt: 250,
      updatedAt: 250
    })

    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'regenerate-message',
          topicId: 'topic-1',
          parentAnchorId: 'u1',
          appendToLiveGroupMessageId: 'a2',
          mentionedModelIds: [MODEL_ID]
        },
        { hasLiveStream: true }
      )
    ).rejects.toMatchObject({ reason: aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP })

    expect(messageService.getChildrenByParentId('u1')).toHaveLength(2)
  })

  it('rejects a live anchor with the same sibling id under another parent', async () => {
    aiStreamManager.admitLiveExecutionChange.mockImplementationOnce(() => {
      throw new AiStreamAdmissionError(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)
    })
    await dbh.db.insert(messageTable).values([
      {
        id: 'u2',
        parentId: 'a1',
        topicId: 'topic-1',
        role: 'user',
        data: { parts: [{ type: 'text', text: 'another turn' }] },
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 300,
        updatedAt: 300
      },
      {
        id: 'a3',
        parentId: 'u2',
        topicId: 'topic-1',
        role: 'assistant',
        data: { parts: [] },
        status: 'pending',
        siblingsGroupId: 1,
        modelId: MODEL_ID,
        createdAt: 400,
        updatedAt: 400
      }
    ])

    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'regenerate-message',
          topicId: 'topic-1',
          parentAnchorId: 'u1',
          appendToLiveGroupMessageId: 'a1',
          mentionedModelIds: [createUniqueModelId('anthropic', 'claude-sonnet-4-5')]
        },
        { hasLiveStream: true }
      )
    ).rejects.toMatchObject({ reason: aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP })
  })
})

describe('PersistentChatContextProvider — prepareContinueDispatch (resume-after-approval)', () => {
  const dbh = setupTestDatabase()
  const provider = new PersistentChatContextProvider()

  // The anchor's persisted model differs from the test's default model so a
  // reuse failure (resolving the default instead of the anchor) is observable.
  const ANCHOR_MODEL_ID = createUniqueModelId('openai', 'gpt-4o-mini')
  const APPROVAL_ID = 'approval-1'

  beforeEach(async () => {
    vi.clearAllMocks()
    const [providerKey, modelKey, anchorModelKey] = generateOrderKeySequence(3)
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'openai', name: 'OpenAI', isEnabled: true, orderKey: providerKey })
    await dbh.db.insert(userModelTable).values([
      {
        id: MODEL_ID,
        providerId: 'openai',
        modelId: 'gpt-4o',
        presetModelId: 'gpt-4o',
        name: 'GPT-4o',
        isEnabled: true,
        isHidden: false,
        orderKey: modelKey
      },
      {
        id: ANCHOR_MODEL_ID,
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        presetModelId: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        isEnabled: true,
        isHidden: false,
        orderKey: anchorModelKey
      }
    ])

    // topic-2 is a real but empty topic — lets the wrong-topic test reach the belonging
    // guard inside prepareContinueDispatch instead of failing earlier on a missing topic.
    await dbh.db.insert(topicTable).values([
      { id: 'topic-1', activeNodeId: 'a1', orderKey: 'a0' },
      { id: 'topic-2', activeNodeId: null, orderKey: 'a1' }
    ])
    await dbh.db.insert(messageTable).values(
      withRoot('topic-1', [
        {
          id: 'u1',
          parentId: null,
          topicId: 'topic-1',
          role: 'user',
          data: {
            parts: [
              { type: 'text', text: 'run the tool' },
              { type: 'data-knowledge-scope', data: { baseIds: ['kb-selected-for-approved-tool'] } }
            ]
          },
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 100,
          updatedAt: 100
        },
        {
          // Assistant turn paused on a tool-approval-request — the renderer's decision arrives here.
          id: 'a1',
          parentId: 'u1',
          topicId: 'topic-1',
          role: 'assistant',
          data: {
            turnOptions: { reasoningEffort: 'high', serviceTier: 'flex', fastMode: true },
            parts: [
              { type: 'text', text: 'let me call a tool' },
              {
                type: 'tool-fetch_url',
                toolCallId: 'call-1',
                state: 'approval-requested',
                input: { url: 'https://example.com' },
                approval: { id: APPROVAL_ID }
              }
            ]
          },
          status: 'success',
          siblingsGroupId: 1,
          modelId: ANCHOR_MODEL_ID,
          messageSnapshot: {
            id: 'asst-1',
            name: 'Anchor Assistant',
            emoji: '🤖',
            model: { id: 'gpt-4o-mini', name: 'GPT-4o mini', provider: 'openai' }
          },
          stats: {
            runtimeTiming: {
              startedAt: 1_000,
              completedAt: 2_000,
              spans: []
            }
          },
          createdAt: 200,
          updatedAt: 200
        }
      ])
    )
  })

  it('rejects when the anchor is not an assistant message (anchor guard)', async () => {
    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'continue-conversation',
          topicId: 'topic-1',
          parentAnchorId: 'u1', // a user message — invalid continue anchor
          approvalDecisions: []
        },
        { hasLiveStream: false }
      )
    ).rejects.toThrow(/anchor must be an assistant message/)
  })

  it('rejects when the anchor belongs to a different topic (anchor guard)', async () => {
    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'continue-conversation',
          topicId: 'topic-2', // anchor a1 lives on topic-1
          parentAnchorId: 'a1',
          approvalDecisions: []
        },
        { hasLiveStream: false }
      )
    ).rejects.toThrow(/anchor does not belong to topic topic-2/)
  })

  it('flips the anchor status to pending and applies the approval decision to its parts', async () => {
    await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'continue-conversation',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        approvalDecisions: [{ approvalId: APPROVAL_ID, approved: true }]
      },
      { hasLiveStream: false }
    )

    const anchor = messageService.getById('a1')
    expect(anchor.status).toBe('pending')
    const toolPart = (anchor.data.parts ?? []).find((p) => p.type === 'tool-fetch_url') as
      | { state: string; approval?: { id: string; approved?: boolean } }
      | undefined
    expect(toolPart?.state).toBe('approval-responded')
    expect(toolPart?.approval).toEqual({ id: APPROVAL_ID, approved: true })
    expect(anchor.data.turnOptions).toEqual({ reasoningEffort: 'high', serviceTier: 'flex', fastMode: true })
  })

  it("reuses the anchor's model and re-anchors history on the assistant row (no new placeholder)", async () => {
    const beforeCount = messageService.getPathToNode('a1').length
    vi.mocked(resolveModels).mockReturnValueOnce([
      { id: ANCHOR_MODEL_ID, name: 'GPT-4o mini', providerId: 'openai', apiModelId: 'gpt-4o-mini' }
    ] as ReturnType<typeof resolveModels>)

    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'continue-conversation',
        topicId: 'topic-1',
        parentAnchorId: 'a1',
        approvalDecisions: [{ approvalId: APPROVAL_ID, approved: true }]
      },
      { hasLiveStream: false }
    )

    // Model reuse: the anchor's persisted modelId is what gets resolved, not the topic default.
    expect(resolveAssistantModelId).not.toHaveBeenCalled()
    expect(resolveModels).toHaveBeenCalledWith([ANCHOR_MODEL_ID], ANCHOR_MODEL_ID)

    // Single model, no sibling group, anchored back on the assistant row.
    expect(prepared.siblingsGroupId).toBeUndefined()
    expect(prepared.models).toHaveLength(1)
    expect(prepared.models[0].modelId).toBe(ANCHOR_MODEL_ID)
    expect(prepared.models[0].request.messageId).toBe('a1')
    expect(prepared.models[0].request.knowledgeBaseIds).toEqual(['kb-selected-for-approved-tool'])
    expect(prepared.models[0].runtimeTimingSeed).toEqual({
      startedAt: 1_000,
      completedAt: 2_000,
      spans: []
    })
    expect(prepared.models[0].request.reasoningEffort).toBe('high')
    expect(prepared.models[0].request.serviceTier).toBe('flex')
    expect(prepared.models[0].request.fastMode).toBe(true)

    // No placeholder row was created — the path to the anchor is unchanged.
    const afterCount = messageService.getPathToNode('a1').length
    expect(afterCount).toBe(beforeCount)

    // History anchors on the assistant row and carries the approval-responded part.
    const history = prepared.models[0].request.messages
    expect(history?.map((m) => m.role)).toEqual(['user', 'assistant'])
    const lastAssistant = history?.[history.length - 1]
    const toolPart = lastAssistant?.parts.find((p) => p.type === 'tool-fetch_url') as { state: string } | undefined
    expect(toolPart?.state).toBe('approval-responded')
  })

  it('rejects submit and live-stream steer with a genuinely disabled provider without persisting any rows (#29970)', async () => {
    const actualModelResolution = await vi.importActual<typeof ModelResolution>('../modelResolution')
    dbh.db.update(userProviderTable).set({ isEnabled: false }).where(eq(userProviderTable.providerId, 'openai')).run()

    const topicRowIds = () =>
      dbh.db
        .select({ id: messageTable.id })
        .from(messageTable)
        .where(eq(messageTable.topicId, 'topic-1'))
        .all()
        .map((row) => row.id)
    const beforeRowIds = topicRowIds()
    const beforeChildren = messageService.getChildrenByParentId('a1')
    const beforeActiveNodeId = topicService.getById('topic-1').activeNodeId

    vi.mocked(resolveModels).mockImplementationOnce(actualModelResolution.resolveModels)
    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'submit-message',
          topicId: 'topic-1',
          parentAnchorId: 'a1',
          userMessageParts: [{ type: 'text', text: 'Hello' }]
        },
        { hasLiveStream: false }
      )
    ).rejects.toThrow(AiStreamAdmissionError)

    expect(topicRowIds()).toEqual(beforeRowIds)
    expect(messageService.getChildrenByParentId('a1')).toEqual(beforeChildren)
    expect(topicService.getById('topic-1').activeNodeId).toBe(beforeActiveNodeId)

    vi.mocked(resolveModels).mockImplementationOnce(actualModelResolution.resolveModels)
    await expect(
      provider.prepareDispatch(
        makeSubscriber(),
        {
          trigger: 'submit-message',
          topicId: 'topic-1',
          parentAnchorId: 'a1',
          userMessageParts: [{ type: 'text', text: 'Steer hello' }]
        },
        { hasLiveStream: true }
      )
    ).rejects.toMatchObject({ reason: aiStreamAdmissionReasons.PROVIDER_DISABLED })

    expect(topicRowIds()).toEqual(beforeRowIds)
    expect(messageService.getChildrenByParentId('a1')).toEqual(beforeChildren)
    expect(topicService.getById('topic-1').activeNodeId).toBe(beforeActiveNodeId)
  })
})

describe('PersistentChatContextProvider — prepareAssistantRetry', () => {
  const dbh = setupTestDatabase()
  const provider = new PersistentChatContextProvider()

  beforeEach(async () => {
    aiStreamManager.awaitExecutionRetry.mockReset()
    aiStreamManager.awaitExecutionRetry.mockResolvedValue({ mode: 'start' })

    const [providerKey, modelKey] = generateOrderKeySequence(2)
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'openai', name: 'OpenAI', isEnabled: true, orderKey: providerKey })
    await dbh.db.insert(userModelTable).values({
      id: MODEL_ID,
      providerId: 'openai',
      modelId: 'gpt-4o',
      presetModelId: 'gpt-4o',
      name: 'GPT-4o',
      isEnabled: true,
      isHidden: false,
      orderKey: modelKey
    })

    await dbh.db.insert(topicTable).values({ id: 'topic-1', activeNodeId: 'a1', orderKey: 'a0' })
    await dbh.db.insert(messageTable).values(
      withRoot('topic-1', [
        {
          id: 'u1',
          parentId: null,
          topicId: 'topic-1',
          role: 'user',
          data: { parts: [{ type: 'text', text: 'first question' }] },
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 100,
          updatedAt: 100
        },
        {
          id: 'a1',
          parentId: 'u1',
          topicId: 'topic-1',
          role: 'assistant',
          data: {
            parts: [{ type: 'data-error', data: { message: 'first failure' } }],
            turnOptions: { reasoningEffort: 'low', serviceTier: 'flex', fastMode: true }
          },
          status: 'error',
          siblingsGroupId: 1,
          modelId: MODEL_ID,
          createdAt: 200,
          updatedAt: 200
        }
      ])
    )
  })

  it('persists and returns the resolved turnOptions in reservedMessages when retrying a failed assistant reply', async () => {
    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'u1',
        retryMessageId: 'a1',
        mentionedModelIds: [MODEL_ID],
        reasoningEffort: 'high',
        serviceTier: 'standard',
        fastMode: false
      },
      { hasLiveStream: false }
    )

    expect(prepared.models[0].request.reasoningEffort).toBe('high')
    expect(prepared.models[0].request.serviceTier).toBe('standard')
    expect(prepared.models[0].request.fastMode).toBe(false)
    expect(prepared.reservedMessages?.[0]?.metadata?.turnOptions).toEqual({
      reasoningEffort: 'high',
      serviceTier: 'standard',
      fastMode: false
    })
    expect(messageService.getById('a1').data.turnOptions).toEqual({
      reasoningEffort: 'high',
      serviceTier: 'standard',
      fastMode: false
    })
  })

  it('inherits stored turnOptions into reservedMessages and SQLite when retry request omits them', async () => {
    const prepared = await provider.prepareDispatch(
      makeSubscriber(),
      {
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'u1',
        retryMessageId: 'a1',
        mentionedModelIds: [MODEL_ID]
      },
      { hasLiveStream: false }
    )

    expect(prepared.models[0].request.reasoningEffort).toBe('low')
    expect(prepared.models[0].request.serviceTier).toBe('flex')
    expect(prepared.models[0].request.fastMode).toBe(true)
    expect(prepared.reservedMessages?.[0]?.metadata?.turnOptions).toEqual({
      reasoningEffort: 'low',
      serviceTier: 'flex',
      fastMode: true
    })
    expect(messageService.getById('a1').data.turnOptions).toEqual({
      reasoningEffort: 'low',
      serviceTier: 'flex',
      fastMode: true
    })
  })
})
