import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usePlaceholderElapsedMs } from '@renderer/components/chat/messages/blocks/PlaceholderBlock'
import { addNote } from '@renderer/services/NotesService'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { CustomSelectionAction, SelectionAction } from '@shared/types/selection'

const state = vi.hoisted(() => ({
  readAloud: vi.fn(async () => undefined),
  addNote: vi.fn(async () => ({ path: '/notes/saved.md', name: 'saved' })),
  assistant: undefined as { id: string } | undefined,
  fallbackAssistant: undefined as { id: string } | undefined,
  quickAssistantId: '' as string,
  isFallbackLoading: false as boolean,
  isChosenLoading: false as boolean,
  sendMessage: vi.fn(),
  stopChat: vi.fn(),
  temporaryTopicOptions: [] as Array<{ enabled?: boolean; assistantId?: string }>,
  useChatIds: [] as string[],
  onError: undefined as ((error: Error, cause: unknown) => void) | undefined,
  liveAssistants: [] as CherryUIMessage[],
  isPending: false
}))

vi.mock('@renderer/services/voice', () => ({ readTextAloud: state.readAloud }))
vi.mock('@renderer/services/NotesService', () => ({ addNote: state.addNote }))

import ActionGeneral from '../ActionGeneral'

const resultContentChunk = vi.hoisted(() => ({ evaluated: vi.fn() }))

vi.mock('../ActionResultContent', () => {
  resultContentChunk.evaluated()
  const MockActionResultContent = ({ message }: { message: { createdAt: string } }) => {
    const elapsedMs = usePlaceholderElapsedMs(message.createdAt)
    const elapsedSeconds = Math.floor(elapsedMs / 1000)
    return <div>Processing {elapsedSeconds} seconds</div>
  }
  return {
    default: MockActionResultContent
  }
})

vi.mock('@renderer/hooks/useStreamCommands', () => ({
  useProjectedStream: (id: string, onError?: (error: Error, cause: unknown) => void) => {
    state.useChatIds.push(id)
    state.onError = onError
    return {
      projection: {
        messages: state.liveAssistants,
        executions: state.liveAssistants.map((row) => ({ messageId: row.id, executionId: 'model', attemptId: 1 }))
      },
      sendMessage: state.sendMessage,
      stop: state.stopChat
    }
  }
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    if (key === 'feature.quick_assistant.assistant_id') return [state.quickAssistantId]
    return ['en-US']
  }
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: (id: string) => {
    if (!id) return { assistant: undefined, isLoading: false }
    if (id === state.quickAssistantId) {
      return { assistant: state.fallbackAssistant, isLoading: state.isFallbackLoading }
    }
    return { assistant: state.assistant, isLoading: state.isChosenLoading }
  }
}))

vi.mock('@renderer/hooks/useTemporaryTopic', () => ({
  useTemporaryTopic: (options: { enabled?: boolean; assistantId?: string }) => {
    state.temporaryTopicOptions.push(options)
    return options.enabled === false ? { topicId: null, ready: false } : { topicId: 'temp-topic', ready: true }
  }
}))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ activeExecutions: [], isPending: state.isPending })
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageListRenderConfig', () => ({
  useMessageListRenderConfig: () => ({ renderConfig: {} })
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessagePlatformActions', () => ({
  useMessagePlatformActions: () => ({})
}))

vi.mock('@renderer/components/chat/messages/MessageContentProvider', () => ({
  MessageContentProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/components/chat/messages/frame/MessageContent', () => ({
  default: () => <div data-testid="message-content" />
}))

vi.mock('@renderer/components/CopyButton', () => ({
  default: () => <button type="button">copy</button>
}))

vi.mock('../WindowFooter', () => ({
  default: ({
    children,
    loading,
    onPause,
    onRegenerate
  }: {
    children?: React.ReactNode
    loading: boolean
    onPause: () => void
    onRegenerate: () => void
  }) => (
    <div data-testid="window-footer">
      <button type="button" onClick={loading ? onPause : onRegenerate}>
        {loading ? 'stop' : 'regenerate'}
      </button>
      {children}
    </div>
  )
}))

