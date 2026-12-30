/**
 * Behavior tests for the observer half of PersistenceListener.
 *
 * These tests use `TemporaryChatBackend` as a convenient concrete backend
 * — the observer protocol (modelId filtering, error-part assembly,
 * skip-when-no-finalMessage, persistence-failure signalling) is identical regardless of
 * which backend is wired in.
 */

import type { UIMessage } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { onReplyCompleted } from '@main/ai/messages/replyEvents'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'
import type { SerializedError } from '@shared/types/error'

import type { StreamDoneResult, StreamErrorResult, StreamPausedResult } from '../../types'

const appendAssistantMessageMock = vi.fn()
const markTerminalErrorMock = vi.fn()
const messageFinalizeMock = vi.fn()

vi.mock('@main/data/services/TemporaryChatService', () => ({
  temporaryChatService: {
    appendAssistantMessage: appendAssistantMessageMock
  }
}))

vi.mock('@main/data/services/MessageService', () => ({
  messageService: {
    markAssistantMessageTerminalError: markTerminalErrorMock,
    finalizeAssistantMessage: messageFinalizeMock
  }
}))

const { PersistenceListener, TerminalPersistenceError } = await import('../PersistenceListener')
const { TemporaryChatBackend } = await import('../../persistence/backends/TemporaryChatBackend')
const { MessageServiceBackend } = await import('../../persistence/backends/MessageServiceBackend')

function makeFinalMessage(partsText = 'hello'): CherryUIMessage {
  return {
    id: 'ignored',
    role: 'assistant',
    parts: [{ type: 'text', text: partsText }]
  } as unknown as CherryUIMessage
}

function makeStreamingReasoningMessage(startedAt: number): CherryUIMessage {
  return {
    id: 'reasoning-message',
    role: 'assistant',
    parts: [
      {
        type: 'reasoning',
        text: 'thinking...',
        state: 'streaming',
        providerMetadata: { cherry: { startedAt } }
      }
    ]
  } as unknown as CherryUIMessage
}

