import '@data/services/MessageService'
import { setupTestDatabase, withRoot } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import type { UIMessageChunk } from 'ai'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import type { AiService } from '@main/ai/AiService'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { PersistenceListener } from '@main/ai/streamManager/listeners/PersistenceListener'
import { MessageServiceBackend } from '@main/ai/streamManager/persistence/backends/MessageServiceBackend'
import type {
  AiStreamManagerConfig,
  StreamDoneResult,
  StreamErrorResult,
  StreamListener,
  StreamPausedResult
} from '@main/ai/streamManager/types'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type { ExecutionId } from '@shared/ai/executionIdentity'
import { type HandlerResult, isCustomStatusResult } from '@shared/data/api/types'

import { messageHandlers } from '../messages'

type MockStreamTextFn = (
  request: Parameters<AiService['streamText']>[0]
) => Promise<{ kind: 'chunks'; stream: ReadableStream<UIMessageChunk> }>

function unwrapResult<T>(result: HandlerResult<T>): T {
  return isCustomStatusResult<T>(result) ? result.data : result
}

function createManager(config?: Partial<AiStreamManagerConfig>): AiStreamManager {
  BaseService.resetInstances()
  const Ctor = AiStreamManager as unknown as new (config?: Partial<AiStreamManagerConfig>) => AiStreamManager
  return new Ctor(config)
}

function createSpyListener(): StreamListener & {
  doneResults: StreamDoneResult[]
  pausedResults: StreamPausedResult[]
  errorResults: StreamErrorResult[]
} {
  const doneResults: StreamDoneResult[] = []
  const pausedResults: StreamPausedResult[] = []
  const errorResults: StreamErrorResult[] = []
  return {
    id: 'renderer-spy',
    doneResults,
    pausedResults,
    errorResults,
    onChunk() {},
    onDone(result) {
      doneResults.push(result)
    },
    onPaused(result) {
      pausedResults.push(result)
    },
    onError(result) {
      errorResults.push(result)
    },
    isAlive: () => true
  }
}