vi.mock('@renderer/services/aiTransport', () => ({
  ipcChatTransport: {}
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => `${key}:${options?.language ?? ''}`
  })
}))

function createBuiltinAction(selectedText = 'hello'): SelectionAction {
  return { id: 'summary', name: 'Summary', enabled: true, isBuiltIn: true, selectedText }
}

function createCustomAction(overrides: Partial<CustomSelectionAction> = {}): CustomSelectionAction {
  return {
    id: 'custom',
    name: 'Custom',
    enabled: true,
    isBuiltIn: false,
    runner: 'default',
    selectedText: 'hello',
    ...overrides
  }
}

describe('ActionGeneral', () => {
  beforeEach(() => {
    state.assistant = undefined
    state.fallbackAssistant = undefined
    state.quickAssistantId = ''
    state.isFallbackLoading = false
    state.isChosenLoading = false
    state.sendMessage.mockClear()
    state.stopChat.mockClear()
    state.temporaryTopicOptions = []
    state.useChatIds = []
    state.onError = undefined
    state.liveAssistants = []
    state.isPending = false
    state.readAloud.mockClear()
    state.addNote.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // MUST run first in this file: if a future test ever renders a result, the
  // lazy module would load through React.lazy and permanently mark
  // `resultContentChunk.evaluated` (module caches defeat mockClear). Running
  // before any result has ever rendered is what makes this assertion prove
  // the mount preload specifically.
  it('preloads the result-content chunk on mount, before any result arrives', async () => {
    render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    // liveAssistants stays empty in this setup, so nothing result-related is
    // rendered — the chunk import must still fire so its download overlaps the
    // model's network latency instead of waiting for the first message.
    await waitFor(() => expect(resultContentChunk.evaluated).toHaveBeenCalled())
  })

  it('leases a no-assistant temporary topic and sends for default model actions', async () => {
    render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    await waitFor(() => expect(state.sendMessage).toHaveBeenCalledTimes(1))
    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: true, assistantId: undefined })
  })

  it('interpolates selected text literally into every custom prompt placeholder', async () => {
    const selectedText = "$$E=mc^2$$ | $& | $` | $' | {{text}}"
    const prompt = 'Before {{text}} / {{text}} after'

    render(<ActionGeneral sourceEntityId="test-session" action={createCustomAction({ prompt, selectedText })} />)

    await waitFor(() => expect(state.sendMessage).toHaveBeenCalledTimes(1))
    // One-shot: the window cannot send a follow-up, so main leaves out inline UI.
    expect(state.sendMessage).toHaveBeenCalledWith(
      { text: `Before ${selectedText} / ${selectedText} after` },
      { body: { oneShot: true } }
    )
  })

  it('waits for a configured assistant before leasing and sending', async () => {
    state.isChosenLoading = true
    const action = createCustomAction({ runner: 'assistant', assistantId: 'assistant-1' })
    const { rerender } = render(<ActionGeneral sourceEntityId="test-session" action={action} />)

    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: false, assistantId: undefined })
    expect(state.sendMessage).not.toHaveBeenCalled()

    state.isChosenLoading = false
    state.assistant = { id: 'assistant-1' }
    rerender(<ActionGeneral sourceEntityId="test-session" action={{ ...action }} />)

    await waitFor(() => expect(state.sendMessage).toHaveBeenCalledTimes(1))
    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: true, assistantId: 'assistant-1' })
  })

  it('ignores the remembered assistant of an action that runs on the default model', async () => {
    state.assistant = { id: 'assistant-1' }
    render(
      <ActionGeneral
        sourceEntityId="test-session"
        action={createCustomAction({ runner: 'default', assistantId: 'assistant-1' })}
      />
    )

    await waitFor(() => expect(state.sendMessage).toHaveBeenCalledTimes(1))
    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: true, assistantId: undefined })
  })

  it('falls back to quickAssistant when built-in has no explicit assistant', async () => {
    state.quickAssistantId = 'fallback-1'
    state.fallbackAssistant = { id: 'fallback-1' }

    render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    await waitFor(() => expect(state.sendMessage).toHaveBeenCalledTimes(1))
    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: true, assistantId: 'fallback-1' })
  })

  it('waits for fallback assistant when quickAssistant is configured but not yet loaded', async () => {
    state.quickAssistantId = 'fallback-1'
    state.fallbackAssistant = undefined
    state.isFallbackLoading = true

    const { rerender } = render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: false, assistantId: undefined })
    expect(state.sendMessage).not.toHaveBeenCalled()

    state.isFallbackLoading = false
    state.fallbackAssistant = { id: 'fallback-1' }
    rerender(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    await waitFor(() => expect(state.sendMessage).toHaveBeenCalledTimes(1))
    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: true, assistantId: 'fallback-1' })
  })

  it('does not fall back for custom actions configured with default model', async () => {
    state.quickAssistantId = 'fallback-1'
    state.fallbackAssistant = { id: 'fallback-1' }

    render(
      <ActionGeneral
        sourceEntityId="test-session"
        action={createCustomAction({ prompt: 'hello', selectedText: 'hi' })}
      />
    )

    await waitFor(() => expect(state.sendMessage).toHaveBeenCalledTimes(1))
    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: true, assistantId: undefined })
  })

  it('degrades to no-assistant when fallback assistant is stale (not found)', async () => {
    state.quickAssistantId = 'deleted-id'
    state.fallbackAssistant = undefined
    state.isFallbackLoading = false

    render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    await waitFor(() => expect(state.sendMessage).toHaveBeenCalledTimes(1))
    expect(state.temporaryTopicOptions.at(-1)).toEqual({ enabled: true, assistantId: undefined })
  })

  it('localizes a known error', () => {
    render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    // The hook passes the stored error part as the cause.
    const message = "Model with id 'provider/model' not found"
    act(() => state.onError?.(new Error(message), { name: 'Error', message, stack: null }))

    expect(screen.getByText('error.diagnosis.model:')).toBeInTheDocument()
  })

  it('classifies a stream failure by the status in its stored error part', () => {
    render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    act(() =>
      state.onError?.(new Error('Upstream failed'), {
        name: 'AI_APICallError',
        message: 'Upstream failed',
        stack: null,
        statusCode: 503
      })
    )

    expect(screen.getByText('error.diagnosis.server:')).toBeInTheDocument()
  })

  it('keeps an unclassified raw error off the surface', () => {
    render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)

    const message = 'Provider returned an unexpected response'
    act(() => state.onError?.(new Error(message), { name: 'Error', message, stack: null }))

    expect(screen.getByText('error.diagnosis.unknown:')).toBeInTheDocument()
    expect(screen.queryByText('Provider returned an unexpected response')).not.toBeInTheDocument()
  })

  it('advances the visible processing time for a temporary streamed message', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-25T00:00:00.000Z'))

    const view = render(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)
    state.isPending = true
    state.liveAssistants = [
      {
        id: 'streamed-assistant',
        role: 'assistant',
        parts: [{ type: 'reasoning', text: 'Thinking', state: 'streaming' }]
      }
    ]
    await act(async () => {
      view.rerender(<ActionGeneral sourceEntityId="test-session" action={createBuiltinAction()} />)
      await vi.dynamicImportSettled()
    })
    expect(screen.getByText('Processing 0 seconds')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(3000)
    })

    expect(screen.getByText('Processing 3 seconds')).toBeInTheDocument()
  })

  it('restarts the visible processing time when regenerating', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-25T00:00:00.000Z'))

    const action = createBuiltinAction()
    const view = render(<ActionGeneral sourceEntityId="test-session" action={action} />)
    state.isPending = true
    state.liveAssistants = [
      {
        id: 'first-streamed-assistant',
        role: 'assistant',
        parts: [{ type: 'reasoning', text: 'Thinking', state: 'streaming' }]
      }
    ]
    await act(async () => {
      view.rerender(<ActionGeneral sourceEntityId="test-session" action={{ ...action }} />)
      await vi.dynamicImportSettled()
    })
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(screen.getByText('Processing 3 seconds')).toBeInTheDocument()

    state.isPending = false
    view.rerender(<ActionGeneral sourceEntityId="test-session" action={{ ...action }} />)
    fireEvent.click(screen.getByRole('button', { name: 'regenerate' }))

    state.isPending = true
    state.liveAssistants = [
      {
        id: 'second-streamed-assistant',
        role: 'assistant',
        parts: [{ type: 'reasoning', text: 'Thinking again', state: 'streaming' }]
      }
    ]
    await act(async () => {
      view.rerender(<ActionGeneral sourceEntityId="test-session" action={{ ...action }} />)
      await vi.dynamicImportSettled()
    })

    expect(screen.getByText('Processing 0 seconds')).toBeInTheDocument()
  })
  it('reads only a completed general result with an opaque action identity', async () => {
    const view = render(
      <ActionGeneral action={createBuiltinAction('PRIVATE_ORIGINAL')} sourceEntityId="opaque-session" />
    )
    expect(state.readAloud).not.toHaveBeenCalled()
    state.isPending = true
    view.rerender(<ActionGeneral action={createBuiltinAction('PRIVATE_ORIGINAL')} sourceEntityId="opaque-session" />)
    state.liveAssistants = [{ id: 'result', role: 'assistant', parts: [{ type: 'text', text: 'PRIVATE_RESULT' }] }]
    expect(screen.queryByRole('button', { name: /selection.action.voice.read_result/ })).not.toBeInTheDocument()
    state.isPending = false
    view.rerender(<ActionGeneral action={createBuiltinAction('PRIVATE_ORIGINAL')} sourceEntityId="opaque-session" />)
    fireEvent.click(await screen.findByRole('button', { name: /selection.action.voice.read_result/ }))
    expect(state.readAloud).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'PRIVATE_RESULT',
        mode: 'document',
        sourceLabel: 'preview',
        sourceEntityId: 'opaque-session'
      })
    )
  })

  it('offers Save to Notes only after completion and saves both original selection and result', async () => {
    const view = render(
      <ActionGeneral action={createBuiltinAction('ORIGINAL_EXCERPT')} sourceEntityId="opaque-session" />
    )
    expect(screen.queryByRole('button', { name: /notes\.save/ })).not.toBeInTheDocument()

    state.isPending = true
    state.liveAssistants = [{ id: 'result', role: 'assistant', parts: [{ type: 'text', text: 'PARTIAL_RESULT' }] }]
    view.rerender(<ActionGeneral action={createBuiltinAction('ORIGINAL_EXCERPT')} sourceEntityId="opaque-session" />)
    expect(screen.queryByRole('button', { name: /notes\.save/ })).not.toBeInTheDocument()

    state.isPending = false
    state.liveAssistants = [{ id: 'result', role: 'assistant', parts: [{ type: 'text', text: 'EXPLAIN_RESULT' }] }]
    view.rerender(<ActionGeneral action={createBuiltinAction('ORIGINAL_EXCERPT')} sourceEntityId="opaque-session" />)

    fireEvent.click(await screen.findByRole('button', { name: /notes\.save/ }))
    await waitFor(() =>
      expect(addNote).toHaveBeenCalledWith('ORIGINAL_EXCERPT', '> ORIGINAL_EXCERPT\n\nEXPLAIN_RESULT', 'en-US')
    )
  })
})