function makeListener(modelId?: UniqueModelId, onPersistFailed = vi.fn()) {
  return new PersistenceListener({
    topicId: 'abc',
    modelId,
    backend: new TemporaryChatBackend({
      topicId: 'abc',
      messageId: 'assistant-message-id',
      modelId,
      messageSnapshot: { id: 'a1', name: 'A', emoji: '', model: { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' } }
    }),
    onPersistFailed
  })
}

describe('PersistenceListener + TemporaryChatBackend', () => {
  it('retains the execution failure and reports a distinct persistence failure to cleanup observers', async () => {
    const result: StreamErrorResult = {
      status: 'error',
      anchorMessageId: 'owner-message',
      error: { name: 'Error', message: '403 forbidden', stack: null }
    }
    let attempted: CherryUIMessage | undefined
    const listener = new PersistenceListener({
      topicId: 'abc',
      backend: {
        kind: 'sqlite',
        persistAssistant: ({ finalMessage }) => {
          attempted = finalMessage
          throw new Error('Disk full')
        }
      },
      onPersistFailed: () => {}
    })
    await expect(listener.onError(result)).rejects.toThrow('Terminal persistence failed')
    expect(attempted?.id).toBe('owner-message')
    expect(result.failure?.failure.reasonCode).toBe('permission')
    expect(result.persistence).toMatchObject({
      status: 'failed',
      failure: { failure: { reasonCode: 'internal', source: { layer: 'host' } } }
    })
  })
  beforeEach(() => {
    appendAssistantMessageMock.mockReset()
    appendAssistantMessageMock.mockReturnValue({ id: 'msg-a' })
  })

  it('appends the assistant message on onDone with status=success', async () => {
    const listener = makeListener('openai::gpt-4o')

    const result: StreamDoneResult = { finalMessage: makeFinalMessage(), status: 'success', modelId: 'openai::gpt-4o' }
    await listener.onDone(result)

    expect(result.persistence).toBeUndefined()
    expect(appendAssistantMessageMock).toHaveBeenCalledTimes(1)
    const [topicId, payload, runtimeStats, messageId] = appendAssistantMessageMock.mock.calls[0]
    expect(topicId).toBe('abc')
    expect(payload.role).toBe('assistant')
    expect(payload.status).toBe('success')
    expect(payload.modelId).toBe('openai::gpt-4o')
    // The payload stays a CreateMessageDto while the stable stream id is passed
    // through the service's explicit internal id parameter.
    expect(payload.id).toBeUndefined()
    expect(runtimeStats).toBeUndefined()
    expect(messageId).toBe('assistant-message-id')
  })

  it('records the model a Cherry Cloud Auto turn answered on in the temporary snapshot', async () => {
    const listener = new PersistenceListener({
      topicId: 'abc',
      backend: new TemporaryChatBackend({
        topicId: 'abc',
        messageId: 'assistant-message-id',
        modelId: 'cherryai-subscription::auto',
        messageSnapshot: {
          id: 'a1',
          name: 'A',
          model: { id: 'auto', name: 'Default', provider: 'cherryai-subscription' }
        }
      }),
      onPersistFailed: vi.fn()
    })
    const answeredModel = { id: 'glm-4.6', name: 'GLM 4.6', provider: 'cherryai-subscription' }

    await listener.onDone({ finalMessage: { ...makeFinalMessage(), metadata: { answeredModel } }, status: 'success' })

    expect(appendAssistantMessageMock.mock.calls[0][1].messageSnapshot).toEqual({
      id: 'a1',
      name: 'A',
      model: { id: 'auto', name: 'Default', provider: 'cherryai-subscription' },
      answeredModel
    })
  })

  it.each(['success', 'paused', 'error'] as const)('never persists retry status parts after %s', async (status) => {
    const listener = makeListener()
    const finalMessage = {
      id: 'retry-message',
      role: 'assistant',
      parts: [
        {
          type: 'data-retry',
          id: 'retry',
          data: { state: 'retrying', modelId: 'fallback-model', attempt: 2, reason: 'http 429' }
        },
        { type: 'text', text: 'answer' }
      ]
    } as unknown as CherryUIMessage

    if (status === 'success') {
      await listener.onDone({ finalMessage, status })
    } else if (status === 'paused') {
      await listener.onPaused({ finalMessage, status })
    } else {
      await listener.onError({
        finalMessage,
        status,
        error: { name: 'Error', message: 'boom', stack: null }
      })
    }

    const parts = appendAssistantMessageMock.mock.calls[0][1].data.parts as Array<{ type: string }>
    expect(parts.some((part) => part.type === 'data-retry')).toBe(false)
  })

  it.each(['success', 'paused', 'error'] as const)('never persists prompt progress parts after %s', async (status) => {
    const listener = makeListener()
    const finalMessage = {
      id: 'progress-message',
      role: 'assistant',
      parts: [
        { type: 'data-prompt-progress', id: 'prompt-progress', data: { percent: 62, etaMs: 9047 } },
        { type: 'data-prompt-progress', id: 'prompt-progress', data: null },
        { type: 'text', text: 'answer' }
      ]
    } as unknown as CherryUIMessage
    if (status === 'success') await listener.onDone({ finalMessage, status })
    else if (status === 'paused') await listener.onPaused({ finalMessage, status })
    else await listener.onError({ finalMessage, status, error: { name: 'Error', message: 'boom', stack: null } })

    const parts = appendAssistantMessageMock.mock.calls[0][1].data.parts as Array<{ type: string; text?: string }>
    expect(parts.some((part) => part.type === 'data-prompt-progress')).toBe(false)
    expect(parts).toContainEqual({ type: 'text', text: 'answer' })
  })

  it('strips empty text/reasoning parts before the backend write', async () => {
    const listener = makeListener('openai::gpt-4o')

    const finalMessage = {
      id: 'ignored',
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: 'real thought', state: 'done' },
        { type: 'reasoning', text: '', state: 'done' },
        { type: 'text', text: 'answer' },
        { type: 'text', text: '   \n  ' }
      ]
    } as unknown as CherryUIMessage

    await listener.onDone({ finalMessage, status: 'success', modelId: 'openai::gpt-4o' })

    const payload = appendAssistantMessageMock.mock.calls[0][1]
    const parts = payload.data.parts as Array<{ type: string; text: string }>
    expect(parts).toEqual([
      { type: 'reasoning', text: 'real thought', state: 'done' },
      { type: 'text', text: 'answer' }
    ])
  })

  it('persists reasoning-only success as error with turn.no_content (#19314)', async () => {
    const listener = makeListener('openai::gpt-4o')
    const finalMessage = {
      id: 'reasoning-only',
      role: 'assistant',
      parts: [{ type: 'reasoning', text: 'deep thought', state: 'done' }]
    } as unknown as CherryUIMessage

    const result: StreamDoneResult = { finalMessage, status: 'success', modelId: 'openai::gpt-4o' }
    await listener.onDone(result)

    expect(appendAssistantMessageMock).toHaveBeenCalledTimes(1)
    const payload = appendAssistantMessageMock.mock.calls[0][1]
    expect(payload.status).toBe('error')
    const parts = payload.data.parts as Array<{
      type: string
      data?: { name?: string; i18nKey?: string; errorSource?: string }
    }>
    expect(parts.some((part) => part.type === 'reasoning')).toBe(true)
    const errorPart = parts.find((part) => part.type === 'data-error')
    expect(errorPart?.data?.name).toBe('TurnTerminalError')
    expect(errorPart?.data?.i18nKey).toBe('turn.no_content')
    expect(errorPart?.data?.errorSource).toBe('local')
    expect(result.downgradedError?.error).toMatchObject({ i18nKey: 'turn.no_content', errorSource: 'local' })
  })

  it('treats reasoning plus step-start boundary as blank, not success (#25868)', async () => {
    const listener = makeListener('openai::gpt-4o')
    const finalMessage = {
      id: 'reasoning-step-start',
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: 'deep thought', state: 'done' },
        { type: 'step-start' },
        { type: 'text', text: '   ' }
      ]
    } as unknown as CherryUIMessage

    const result: StreamDoneResult = { finalMessage, status: 'success', modelId: 'openai::gpt-4o' }
    await listener.onDone(result)

    expect(appendAssistantMessageMock).toHaveBeenCalledTimes(1)
    const payload = appendAssistantMessageMock.mock.calls[0][1]
    expect(payload.status).toBe('error')
    const parts = payload.data.parts as Array<{ type: string; data?: { name?: string; i18nKey?: string } }>
    expect(parts.find((part) => part.type === 'data-error')?.data?.name).toBe('TurnTerminalError')
    expect(parts.find((part) => part.type === 'data-error')?.data?.i18nKey).toBe('turn.no_content')
    expect(result.downgradedError?.error).toMatchObject({ i18nKey: 'turn.no_content' })
  })

  it('does not copy cumulative stream metadata into persistence', async () => {
    const listener = makeListener()
    const finalMessage = {
      id: 'msg-x',
      role: 'assistant',
      parts: [{ type: 'text', text: 'hi' }],
      metadata: {
        stats: {
          totalTokens: 42,
          inputTokens: 30,
          outputTokens: 12,
          outputTokenDetails: { reasoningTokens: 3 }
        }
      }
    } as unknown as CherryUIMessage

    await listener.onDone({ finalMessage, status: 'success' })

    expect(appendAssistantMessageMock).toHaveBeenCalledTimes(1)
    expect(appendAssistantMessageMock.mock.calls[0][1]).not.toHaveProperty('stats')
    expect(appendAssistantMessageMock.mock.calls[0][2]).toBeUndefined()
  })

  it('persists runtimeTiming as the only message timing input', async () => {
    const listener = makeListener()
    const runtimeTiming = {
      startedAt: 1_000,
      completedAt: 2_500,
      spans: [
        {
          id: 'tool:1',
          kind: 'tool-execution' as const,
          toolCallId: '1',
          startedAt: 1_500,
          completedAt: 2_000
        }
      ]
    }
    await listener.onDone({
      finalMessage: makeFinalMessage(),
      status: 'success',
      timings: { startedAt: 10, completedAt: 20 },
      runtimeTiming
    })

    expect(appendAssistantMessageMock.mock.calls[0][1]).not.toHaveProperty('stats')
    expect(appendAssistantMessageMock.mock.calls[0][2]).toEqual({ runtimeTiming })
  })

  it('multi-model filter: skips events from a different execution', async () => {
    const listener = makeListener('openai::gpt-4o')

    await listener.onDone({
      finalMessage: makeFinalMessage(),
      status: 'success',
      modelId: 'anthropic::claude-sonnet'
    })

    expect(appendAssistantMessageMock).not.toHaveBeenCalled()
  })

  it('onPaused writes status=paused', async () => {
    const listener = makeListener()

    await listener.onPaused({ finalMessage: makeFinalMessage(), status: 'paused' })

    expect(appendAssistantMessageMock).toHaveBeenCalledTimes(1)
    expect(appendAssistantMessageMock.mock.calls[0][1].status).toBe('paused')
  })

  it('terminalizes interrupted reasoning before composing paused stats', async () => {
    const listener = makeListener()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(7000)

    await listener.onPaused({
      finalMessage: makeStreamingReasoningMessage(2000),
      status: 'paused'
    })
    nowSpy.mockRestore()

    const payload = appendAssistantMessageMock.mock.calls[0][1]
    expect(payload.data.parts[0]).toMatchObject({
      type: 'reasoning',
      state: 'done',
      providerMetadata: { cherry: { startedAt: 2000, thinkingMs: 5000 } }
    })
    expect(appendAssistantMessageMock.mock.calls[0][2]).toBeUndefined()
  })

  it('onError folds the error into finalMessage.parts and persists as status=error', async () => {
    const listener = makeListener()

    const err: SerializedError = { name: 'Error', message: 'boom', stack: null }
    const finalMessage = {
      id: 'partial-id',
      role: 'assistant',
      parts: [{ type: 'text', text: 'so far so good' }]
    } as unknown as UIMessage

    await listener.onError({ status: 'error', error: err, finalMessage: finalMessage as CherryUIMessage })

    expect(appendAssistantMessageMock).toHaveBeenCalledTimes(1)
    const payload = appendAssistantMessageMock.mock.calls[0][1]
    expect(payload.status).toBe('error')
    // The listener — not the backend — is responsible for appending the
    // error part; the backend just persists whatever `parts` it receives.
    const parts = payload.data.parts as Array<{ type: string }>
    expect(parts.some((p) => p.type === 'text')).toBe(true)
    expect(parts.some((p) => p.type === 'data-error')).toBe(true)
  })

  it('terminalizes interrupted reasoning before composing error stats', async () => {
    const listener = makeListener()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(9000)
    const err: SerializedError = { name: 'Error', message: 'boom', stack: null }

    await listener.onError({
      status: 'error',
      error: err,
      finalMessage: makeStreamingReasoningMessage(3000)
    })
    nowSpy.mockRestore()

    const payload = appendAssistantMessageMock.mock.calls[0][1]
    expect(payload.data.parts[0]).toMatchObject({
      type: 'reasoning',
      state: 'done',
      providerMetadata: { cherry: { startedAt: 3000, thinkingMs: 6000 } }
    })
    expect(appendAssistantMessageMock.mock.calls[0][2]).toBeUndefined()
  })

  it('onError with no accumulated content still persists a single error part', async () => {
    const listener = makeListener()
    const err: SerializedError = { name: 'Error', message: 'boom', stack: null }

    await listener.onError({ status: 'error', error: err })

    expect(appendAssistantMessageMock).toHaveBeenCalledTimes(1)
    const payload = appendAssistantMessageMock.mock.calls[0][1]
    expect(payload.status).toBe('error')
    const parts = payload.data.parts as Array<{ type: string }>
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({
      type: 'data-error',
      data: { ...err, executionFailure: { message: 'boom', failure: { reasonCode: 'unknown' } } }
    })
  })

  it('downgrades onDone without a finalMessage to status=error with turn.no_content', async () => {
    const listener = makeListener()

    const result: StreamDoneResult = { finalMessage: undefined, status: 'success' }
    await listener.onDone(result)

    expect(result.downgradedError?.error).toMatchObject({
      i18nKey: 'turn.no_content',
      errorSource: 'local'
    })
    expect(appendAssistantMessageMock).toHaveBeenCalledWith(
      'abc',
      expect.objectContaining({
        status: 'error',
        data: {
          parts: [
            expect.objectContaining({
              type: 'data-error',
              data: expect.objectContaining({ i18nKey: 'turn.no_content', errorSource: 'local' })
            })
          ]
        }
      }),
      undefined,
      'assistant-message-id'
    )
  })

  it('skips persistence when onPaused arrives without a finalMessage and there is no placeholder row', async () => {
    const listener = makeListener()

    await listener.onPaused({
      finalMessage: undefined,
      status: 'paused',
      timings: { startedAt: 1000, completedAt: 2500.9 }
    })

    expect(appendAssistantMessageMock).not.toHaveBeenCalled()
  })

  it('only publishes completion metadata after a successful write, even if a subscriber throws', async () => {
    const received = vi.fn()
    const failing = onReplyCompleted(() => {
      throw new Error('subscriber failure')
    })
    const subscription = onReplyCompleted(received)
    try {
      const listener = makeListener()
      appendAssistantMessageMock.mockImplementationOnce(() => {
        throw new Error('write failed')
      })
      await expect(listener.onDone({ finalMessage: makeFinalMessage(), status: 'success' })).rejects.toBeInstanceOf(
        TerminalPersistenceError
      )
      expect(received).not.toHaveBeenCalled()
      await listener.onDone({ finalMessage: makeFinalMessage('private reply'), status: 'success' })
      expect(received.mock.calls).toEqual([[{ userInitiated: true, hasText: true }]])
    } finally {
      failing.dispose()
      subscription.dispose()
    }
  })
})

