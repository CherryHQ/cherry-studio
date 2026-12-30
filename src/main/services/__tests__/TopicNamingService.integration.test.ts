import { rootRow, setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { messageService } from '@data/services/MessageService'
import { topicService } from '@data/services/TopicService'
import type { PreparedDispatch } from '@main/ai/streamManager/context/ChatContextProvider'
import { PersistentChatContextProvider } from '@main/ai/streamManager/context/PersistentChatContextProvider'
import { PersistenceListener } from '@main/ai/streamManager/listeners/PersistenceListener'
import type { StreamListener } from '@main/ai/streamManager/types'

import { topicNamingService } from '../TopicNamingService'

const TOPIC_ID = 'topic-naming'
const MODEL_ID = 'openai::gpt-4o-mini'

describe('regular topic naming through dispatch and persistence', () => {
  const dbh = setupTestDatabase()
  const generateText = vi.fn()
  const provider = new PersistentChatContextProvider()
  const subscriber: StreamListener = {
    id: 'naming-test',
    isAlive: () => true,
    onChunk: () => {},
    onDone: () => {},
    onPaused: () => {},
    onError: () => {}
  }

  beforeEach(() => {
    generateText.mockReset().mockResolvedValue({ text: 'Project plan' })
    MockApplicationUtils.setService('AiService', { generateText })
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', MODEL_ID)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', MODEL_ID)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', false)
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'openai', name: 'OpenAI', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: MODEL_ID,
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false,
        orderKey: 'a0',
        contextWindow: 128000
      })
      .run()
    dbh.db.insert(topicTable).values({ id: TOPIC_ID, orderKey: 'a0' }).run()
    dbh.db.insert(messageTable).values(rootRow(TOPIC_ID)).run()
  })

  afterEach(() => MockApplicationUtils.resetServices())

  function prepareTurn(text: string) {
    return provider.prepareDispatch(
      subscriber,
      {
        trigger: 'submit-message',
        topicId: TOPIC_ID,
        parentAnchorId: topicService.getById(TOPIC_ID).activeNodeId ?? undefined,
        userMessageParts: [{ type: 'text', text }]
      },
      { hasLiveStream: false }
    )
  }

  async function finishTurn(prepared: PreparedDispatch) {
    const assistant = prepared.reservedMessages!.find((message) => message.role === 'assistant')!
    const listener = prepared.listeners.find((candidate) => candidate instanceof PersistenceListener)!
    try {
      await listener.onDone({
        status: 'success',
        modelId: prepared.models[0].modelId,
        finalMessage: { ...assistant, parts: [{ type: 'text', text: 'Assistant response' }] }
      })
      await Promise.all(topicNamingService.inFlightWrites().values())
      expect(messageService.getById(assistant.id)).toMatchObject({
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Assistant response' }] }
      })
    } finally {
      for (const execution of prepared.models) execution.rootSpan?.end()
    }
  }

  it('replaces the temporary title actually persisted by the regular-chat writer', async () => {
    const prepared = await prepareTurn('Discuss "project" milestones')
    expect(topicService.getById(TOPIC_ID).name).toBe('Discuss  project  milestones')

    await finishTurn(prepared)

    expect(topicService.getById(TOPIC_ID).name).toBe('Project plan')
  })

  it('keeps a generated title after Clear Messages and a quote-prefixed new turn', async () => {
    await finishTurn(await prepareTurn('Discuss project milestones'))
    expect(topicService.getById(TOPIC_ID).name).toBe('Project plan')

    messageService.clearTopicMessages(TOPIC_ID)
    expect(topicService.getById(TOPIC_ID)).toMatchObject({ name: 'Project plan', activeNodeId: undefined })
    generateText.mockResolvedValue({ text: 'Replacement summary' })

    const prepared = await prepareTurn('"'.repeat(50) + 'Project plan')
    await finishTurn(prepared)

    expect(topicService.getById(TOPIC_ID).name).toBe('Project plan')
  })

  it('still summarizes an unnamed topic when its truncated quote prefix cannot form a temporary title', async () => {
    const prepared = await prepareTurn('"'.repeat(50) + 'Discuss project milestones')
    expect(topicService.getById(TOPIC_ID).name).toBe('')

    await finishTurn(prepared)

    expect(topicService.getById(TOPIC_ID).name).toBe('Project plan')
  })
})
