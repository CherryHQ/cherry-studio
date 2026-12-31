import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { temporaryChatService } from '@data/services/TemporaryChatService'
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
      streamText: (...args: Parameters<AiService['streamText']>) => services.ai!.streamText(...args),
      streamSingleStep: (...args: Parameters<AiService['streamSingleStep']>) => services.ai!.streamSingleStep(...args)
    },
    ApiGatewayService: {
      isInternalRequest: () => true,
      captureAgentSessionUsage: () => ({ headers: {}, release: () => {} }),
      resolveAgentSessionUsage: () => undefined,
      resolveInProcessAgentUsage: (input: { sessionId: string }) => ({ agentSessionId: input.sessionId })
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
  })

  it.each([1, 2])(
    'persists an empty pause and delivers the next reply without resending the stopped instruction (conversation %s)',
    async () => {
      const topic = temporaryChatService.createTopic({ name: 'Stop before output' })
      try {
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
        await vi.waitFor(
          () => {
            expect(subscriber.onError).not.toHaveBeenCalled()
            expect(firstRequestReceived).toBe(true)
          },
          { timeout: 5_000 }
        )
        await manager.abortAndDrain(topic.id, 'user-requested')
        stalled?.close()
        stalled = undefined
        const paused = temporaryChatService.listMessages(topic.id).at(-1)!
        expect(paused).toMatchObject({ role: 'assistant', status: 'paused', data: { parts: [] } })

        ai.on({ model: 'test-model' }, { content: 'Hello!' })
        await manager.dispatch(subscriber, {
          trigger: 'submit-message',
          topicId: topic.id,
          mentionedModelIds: ['stop-test::test-model'],
          userMessageParts: [{ type: 'text', text: nextPrompt }]
        })
        await vi.waitFor(() => expect(ai.wireRequests).toHaveLength(2))
        expect(ai.wireRequests.at(-1)?.body.messages).toEqual([{ role: 'user', content: nextPrompt }])
        await vi.waitFor(() => {
          const reply = temporaryChatService.listMessages(topic.id).at(-1)!
          expect(reply.status).toBe('success')
          expect(reply.data.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Hello!' }))
        })
        expect(subscriber.onError).not.toHaveBeenCalled()
      } finally {
        if (temporaryChatService.hasTopic(topic.id)) temporaryChatService.deleteTopic(topic.id)
      }
    }
  )
})
