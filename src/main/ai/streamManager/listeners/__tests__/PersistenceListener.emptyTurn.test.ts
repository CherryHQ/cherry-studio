import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentSessionMessageBackend } from '@main/ai/agentSession/persistence/AgentSessionMessageBackend'
import { MessagePartBody } from '@main/utils/MessagePartBody'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

import { MessageServiceBackend } from '../../persistence/backends/MessageServiceBackend'
import { TemporaryChatBackend } from '../../persistence/backends/TemporaryChatBackend'
import { hasRenderableTurnContent } from '../../persistence/PersistenceBackend'
import type { StreamDoneResult } from '../../types'
import { PersistenceListener } from '../PersistenceListener'

const { appendAssistantMessageMock, finalizeAssistantMock, saveAgentMessageMock, getSessionByIdMock } = vi.hoisted(
  () => ({
    appendAssistantMessageMock: vi.fn(),
    finalizeAssistantMock: vi.fn((id: string) => ({ id })),
    saveAgentMessageMock: vi.fn((input: { message: { id: string }; partBody?: MessagePartBody }) => ({
      id: input.message.id,
      updatedAt: '2026-01-01T00:00:00.000Z'
    })),
    getSessionByIdMock: vi.fn(() => ({ id: 'session-1', updatedAt: '2026-01-01T00:00:01.000Z' }))
  })
)

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('@main/data/services/TemporaryChatService', () => ({
  temporaryChatService: {
    appendAssistantMessage: appendAssistantMessageMock
  }
}))

vi.mock('@main/data/services/MessageService', () => ({
  messageService: {
    finalizeAssistantMessage: finalizeAssistantMock,
    markAssistantMessageTerminalError: vi.fn()
  }
}))

vi.mock('@data/services/AgentSessionMessageService', () => ({
  agentSessionMessageService: {
    saveMessage: saveAgentMessageMock,
    markAssistantMessageTerminalError: vi.fn()
  }
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: {
    getById: getSessionByIdMock
  }
}))

describe('hasRenderableTurnContent', () => {
  it('returns false for empty, whitespace, replay-only, hidden, transient, and auto-compaction parts', () => {
    expect(hasRenderableTurnContent(undefined)).toBe(false)
    expect(hasRenderableTurnContent([])).toBe(false)
    const nonRenderableParts = [
      { type: 'text', text: '   \n\t  ' },
      { type: 'reasoning', text: '', state: 'done', providerMetadata: { anthropic: { signature: 'sig-1' } } },
      { type: 'step-start' },
      { type: 'source-url', sourceId: 's1', url: 'https://example.com' },
      { type: 'data-agent-task-event', data: { taskId: 't1', status: 'in_progress' } },
      { type: 'data-retry', data: { attempt: 1 } },
      { type: 'data-clear', data: {} },
      { type: 'data-agent-plan', data: { removed: true, markdown: { content: 'hidden plan' } } },
      { type: 'data-compaction-anchor', data: { status: 'done', phase: 'agent-session', trigger: 'auto' } },
      { type: 'data-compaction-anchor', data: { status: 'done', phase: 'turn-start' } },
      { type: 'data-compaction-anchor', data: { status: 'skipped', phase: 'agent-session', trigger: 'manual' } },
      { type: 'text', text: 'hidden text', providerMetadata: { cherry: { hidden: true } } }
    ] as CherryMessagePart[]
    expect(hasRenderableTurnContent(nonRenderableParts)).toBe(false)
  })

  it('returns true for visible text, reasoning, tools, files, media, errors, visible plans, and manual compaction', () => {
    const cases = [
      { type: 'text', text: 'answer' },
      { type: 'reasoning', text: 'thought', state: 'done' },
      { type: 'file', mediaType: 'image/png', url: 'file://a.png' },
      {
        type: 'dynamic-tool',
        toolCallId: 'call-1',
        toolName: 'Read',
        state: 'output-available',
        input: {},
        output: 'ok'
      },
      { type: 'data-error', data: { name: 'Error', message: 'failed', stack: null } },
      { type: 'data-video', data: { url: 'file://v.mp4' } },
      { type: 'data-code', data: { code: 'console.log(1)' } },
      { type: 'data-agent-plan', data: { markdown: { content: '- Step 1' } } },
      { type: 'data-compaction-anchor', data: { status: 'done', phase: 'agent-session', trigger: 'manual' } }
    ] as CherryMessagePart[]

    for (const part of cases) {
      expect(hasRenderableTurnContent([part])).toBe(true)
    }
  })
})