describe('PersistenceListener + MessageServiceBackend — failed persist recovery', () => {
  beforeEach(() => {
    markTerminalErrorMock.mockReset()
    messageFinalizeMock.mockReset()
    messageFinalizeMock.mockImplementation((id: string) => ({ id }))
  })

  function makeMessageServiceListener() {
    return new PersistenceListener({
      topicId: 'topic-1',
      backend: new MessageServiceBackend({ assistantMessageId: 'assistant-1' }),
      onPersistFailed: vi.fn()
    })
  }

  it('finalizes an empty paused placeholder instead of leaving it pending', async () => {
    const listener = makeMessageServiceListener()

    const result: StreamPausedResult = { status: 'paused' }
    await listener.onPaused(result)

    expect(result.persistence).toEqual({ status: 'saved', message: { messageId: 'assistant-1' } })
    expect(messageFinalizeMock).toHaveBeenCalledWith('assistant-1', {
      data: { parts: [] },
      status: 'paused',
      runtimeStats: undefined
    })
    expect(markTerminalErrorMock).not.toHaveBeenCalled()
  })

  it('downgrades an empty ordinary-chat onDone to status=error instead of stranding pending', async () => {
    const listener = makeMessageServiceListener()

    const result: StreamDoneResult = { status: 'success' }
    await listener.onDone(result)

    expect(result.persistence).toEqual({ status: 'saved', message: { messageId: 'assistant-1' } })
    expect(result.downgradedError?.error).toMatchObject({
      i18nKey: 'turn.no_content',
      errorSource: 'local'
    })
    expect(messageFinalizeMock).toHaveBeenCalledWith('assistant-1', {
      data: {
        parts: [
          expect.objectContaining({
            type: 'data-error',
            data: expect.objectContaining({ i18nKey: 'turn.no_content', errorSource: 'local' })
          })
        ]
      },
      status: 'error',
      runtimeStats: undefined
    })
    expect(markTerminalErrorMock).not.toHaveBeenCalled()
  })

  it('drives the placeholder row to status=error when the persist write fails', async () => {
    messageFinalizeMock.mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    const listener = makeMessageServiceListener()

    await expect(listener.onDone({ finalMessage: makeFinalMessage(), status: 'success' })).rejects.toBeInstanceOf(
      TerminalPersistenceError
    )

    expect(messageFinalizeMock).toHaveBeenCalledTimes(1)
    expect(markTerminalErrorMock).toHaveBeenCalledTimes(1)
    // The recovery write flips the frozen `pending` placeholder to a terminal `error`.
    expect(markTerminalErrorMock).toHaveBeenLastCalledWith('assistant-1')
  })

  it('retains frozen turn options when finalizing the assistant placeholder', async () => {
    const listener = new PersistenceListener({
      topicId: 'topic-1',
      backend: new MessageServiceBackend({
        assistantMessageId: 'assistant-1',
        turnOptions: { reasoningEffort: 'high', serviceTier: 'flex', fastMode: true }
      }),
      onPersistFailed: vi.fn()
    })

    await listener.onDone({ finalMessage: makeFinalMessage(), status: 'success' })

    expect(messageFinalizeMock).toHaveBeenCalledWith('assistant-1', {
      data: {
        parts: makeFinalMessage().parts,
        turnOptions: { reasoningEffort: 'high', serviceTier: 'flex', fastMode: true }
      },
      status: 'success',
      runtimeStats: undefined
    })
    expect(markTerminalErrorMock).not.toHaveBeenCalled()
  })

  it('hands the model a Cherry Cloud Auto turn answered on to the finalize write', async () => {
    const listener = makeMessageServiceListener()
    const answeredModel = { id: 'glm-4.6', name: 'GLM 4.6', provider: 'cherryai-subscription' }

    await listener.onDone({
      finalMessage: { ...makeFinalMessage(), metadata: { answeredModel } },
      status: 'success'
    })

    expect(messageFinalizeMock).toHaveBeenCalledWith('assistant-1', expect.objectContaining({ answeredModel }))
  })

  it('still raises the control signal when the terminal-error recovery write also fails', async () => {
    messageFinalizeMock.mockImplementation(() => {
      throw new Error('db down')
    })
    markTerminalErrorMock.mockImplementation(() => {
      throw new Error('db down')
    })
    const listener = makeMessageServiceListener()

    await expect(listener.onDone({ finalMessage: makeFinalMessage(), status: 'success' })).rejects.toBeInstanceOf(
      TerminalPersistenceError
    )

    expect(messageFinalizeMock).toHaveBeenCalledTimes(1)
    expect(markTerminalErrorMock).toHaveBeenCalledTimes(1)
  })

  it('notifies onPersistFailed so the live renderer can be corrected (C1)', async () => {
    messageFinalizeMock.mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    const onPersistFailed = vi.fn()
    const listener = new PersistenceListener({
      topicId: 'topic-1',
      backend: new MessageServiceBackend({ assistantMessageId: 'assistant-1' }),
      onPersistFailed
    })

    await expect(listener.onDone({ finalMessage: makeFinalMessage(), status: 'success' })).rejects.toBeInstanceOf(
      TerminalPersistenceError
    )

    expect(onPersistFailed).toHaveBeenCalledTimes(1)
    expect(onPersistFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('write failed'),
        stack: null,
        errorSource: 'local',
        i18nKey: 'turn.persist_failed'
      })
    )
  })

  it('forwards missing reference details without the persistence stack', async () => {
    const details = {
      i18nKey: 'turn.persist_failed',
      detailI18nKey: 'turn.persist_missing_reference',
      detailI18nValues: { resource: 'Session', id: 'session-1', sessionId: 'session-1' }
    }
    messageFinalizeMock.mockImplementationOnce(() => {
      throw Object.assign(DataApiErrorFactory.notFound('Session', 'session-1'), details)
    })
    const onPersistFailed = vi.fn()
    const listener = new PersistenceListener({
      topicId: 'topic-1',
      backend: new MessageServiceBackend({ assistantMessageId: 'assistant-1' }),
      onPersistFailed
    })
    await expect(listener.onDone({ finalMessage: makeFinalMessage(), status: 'success' })).rejects.toBeInstanceOf(
      TerminalPersistenceError
    )
    expect(onPersistFailed).toHaveBeenCalledWith(
      expect.objectContaining({ ...details, stack: null, errorSource: 'local' })
    )
  })

  it('raises the control signal even when the persistence-failure callback throws', async () => {
    messageFinalizeMock.mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    const onPersistFailed = vi.fn(() => {
      throw new Error('renderer notification failed')
    })
    const listener = new PersistenceListener({
      topicId: 'topic-1',
      backend: new MessageServiceBackend({ assistantMessageId: 'assistant-1' }),
      onPersistFailed
    })

    await expect(listener.onDone({ finalMessage: makeFinalMessage(), status: 'success' })).rejects.toBeInstanceOf(
      TerminalPersistenceError
    )
    expect(onPersistFailed).toHaveBeenCalledTimes(1)
  })
})

