import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { messageService } from '@data/services/MessageService'
import { topicService } from '@data/services/TopicService'
import { AiService } from '@main/ai/AiService'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import type { StreamListener } from '@main/ai/streamManager/types'
import { BaseService } from '@main/core/lifecycle'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

const services = vi.hoisted(() => ({
  manager: undefined as AiStreamManager | undefined,
  ai: undefined as AiService | undefined
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    ...defaultServiceInstances,
    AiStreamManager: {
      admitLiveExecutionChange: (...args: Parameters<AiStreamManager['admitLiveExecutionChange']>) =>
        services.manager!.admitLiveExecutionChange(...args)
    },
    AiService: {
      streamText: (...args: Parameters<AiService['streamText']>) => services.ai!.streamText(...args)
    }
  }
  return mockApplicationFactory(overrides)
})

const stoppedPrompt = 'Describe a long and imaginary road trip, with twenty numbered stops.'
const nextPrompt = 'Say hello in one short sentence.'

describe('chat stop before first output and next turn (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase()
  let firstRequestReceived: boolean
  let stalled: ReadableStreamDefaultController<Uint8Array> | undefined
  const ai = setupAiPipeline({
    wireTap: (body) => {
      if (!JSON.stringify(body.messages).includes(stoppedPrompt)) return
      firstRequestReceived = true
      return new Response(new ReadableStream<Uint8Array>({ start: (controller) => (stalled = controller) }), {
        headers: { 'Content-Type': 'text/event-stream' }
      })
    }
  })

  beforeEach(() => {
    firstRequestReceived = false
    BaseService.resetInstances()
    services.manager = new AiStreamManager()
    services.ai = new AiService()
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'stop-test',
        name: 'Stop test provider',
        isEnabled: true,
        orderKey: 'a0',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: ai.baseUrl, adapterFamily: 'openai' }
        },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'stop-test::test-model',
        providerId: 'stop-test',
        modelId: 'test-model',
        name: 'Test model',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })
      .run()
  })

  afterEach(async () => {
    await services.manager?._doStop()
    await services.manager?._doDestroy()
    stalled?.close()
    stalled = undefined
    vi.restoreAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it.each([false, true])(
    'delivers the next reply without resending the stopped instruction (unavailable compressor: %s)',
    async (unavailable) => {
      if (unavailable) {
        MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', true)
        MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', true)
        MockMainPreferenceServiceUtils.setPreferenceValue(
          'chat.context_settings.compress.model_id',
          'stop-test::missing'
        )
      }
      const topic = topicService.create({ name: 'Stop before output' })
      const subscriber: StreamListener = {
        id: 'stop-test',
        onChunk: vi.fn(),
        onDone: vi.fn(),
        onPaused: vi.fn(),
        onError: vi.fn(),
        isAlive: () => true
      }
      const manager = services.manager!
      await manager._doInit()
      await manager.dispatch(subscriber, {
        trigger: 'submit-message',
        topicId: topic.id,
        mentionedModelIds: ['stop-test::test-model'],
        userMessageParts: [{ type: 'text', text: stoppedPrompt }]
      })
      await vi.waitFor(() => expect(firstRequestReceived).toBe(true))
      await manager.abortAndDrain(topic.id, 'user-requested')
      stalled?.close()
      stalled = undefined
      const pausedId = topicService.getById(topic.id).activeNodeId!
      const paused = messageService.getById(pausedId)
      expect(paused).toMatchObject({ role: 'assistant', status: 'paused' })
      expect(paused.data.parts).toMatchObject(
        unavailable ? [{ type: 'data-compaction-anchor', data: { status: 'failed', reason: 'model-unavailable' } }] : []
      )

      ai.on({ model: 'test-model' }, { content: 'Hello!' })
      await manager.dispatch(subscriber, {
        trigger: 'submit-message',
        topicId: topic.id,
        parentAnchorId: paused.id,
        mentionedModelIds: ['stop-test::test-model'],
        userMessageParts: [{ type: 'text', text: nextPrompt }]
      })
      await vi.waitFor(() => expect(ai.wireRequests).toHaveLength(2))
      expect(ai.wireRequests.at(-1)?.body.messages).toEqual([{ role: 'user', content: nextPrompt }])
      await vi.waitFor(() => {
        const reply = messageService.getById(topicService.getById(topic.id).activeNodeId!)
        expect(reply.status).toBe('success')
        expect(reply.data.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Hello!' }))
      })
      expect(subscriber.onError).not.toHaveBeenCalled()
    }
  )
})