describe('PersistenceListener empty-turn downgrade (P2)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('downgrades empty AgentSession onDone to status=error, re-runs prepareMessage, and skips forkAnchor & afterPersist', async () => {
    const ledgerParts: CherryMessagePart[] = []
    const prepareMessage = vi.fn((message: CherryUIMessage) => {
      for (const part of message.parts) {
        if (part.type === 'data-error') ledgerParts.push(part)
      }
      return { ...message, parts: [...ledgerParts] }
    })
    const forkAnchor = vi.fn(() => ({
      checkpoint: { runtime: 'pi-durable' as const, runtimeSessionId: 'rt-1', leafId: 'leaf-1' }
    }))
    const afterPersist = vi.fn(async () => {})
    const listener = new PersistenceListener({
      topicId: 'agent-session:session-1',
      modelId: 'openai::gpt-4o',
      prepareMessage,
      backend: new AgentSessionMessageBackend({
        sessionId: 'session-1',
        assistantMessageId: 'assistant-1',
        modelId: 'openai::gpt-4o',
        forkAnchor,
        partBody: () => MessagePartBody.fromFreshParts(ledgerParts),
        afterPersist
      }),
      onPersistFailed: vi.fn()
    })

    const result: StreamDoneResult = {
      status: 'success',
      anchorMessageId: 'assistant-1',
      modelId: 'openai::gpt-4o',
      finalMessage: {
        id: 'assistant-1',
        role: 'assistant',
        parts: [{ type: 'text', text: '   ' }]
      }
    }
    await listener.onDone(result)

    expect(prepareMessage).toHaveBeenCalledTimes(2)
    expect(prepareMessage).toHaveBeenNthCalledWith(1, expect.anything(), 'success')
    expect(prepareMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        parts: [
          expect.objectContaining({ type: 'data-error', data: expect.objectContaining({ i18nKey: 'turn.no_content' }) })
        ]
      }),
      'error'
    )
    expect(forkAnchor).not.toHaveBeenCalled()
    expect(afterPersist).not.toHaveBeenCalled()
    expect(result.downgradedError?.error).toMatchObject({
      i18nKey: 'turn.no_content',
      detailI18nKey: 'turn.no_content_detail',
      errorSource: 'local'
    })
    expect(saveAgentMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeAnchor: undefined,
        message: expect.objectContaining({ id: 'assistant-1', status: 'error' })
      }),
      expect.anything()
    )
    const savedBody = saveAgentMessageMock.mock.calls[0][0].partBody!
    expect([...savedBody.parts()]).toEqual([
      expect.objectContaining({
        type: 'data-error',
        data: expect.objectContaining({
          i18nKey: 'turn.no_content',
          detailI18nKey: 'turn.no_content_detail',
          errorSource: 'local'
        })
      })
    ])
  })

  it('exempts allowEmptySuccess turns (explicit /compact) from empty-turn downgrade', async () => {
    const listener = new PersistenceListener({
      topicId: 'agent-session:session-1',
      allowEmptySuccess: true,
      backend: new AgentSessionMessageBackend({
        sessionId: 'session-1',
        assistantMessageId: 'assistant-1'
      }),
      onPersistFailed: vi.fn()
    })

    const result: StreamDoneResult = { status: 'success', anchorMessageId: 'assistant-1' }
    await listener.onDone(result)

    expect(result.downgradedError).toBeUndefined()
    expect(saveAgentMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ id: 'assistant-1', status: 'success' })
      }),
      expect.anything()
    )
  })

  it('finalizes ordinary-chat placeholder as status=error with turn.no_content instead of stranding pending', async () => {
    const afterPersist = vi.fn(async () => {})
    const listener = new PersistenceListener({
      topicId: 'topic-1',
      backend: new MessageServiceBackend({ assistantMessageId: 'assistant-1', afterPersist }),
      onPersistFailed: vi.fn()
    })

    const result: StreamDoneResult = { status: 'success', anchorMessageId: 'assistant-1' }
    await listener.onDone(result)

    expect(afterPersist).not.toHaveBeenCalled()
    expect(result.downgradedError?.error).toMatchObject({ i18nKey: 'turn.no_content', errorSource: 'local' })
    expect(finalizeAssistantMock).toHaveBeenCalledWith(
      'assistant-1',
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
      })
    )
  })

  it('downgrades empty TemporaryChat onDone to status=error with turn.no_content', async () => {
    const listener = new PersistenceListener({
      topicId: 'temp-1',
      backend: new TemporaryChatBackend({ topicId: 'temp-1', messageId: 'temp-msg-1' }),
      onPersistFailed: vi.fn()
    })

    const result: StreamDoneResult = {
      status: 'success',
      finalMessage: { id: 'temp-msg-1', role: 'assistant', parts: [{ type: 'step-start' }] }
    }
    await listener.onDone(result)

    expect(result.downgradedError?.error).toMatchObject({ i18nKey: 'turn.no_content', errorSource: 'local' })
    expect(appendAssistantMessageMock).toHaveBeenCalledWith(
      'temp-1',
      expect.objectContaining({
        status: 'error',
        data: {
          parts: expect.arrayContaining([
            expect.objectContaining({
              type: 'data-error',
              data: expect.objectContaining({
                i18nKey: 'turn.no_content',
                detailI18nKey: 'turn.no_content_detail',
                errorSource: 'local'
              })
            })
          ])
        }
      }),
      undefined,
      'temp-msg-1'
    )
  })

  it.each([
    ['normal text', [{ type: 'text', text: 'Control reply OK' }] as CherryMessagePart[]],
    [
      'tool call',
      [
        {
          type: 'dynamic-tool',
          toolCallId: 'call-1',
          toolName: 'Read',
          state: 'output-available',
          input: {},
          output: 'ok'
        }
      ] as CherryMessagePart[]
    ]
  ])('keeps %s AgentSession turns as status=success without error downgrade', async (_label, parts) => {
    const listener = new PersistenceListener({
      topicId: 'agent-session:session-1',
      modelId: 'openai::gpt-4o',
      backend: new AgentSessionMessageBackend({
        sessionId: 'session-1',
        assistantMessageId: 'assistant-1',
        modelId: 'openai::gpt-4o'
      }),
      onPersistFailed: vi.fn()
    })

    const result: StreamDoneResult = {
      status: 'success',
      anchorMessageId: 'assistant-1',
      modelId: 'openai::gpt-4o',
      finalMessage: { id: 'assistant-1', role: 'assistant', parts }
    }
    await listener.onDone(result)

    expect(result.downgradedError).toBeUndefined()
    expect(saveAgentMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ id: 'assistant-1', status: 'success' })
      }),
      expect.anything()
    )
  })
})