describe('PersistenceListener + MessageServiceBackend — projection ownership', () => {
  beforeEach(() => {
    markTerminalErrorMock.mockReset()
    messageFinalizeMock.mockReset()
    messageFinalizeMock.mockReturnValue({ id: 'assistant-1' })
  })

  it('persists runtimeTiming and contextTokens while leaving usage/cost to the record projection', async () => {
    const finalMessage = {
      id: 'msg-x',
      role: 'assistant',
      parts: [{ type: 'text', text: 'hi' }],
      metadata: {
        stats: { inputTokens: 10, outputTokens: 5, totalTokens: 15, contextTokens: 13 }
      }
    } as unknown as CherryUIMessage

    const listener = new PersistenceListener({
      topicId: 'topic-1',
      modelId: 'openrouter::x',
      backend: new MessageServiceBackend({ assistantMessageId: 'assistant-1' }),
      onPersistFailed: vi.fn()
    })

    const runtimeTiming = { startedAt: 1_000, completedAt: 1_160, spans: [] }
    await listener.onDone({
      finalMessage,
      status: 'success',
      modelId: 'openrouter::x',
      timings: { startedAt: 100, completedAt: 260 },
      runtimeTiming
    })

    expect(messageFinalizeMock).toHaveBeenCalledWith('assistant-1', {
      data: { parts: [{ type: 'text', text: 'hi' }] },
      status: 'success',
      runtimeStats: { runtimeTiming, contextTokens: 13 }
    })
    expect(markTerminalErrorMock).not.toHaveBeenCalled()
  })
})