describe('DELETE /topics/:topicId/messages stream coordination (#29840)', () => {
  const dbh = setupTestDatabase()
  const topicId = 'topic-clear-stream'
  const userMessageId = 'user-1'
  const assistantMessageId = 'assistant-1'
  const modelId: ExecutionId = 'provider-1::model-1'

  let mockStreamText: ReturnType<typeof vi.fn<MockStreamTextFn>>

  function seedPendingTurn(): void {
    dbh.db.insert(topicTable).values({ id: topicId, name: 'Test Topic', orderKey: 'a0' }).run()
    dbh.db
      .insert(messageTable)
      .values(
        withRoot(topicId, [
          {
            id: userMessageId,
            parentId: `vroot-${topicId}`,
            topicId,
            role: 'user',
            data: { parts: [{ type: 'text', text: 'Hello' }] },
            status: 'success'
          },
          {
            id: assistantMessageId,
            parentId: userMessageId,
            topicId,
            role: 'assistant',
            data: { parts: [] },
            status: 'pending'
          }
        ])
      )
      .run()
  }

  beforeEach(() => {
    mockStreamText = vi.fn<MockStreamTextFn>()
    MockApplicationUtils.setService('AiService', {
      streamText: (request: Parameters<AiService['streamText']>[0]) => mockStreamText(request)
    })
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
  })

  it('aborts and drains an in-flight chat stream before clearing topic messages without persistence failures', async () => {
    seedPendingTurn()

    let streamController: ReadableStreamDefaultController<UIMessageChunk> | undefined
    let capturedAbortSignal: AbortSignal | undefined

    mockStreamText.mockImplementation(async (request) => {
      capturedAbortSignal = request.requestOptions?.signal
      return {
        kind: 'chunks',
        stream: new ReadableStream<UIMessageChunk>({
          start(controller) {
            streamController = controller
            request.requestOptions?.signal?.addEventListener(
              'abort',
              () => {
                try {
                  controller.close()
                } catch {
                  // Stream already closed.
                }
              },
              { once: true }
            )
            controller.enqueue({ type: 'start', messageId: assistantMessageId })
            controller.enqueue({ type: 'text-start', id: 'text-1' })
            controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Partial answer' })
          }
        })
      }
    })

    const manager = createManager()
    MockApplicationUtils.setService('AiStreamManager', manager)

    const onPersistFailed = vi.fn()
    const rendererSpy = createSpyListener()
    const unsuccessfulEvents: Array<{ topicId: string; status: string }> = []
    manager.onConversationUnsuccessful((event) => {
      unsuccessfulEvents.push({ topicId: event.topicId, status: event.status })
    })

    manager.send({
      topicId,
      isPersistentConversation: true,
      models: [
        {
          modelId,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            uniqueModelId: 'provider-1::model-1',
            messages: []
          }
        }
      ],
      listeners: [
        new PersistenceListener({
          topicId,
          modelId,
          backend: new MessageServiceBackend({ assistantMessageId }),
          onPersistFailed
        }),
        rendererSpy
      ]
    })

    await vi.waitFor(() => expect(manager.inspect(topicId)?.status).toBe('streaming'))
    expect(streamController).toBeDefined()

    const clearResult = unwrapResult(
      await messageHandlers['/topics/:topicId/messages'].DELETE({
        params: { topicId },
        query: undefined,
        body: undefined
      })
    )

    // The in-flight stream must be aborted and drained before rows are deleted.
    expect(capturedAbortSignal?.aborted).toBe(true)
    expect(onPersistFailed).not.toHaveBeenCalled()
    expect(rendererSpy.pausedResults).toHaveLength(1)
    expect(rendererSpy.errorResults).toEqual([])
    expect(unsuccessfulEvents).toEqual([{ topicId, status: 'cancelled' }])

    // All non-root messages are removed, activeNodeId is cleared, and grace-period stream state is evicted.
    expect(clearResult.deletedIds).toEqual(expect.arrayContaining([userMessageId, assistantMessageId]))
    const remaining = dbh.db.select().from(messageTable).where(eq(messageTable.topicId, topicId)).all()
    expect(remaining.map((row) => row.role)).toEqual(['root'])
    const [topicRow] = dbh.db.select().from(topicTable).where(eq(topicTable.id, topicId)).all()
    expect(topicRow.activeNodeId).toBeNull()
    expect(manager.inspect(topicId)).toBeUndefined()
  })

  it('drops queued steer continuations when clearing a topic during generation', async () => {
    seedPendingTurn()

    let streamController: ReadableStreamDefaultController<UIMessageChunk> | undefined
    mockStreamText.mockImplementation(async (request) => ({
      kind: 'chunks',
      stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          streamController = controller
          request.requestOptions?.signal?.addEventListener(
            'abort',
            () => {
              try {
                controller.close()
              } catch {
                // Stream already closed.
              }
            },
            { once: true }
          )
          controller.enqueue({ type: 'start', messageId: assistantMessageId })
          controller.enqueue({ type: 'text-start', id: 'text-1' })
          controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Working...' })
        }
      })
    }))

    const manager = createManager()
    MockApplicationUtils.setService('AiStreamManager', manager)

    const onPersistFailed = vi.fn()
    manager.send({
      topicId,
      isPersistentConversation: true,
      models: [
        {
          modelId,
          request: {
            conversation: { id: topicId, topicId },
            trigger: 'submit-message',
            uniqueModelId: 'provider-1::model-1',
            messages: []
          }
        }
      ],
      listeners: [
        new PersistenceListener({
          topicId,
          modelId,
          backend: new MessageServiceBackend({ assistantMessageId }),
          onPersistFailed
        })
      ]
    })

    await vi.waitFor(() => expect(manager.inspect(topicId)?.status).toBe('streaming'))
    expect(streamController).toBeDefined()
    manager.enqueuePendingSteer(topicId, 'steer-user-2')
    expect(manager.hasPendingSteer(topicId)).toBe(true)

    await messageHandlers['/topics/:topicId/messages'].DELETE({
      params: { topicId },
      query: undefined,
      body: undefined
    })

    expect(manager.hasPendingSteer(topicId)).toBe(false)
    expect(manager.hasUnsettledTopicWork(topicId)).toBe(false)
    expect(onPersistFailed).not.toHaveBeenCalled()
  })

  it('still clears topic messages when AiStreamManager is not registered', async () => {
    seedPendingTurn()

    const clearResult = unwrapResult(
      await messageHandlers['/topics/:topicId/messages'].DELETE({
        params: { topicId },
        query: undefined,
        body: undefined
      })
    )

    expect(clearResult.deletedIds).toEqual(expect.arrayContaining([userMessageId, assistantMessageId]))
    const remaining = dbh.db.select().from(messageTable).where(eq(messageTable.topicId, topicId)).all()
    expect(remaining.map((row) => row.role)).toEqual(['root'])
  })
})
