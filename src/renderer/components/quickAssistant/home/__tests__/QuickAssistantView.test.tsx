import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type * as MessageListItemModule from '@renderer/components/chat/messages/utils/messageListItem'
import { ipcApi } from '@renderer/ipc'
import { operationIncident, operationSubject } from '@renderer/services/AppErrorContextService'
import type { AppErrorDetailRequest } from '@renderer/services/AppErrorDetailService'
import type { VoiceTargetRegistration } from '@renderer/services/voice'
import { AutoReadService } from '@renderer/services/voice/AutoReadService'
import type { ExecutionFinishEvent, ExecutionContentUpdate } from '@renderer/types/message'
import HomeWindow from '@renderer/windows/quickAssistant/home/HomeWindow'
import type { ActiveExecution } from '@shared/ai/transport'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { doctorAgentKey, doctorAgentStateCacheKey, doctorScopeKey } from '@shared/utils/doctor'

type TestModel = {
  id: `${string}::${string}`
  modelId: string
  name: string
  providerId: string
  group: string
}

const state = vi.hoisted(() => ({
  readClipboard: false,
  translate: vi.fn(),
  quickAssistantId: '',
  chatWindowProps: undefined as { openErrorDetail?: (input: unknown) => unknown } | undefined,
  providers: [] as Array<{ id: string; name: string }>,
  assistantLookup: {} as { assistant?: { id: string; name: string }; error?: Error },
  defaultModel: {
    id: 'cherryai::qwen',
    modelId: 'qwen',
    name: 'Qwen',
    providerId: 'cherryai',
    group: 'CherryAI'
  },
  quickModel: {
    id: 'anthropic::claude-sonnet',
    modelId: 'claude-sonnet',
    name: 'Claude Sonnet',
    providerId: 'anthropic',
    group: 'Anthropic'
  } as TestModel | undefined,
  activeExecutions: [] as ActiveExecution[],
  isPending: false,
  sendMessage: vi.fn(),
  listSend: undefined as ((text: string) => Promise<boolean>) | undefined,
  listMessages: [] as CherryUIMessage[],
  stopChat: vi.fn(),
  streamError: undefined as ((error: Error, cause: unknown, executionId?: string) => void) | undefined,
  openDetail: vi.fn(),
  resetTemporaryTopic: vi.fn(),
  temporaryTopicId: 'temp-topic',
  bindVoiceTarget: vi.fn(),
  unbindVoiceTarget: vi.fn(),
  voiceTargetRegistration: null as VoiceTargetRegistration | null,
  overlayOnUpdate: null as ((executionId: string, event: ExecutionContentUpdate) => void) | null,
  autoReadUpdate: vi.fn(),
  overlayOnFinish: null as ((executionId: string, event: ExecutionFinishEvent) => void) | null,
  autoReadEnabled: false,
  autoReadConsume: vi.fn(),
  readMessageAloud: vi.fn(),
  isMac: false,
  theme: 'light',
  windowStyle: 'default'
}))

import FeatureMenus from '../components/FeatureMenus'
import QuickAssistantView, { finalizeReply } from '../QuickAssistantView'

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn(), on: vi.fn(() => () => {}) },
  useIpcOn: vi.fn()
}))

vi.mock('@renderer/hooks/useStreamCommands', () => ({
  useProjectedStream: (_topicId: string, onError?: (error: Error, cause: unknown, executionId?: string) => void) => {
    state.streamError = onError
    return {
      sendMessage: async (...args: unknown[]) => {
        const accepted = await state.sendMessage(...args)
        if (!accepted) {
          const error = new Error('Missing model')
          onError?.(error, error)
        }
        return accepted
      },
      stop: state.stopChat
    }
  }
}))

vi.mock('@renderer/services/appErrorDetailOpen', () => ({
  openLoadedErrorDetail: (request: unknown) => state.openDetail(request),
  showDetailOpenFailed: vi.fn()
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    const values: Record<string, unknown> = {
      'feature.quick_assistant.read_clipboard_at_startup': state.readClipboard,
      'feature.quick_assistant.assistant_id': state.quickAssistantId,
      'feature.voice.auto_read.enabled': state.autoReadEnabled,
      'feature.translate.mini_window.target_lang': 'en',
      'app.language': 'en-US',
      'ui.window_style': state.windowStyle
    }
    return [values[key], vi.fn()]
  }
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: state.theme })
}))

vi.mock('@renderer/utils/platform', () => ({
  get isMac() {
    return state.isMac
  }
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({ providers: state.providers })
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => state.assistantLookup
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => ({
    defaultModel: state.defaultModel,
    quickModel: state.quickModel,
    translateModel: state.defaultModel
  })
}))

vi.mock('@renderer/hooks/useTemporaryTopic', () => ({
  useTemporaryTopic: () => ({
    topicId: state.temporaryTopicId,
    ready: Boolean(state.temporaryTopicId),
    reset: state.resetTemporaryTopic
  })
}))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ activeExecutions: state.activeExecutions, isPending: state.isPending })
}))

vi.mock('@renderer/hooks/useTopicSpeech', () => ({
  useTopicSpeech: (_topicId: string, _expected: unknown, enabled: boolean, cb: typeof state.overlayOnUpdate) => {
    state.overlayOnUpdate = enabled ? cb : null
  }
}))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({
  useTopicCompletion: (_topicId: string, _expected: unknown, cb: typeof state.overlayOnFinish) => {
    state.overlayOnFinish = cb
  }
}))

vi.mock('@renderer/services/voice', () => ({
  autoReadService: {
    update: state.autoReadUpdate,
    consume: state.autoReadConsume
  },
  readMessageAloud: state.readMessageAloud,
  voiceTargetManager: {
    bind: state.bindVoiceTarget
  }
}))

vi.mock('@renderer/i18n/resolver', () => ({
  default: { changeLanguage: vi.fn() }
}))

// Stub the message-list projection helper so this lightweight window (which only projects
// messages) doesn't pull the whole message-rendering package into the test.
vi.mock('@renderer/components/chat/messages/utils/messageListItem', async (importOriginal) => ({
  ...(await importOriginal<typeof MessageListItemModule>()),
  toMessageListItem: (message: unknown) => message
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) =>
      key === 'quickAssistant.input.placeholder.empty'
        ? `Ask ${options?.model ?? ''}`
        : key === 'error.chat.provider_sign_in_required'
          ? `Sign in to ${options?.provider} again`
          : key
  })
}))

// Keeps the real reply list while exposing the actions the view hands it.
vi.mock('../../chat/ChatWindow', async (importOriginal) => {
  const actual = await importOriginal<{ default: React.ComponentType<any> }>()
  const Actual = actual.default
  return {
    default: (props: any) => {
      state.chatWindowProps = props
      return <Actual {...props} />
    }
  }
})

vi.mock('../components/InputBar', () => ({
  default: ({
    text,
    placeholder,
    handleChange,
    handleKeyDown,
    inputRef,
    dictationTargetId
  }: {
    text: string
    placeholder: string
    handleChange: (event: React.ChangeEvent<HTMLInputElement>) => void
    handleKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void
    inputRef?: React.RefObject<HTMLInputElement | null>
    dictationTargetId?: string
  }) => (
    <input
      ref={inputRef}
      data-testid="quick-input"
      data-dictation-target={dictationTargetId}
      value={text}
      placeholder={placeholder}
      onChange={handleChange}
      onKeyDown={handleKeyDown}
    />
  )
}))

vi.mock('../components/FeatureMenus', () => ({
  default: vi.fn(
    ({
      ref,
      onSendMessage,
      setRoute
    }: {
      ref?: React.RefObject<{ useFeature: () => void; resetSelectedIndex: () => void } | null>
      onSendMessage: () => void
      setRoute: (route: 'chat' | 'translate' | 'summary' | 'explanation') => void
    }) => {
      if (ref) {
        // Match FeatureMenus: the selected home action opens its route before sending.
        ref.current = {
          resetSelectedIndex: vi.fn(),
          useFeature: () => {
            setRoute('chat')
            onSendMessage()
          }
        }
      }
      return (
        <div data-testid="feature-menus">
          <button type="button" onClick={() => setRoute('chat')}>
            Chat route
          </button>
          <button type="button" onClick={() => setRoute('translate')}>
            Translate route
          </button>
        </div>
      )
    }
  )
}))

vi.mock('../components/Footer', () => ({
  default: ({
    loading,
    onEsc,
    onReadAloud,
    setIsPinned,
    isPinned
  }: {
    loading?: boolean
    onEsc: () => void
    onReadAloud?: () => void
    setIsPinned: (pinned: boolean) => void
    isPinned: boolean
  }) => (
    <div data-testid="footer">
      <button type="button" onClick={onEsc}>
        Escape
      </button>
      <button type="button" aria-pressed={isPinned} onClick={() => setIsPinned(!isPinned)}>
        Pin
      </button>
      {!loading && onReadAloud && (
        <button type="button" onClick={onReadAloud}>
          Read result aloud
        </button>
      )}
    </div>
  )
}))

vi.mock('../components/ClipboardPreview', () => ({
  default: ({ clipboardText }: { clipboardText: string }) =>
    clipboardText ? <div data-testid="clipboard-preview">{clipboardText}</div> : null
}))

vi.mock('../../chat/components/Messages', () => ({
  default: ({
    messages,
    sendMessage
  }: {
    messages: CherryUIMessage[]
    sendMessage?: (text: string) => Promise<boolean>
  }) => {
    state.listSend = sendMessage
    state.listMessages = messages
    return (
      <div data-testid="chat-window">
        {messages.map((message) => (
          <p key={message.id}>{message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('')}</p>
        ))}
      </div>
    )
  }
}))

vi.mock('@renderer/hooks/translate', () => ({
  useTranslate: () => ({ translate: state.translate, cancel: vi.fn(), isTranslating: false })
}))

vi.mock('@renderer/components/LanguageSelect', () => ({ default: () => null }))

describe('finalizeReply', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('finalizes streaming content parts without replacing unchanged messages', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1500)
    const liveMessage = {
      id: 'live-message',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'answer', state: 'streaming' },
        {
          type: 'reasoning',
          text: 'thinking',
          state: 'streaming',
          providerMetadata: { cherry: { startedAt: 1000 } }
        }
      ]
    } as CherryUIMessage
    const unchangedMessage = {
      id: 'done-message',
      role: 'assistant',
      parts: [{ type: 'text', text: 'done', state: 'done' }]
    } as CherryUIMessage

    const result = [finalizeReply(liveMessage), finalizeReply(unchangedMessage)]

    expect(result[0].parts[0]).toMatchObject({ type: 'text', state: 'done' })
    expect(result[0].parts[1]).toMatchObject({ type: 'reasoning', state: 'done' })
    expect(readCherryMeta(result[0].parts[1] as CherryMessagePart)).toMatchObject({
      startedAt: 1000,
      thinkingMs: 500
    })
    expect(result[1]).toBe(unchangedMessage)
  })
})

describe('QuickAssistantView', () => {
  beforeEach(() => {
    state.quickAssistantId = ''
    state.assistantLookup = {}
    state.quickModel = {
      id: 'anthropic::claude-sonnet',
      modelId: 'claude-sonnet',
      name: 'Claude Sonnet',
      providerId: 'anthropic',
      group: 'Anthropic'
    }
    state.translate.mockClear()
    state.sendMessage.mockClear().mockResolvedValue(true)
    state.stopChat.mockClear()
    state.resetTemporaryTopic.mockClear()
    state.temporaryTopicId = 'temp-topic'
    state.activeExecutions = []
    state.isPending = false
    state.bindVoiceTarget.mockReset()
    state.unbindVoiceTarget.mockReset()
    state.voiceTargetRegistration = null
    state.bindVoiceTarget.mockImplementation((registration: VoiceTargetRegistration) => {
      state.voiceTargetRegistration = registration
      return state.unbindVoiceTarget
    })
    state.overlayOnFinish = null
    state.autoReadEnabled = false
    state.autoReadUpdate.mockReset()
    state.autoReadConsume.mockReset()
    state.readMessageAloud.mockReset()
    state.isMac = false
    state.theme = 'light'
    state.windowStyle = 'default'
  })

  it('keeps pinning and closing the settings preview local', () => {
    vi.mocked(ipcApi.request).mockClear()
    render(<QuickAssistantView />)

    const pin = screen.getByRole('button', { name: 'Pin' })
    fireEvent.click(pin)
    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))

    expect(pin).toHaveAttribute('aria-pressed', 'true')
    expect(ipcApi.request).not.toHaveBeenCalledWith('quick_assistant.set_pin', expect.anything())
    expect(ipcApi.request).not.toHaveBeenCalledWith('quick_assistant.hide')
  })

  it('pins and hides the real quick-assistant window from its controls', () => {
    vi.mocked(ipcApi.request).mockClear()
    render(<HomeWindow />)

    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))

    expect(ipcApi.request).toHaveBeenCalledWith('quick_assistant.set_pin', { isPinned: true })
    expect(ipcApi.request).toHaveBeenCalledWith('quick_assistant.hide')
  })

  it('uses an opaque floating surface for the Windows dark-mode first render', () => {
    state.theme = 'dark'

    const { container } = render(<QuickAssistantView draggable={false} />)

    // Windows needs the opaque floating-surface token because its native window is not transparent.
    expect(container.querySelector('[data-ui~="quick-assistant.view"]')).toHaveStyle({
      backgroundColor: 'var(--popover)'
    })
  })

  it.each([true, false])('preserves draggable=%s when opening the chat branch', async (draggable) => {
    const { container } = render(<QuickAssistantView draggable={draggable} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    await screen.findByTestId('chat-window')
    expect(container.querySelector('.drag') !== null).toBe(draggable)
  })

  it.each([false, true])('uses the quick model after assistant deletion (cached: %s)', (cached) => {
    state.quickAssistantId = 'assistant-1'
    state.assistantLookup = {
      assistant: cached ? { id: state.quickAssistantId, name: 'Writing' } : undefined,
      error: DataApiErrorFactory.notFound('Assistant', state.quickAssistantId)
    }
    render(<HomeWindow />)

    const input = screen.getByTestId('quick-input')
    expect(input).toHaveAttribute('placeholder', 'Ask Claude Sonnet')
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })
    expect(state.sendMessage).toHaveBeenCalledWith(
      { text: 'hello' },
      { body: { mentionedModels: [state.quickModel!.id] } }
    )
  })

  it('does not switch models on a transient assistant lookup error', () => {
    state.quickAssistantId = 'assistant-1'
    state.assistantLookup = { error: new Error('Connection lost') }
    render(<HomeWindow />)
    expect(screen.queryByTestId('quick-input')).not.toBeInTheDocument()
  })

  it('uses the configured quick model in model-only mode', () => {
    const quickModelId = state.quickModel!.id
    render(<QuickAssistantView draggable={false} />)

    const input = screen.getByTestId('quick-input')
    expect(input).toHaveAttribute('placeholder', 'Ask Claude Sonnet')

    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })

    expect(state.sendMessage).toHaveBeenCalledWith({ text: 'hello' }, { body: { mentionedModels: [quickModelId] } })
  })

  it('sends an inline UI Button message with the quick model and shows it as the next input', async () => {
    render(<QuickAssistantView draggable={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    await screen.findByTestId('chat-window')

    await act(async () => {
      await state.listSend?.('Book the 9:00 train')
    })
    expect(state.sendMessage).toHaveBeenCalledWith(
      { text: 'Book the 9:00 train' },
      { body: { mentionedModels: [state.quickModel!.id] } }
    )
    expect(screen.getByText('Book the 9:00 train')).toBeVisible()
  })

  it('keeps a rejected question in the input and out of the conversation', async () => {
    state.sendMessage.mockResolvedValueOnce(false)
    render(<QuickAssistantView />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    const chat = await screen.findByTestId('chat-window')
    const input = screen.getByTestId('quick-input')
    fireEvent.change(input, { target: { value: 'First question' } })
    await act(async () => {
      fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })
    })

    expect(input).toHaveValue('First question')
    expect(chat).not.toHaveTextContent('First question')
  })

  it('does not prepend a pasted question when editing a rejected turn', async () => {
    const { default: RealFeatureMenus } = await vi.importActual<{ default: typeof FeatureMenus }>(
      '../components/FeatureMenus'
    )
    vi.mocked(FeatureMenus).mockImplementation(RealFeatureMenus)
    const original = 'What is the capital of Spain?'
    const edited = 'What is the capital of Japan?'
    state.readClipboard = true
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn().mockResolvedValue(original) } })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => {
      vi.mocked(FeatureMenus).mockReset()
      state.readClipboard = false
      focus.mockRestore()
      vi.unstubAllGlobals()
    })
    state.sendMessage.mockResolvedValueOnce(false)
    render(<QuickAssistantView />)
    expect(await screen.findByTestId('clipboard-preview')).toHaveTextContent(original)
    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: original } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'quickAssistant.feature.chat' }))
    })
    const chat = await screen.findByTestId('chat-window')
    const input = screen.getByTestId('quick-input')
    expect(state.sendMessage).toHaveBeenNthCalledWith(1, { text: original }, expect.anything())
    expect(input).toHaveValue(original)

    fireEvent.change(input, { target: { value: edited } })
    await act(async () => {
      fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })
    })
    expect(state.sendMessage).toHaveBeenNthCalledWith(2, { text: edited }, expect.anything())
    expect(chat).not.toHaveTextContent(original)
  })

  it.each(['retry', 'replace'])('can %s a rejected clipboard-only question without stale context', async (action) => {
    const { default: RealFeatureMenus } = await vi.importActual<{ default: typeof FeatureMenus }>(
      '../components/FeatureMenus'
    )
    vi.mocked(FeatureMenus).mockImplementation(RealFeatureMenus)
    const original = 'What is the capital of Spain?'
    const replacement = 'What is the capital of Japan?'
    state.readClipboard = true
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn().mockResolvedValue(original) } })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => {
      vi.mocked(FeatureMenus).mockReset()
      state.readClipboard = false
      focus.mockRestore()
      vi.unstubAllGlobals()
    })
    state.sendMessage.mockResolvedValueOnce(false)
    render(<QuickAssistantView />)
    expect(await screen.findByTestId('clipboard-preview')).toHaveTextContent(original)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'quickAssistant.feature.chat' }))
    })
    const chat = await screen.findByTestId('chat-window')
    const input = screen.getByTestId<HTMLInputElement>('quick-input')
    expect(state.sendMessage).toHaveBeenNthCalledWith(1, { text: original }, expect.anything())
    expect(chat).not.toHaveTextContent(original)
    const retainedDraft = input.value

    if (action === 'replace') fireEvent.change(input, { target: { value: replacement } })
    await act(async () => {
      fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })
    })
    const expected = action === 'replace' ? replacement : original
    expect(state.sendMessage).toHaveBeenNthCalledWith(2, { text: expected }, expect.anything())
    expect(retainedDraft).toBe(original)
    expect(input).toHaveValue('')
    expect(chat).toHaveTextContent(expected)
    if (action === 'replace') expect(chat).not.toHaveTextContent(original)
  })

  it('retains independent clipboard context when editing a rejected typed question', async () => {
    const { default: RealFeatureMenus } = await vi.importActual<{ default: typeof FeatureMenus }>(
      '../components/FeatureMenus'
    )
    vi.mocked(FeatureMenus).mockImplementation(RealFeatureMenus)
    const context = 'Trip notes about Japan'
    state.readClipboard = true
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn().mockResolvedValue(context) } })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => {
      vi.mocked(FeatureMenus).mockReset()
      state.readClipboard = false
      focus.mockRestore()
      vi.unstubAllGlobals()
    })
    state.sendMessage.mockResolvedValueOnce(false)
    render(<QuickAssistantView />)
    expect(await screen.findByTestId('clipboard-preview')).toHaveTextContent(context)
    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'Where should I go?' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'quickAssistant.feature.chat' }))
    })
    const input = screen.getByTestId('quick-input')
    expect(state.sendMessage).toHaveBeenNthCalledWith(
      1,
      { text: 'Trip notes about Japan\n\nWhere should I go?' },
      expect.anything()
    )
    fireEvent.change(input, { target: { value: 'When should I go?' } })
    await act(async () => {
      fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })
    })
    expect(state.sendMessage).toHaveBeenNthCalledWith(
      2,
      { text: 'Trip notes about Japan\n\nWhen should I go?' },
      expect.anything()
    )
  })
  it('retries the retained question without unrelated clipboard text after reopening', async () => {
    state.readClipboard = true
    const readText = vi.fn().mockResolvedValueOnce('').mockResolvedValueOnce('unrelated text')
    vi.stubGlobal('navigator', { clipboard: { readText } })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => {
      state.readClipboard = false
      focus.mockRestore()
      vi.unstubAllGlobals()
    })
    const subscribeShown = vi.fn((_onShown: () => void) => () => {})
    const controls = { subscribeShown, hide: vi.fn(), setPinned: vi.fn() }
    state.sendMessage.mockResolvedValueOnce(false)
    render(<QuickAssistantView windowControls={controls} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    const chat = await screen.findByTestId('chat-window')
    const input = screen.getByTestId('quick-input')
    fireEvent.change(input, { target: { value: 'First question' } })
    await act(async () => {
      fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })
    })
    expect(input).toHaveValue('First question')
    expect(chat).not.toHaveTextContent('First question')

    await act(async () => subscribeShown.mock.calls[0][0]())
    expect(readText).toHaveBeenCalledTimes(2)
    await act(async () => {
      fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })
    })
    expect(state.sendMessage).toHaveBeenNthCalledWith(2, { text: 'First question' }, expect.anything())
    expect(input).toHaveValue('')
    act(() => {
      state.overlayOnFinish?.('provider::model', {
        attemptId: 2,
        message: { id: 'answer', role: 'assistant', parts: [{ type: 'text', text: 'Matching answer' }] },
        isAbort: false,
        isError: false
      })
    })
    expect(chat).toHaveTextContent(/^First questionMatching answer$/)
  })

  it('shows sent inputs only in their own temporary conversation', async () => {
    const window = render(<QuickAssistantView draggable={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    const input = screen.getByTestId('quick-input')
    fireEvent.change(input, { target: { value: 'first question' } })
    fireEvent.keyDown(input, { code: 'Enter', key: 'Enter' })
    expect(await screen.findByText('first question')).toBeVisible()
    state.temporaryTopicId = 'another-topic'
    window.rerender(<QuickAssistantView draggable={false} />)
    expect(screen.queryByText('first question')).not.toBeInTheDocument()
  })

  it('does not fall back to the default model while the quick model is unresolved', () => {
    state.quickModel = undefined

    render(<QuickAssistantView draggable={false} />)

    expect(screen.queryByTestId('quick-input')).not.toBeInTheDocument()
    expect(state.sendMessage).not.toHaveBeenCalled()
  })

  it('shows a translated explanation when sending fails without an Error', async () => {
    state.sendMessage.mockImplementation(() => {
      throw 'socket down'
    })
    render(<QuickAssistantView draggable={false} />)

    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'hello' } })
    fireEvent.keyDown(screen.getByTestId('quick-input'), { code: 'Enter', key: 'Enter' })

    // Sending resolves asynchronously, so the failure card appears after the rejected send settles.
    expect(await screen.findByText('error.diagnosis.unknown')).toBeInTheDocument()
    expect(screen.queryByText('socket down')).not.toBeInTheDocument()
  })

  it('shows a localized summary for a thrown send failure and keeps its raw text in Details', async () => {
    state.openDetail.mockClear()
    state.sendMessage.mockImplementation(() => {
      throw new Error('unmapped quick failure')
    })
    render(<QuickAssistantView draggable={false} />)

    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'hello' } })
    fireEvent.keyDown(screen.getByTestId('quick-input'), { code: 'Enter', key: 'Enter' })

    // Sending resolves asynchronously, so the failure card appears after the rejected send settles.
    expect(await screen.findByText('error.diagnosis.unknown')).toBeInTheDocument()
    expect(screen.queryByText('unmapped quick failure')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() => expect(state.openDetail).toHaveBeenCalled())
    expect(state.openDetail.mock.calls.at(-1)?.[0].error).toMatchObject({ message: 'unmapped quick failure' })
  })

  it('names the provider that must sign in again instead of leaving the placeholder', async () => {
    state.providers = [{ id: 'my-oauth', name: 'My OAuth' }]
    state.sendMessage.mockImplementation(() => {
      throw Object.assign(new Error('sign in required'), {
        i18nKey: 'chat.provider_sign_in_required',
        providerId: 'my-oauth'
      })
    })
    render(<QuickAssistantView draggable={false} />)

    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'hello' } })
    fireEvent.keyDown(screen.getByTestId('quick-input'), { code: 'Enter', key: 'Enter' })

    expect(await screen.findByText('Sign in to My OAuth again')).toBeInTheDocument()
    expect(screen.queryByText(/\{\{provider\}\}/)).not.toBeInTheDocument()
    state.providers = []
  })

  // Doctor needs the failed model and the provider status to diagnose a stream failure.
  it('opens stream failure details with the provider status and the failed model', async () => {
    state.openDetail.mockClear()
    state.sendMessage.mockImplementation(() => undefined)
    render(<QuickAssistantView draggable={false} />)
    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'hello' } })
    fireEvent.keyDown(screen.getByTestId('quick-input'), { code: 'Enter', key: 'Enter' })

    act(() => {
      state.streamError?.(new Error('Service Unavailable'), {
        name: 'AI_APICallError',
        message: 'Service Unavailable',
        stack: 'stored stack',
        statusCode: 503,
        responseBody: 'overloaded'
      })
    })
    expect(screen.getByText('error.diagnosis.server')).toBeInTheDocument()
    expect(screen.queryByText('Service Unavailable')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))

    await waitFor(() => expect(state.openDetail).toHaveBeenCalled())
    expect(state.openDetail.mock.calls.at(-1)?.[0].error).toMatchObject({ message: 'Service Unavailable' })
    expect(state.openDetail.mock.calls.at(-1)?.[0].context).toMatchObject({
      providerId: 'anthropic',
      modelId: 'claude-sonnet',
      statusCode: 503,
      stack: 'stored stack'
    })
  })

  it('attributes a stream failure to the model it was sent with after the quick model changes', async () => {
    state.openDetail.mockClear()
    state.sendMessage.mockImplementation(() => undefined)
    const view = render(<QuickAssistantView draggable={false} />)
    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'hello' } })
    fireEvent.keyDown(screen.getByTestId('quick-input'), { code: 'Enter', key: 'Enter' })

    state.quickModel = { id: 'openai::gpt-b', modelId: 'gpt-b', name: 'GPT B', providerId: 'openai', group: 'OpenAI' }
    view.rerender(<QuickAssistantView draggable={false} />)
    act(() => {
      state.streamError?.(new Error('Service Unavailable'), { message: 'Service Unavailable', statusCode: 503 })
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))

    await waitFor(() => expect(state.openDetail).toHaveBeenCalled())
    expect(state.openDetail.mock.calls.at(-1)?.[0].context).toMatchObject({
      providerId: 'anthropic',
      modelId: 'claude-sonnet'
    })
  })

  // The reply already shows the failed execution; Details must name the model main dispatched to.
  it('leaves a failed execution to its reply card and opens it with the dispatched model', async () => {
    state.quickAssistantId = 'helper'
    state.assistantLookup = { assistant: { id: 'helper', name: 'Helper' } }
    state.openDetail.mockClear()
    state.sendMessage.mockImplementation(() => undefined)
    render(<QuickAssistantView draggable={false} />)
    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'hello' } })
    fireEvent.keyDown(screen.getByTestId('quick-input'), { code: 'Enter', key: 'Enter' })

    act(() => {
      state.streamError?.(
        new Error('Service Unavailable'),
        { message: 'Service Unavailable', statusCode: 503 },
        'openai::gpt-a'
      )
    })
    expect(screen.queryByText('error.diagnosis.server')).not.toBeInTheDocument()
    await waitFor(() => expect(state.chatWindowProps?.openErrorDetail).toBeTypeOf('function'))

    act(() => {
      void state.chatWindowProps?.openErrorDetail?.({
        message: { id: 'reply-1', role: 'assistant', topicId: 'temp-topic', modelId: 'openai::gpt-a', status: 'error' },
        partId: 'reply-1-error',
        error: { name: 'AI_APICallError', message: 'Service Unavailable', stack: null, statusCode: 503 },
        localizedErrorMessage: 'error.notice.server.title'
      })
    })

    await waitFor(() => expect(state.openDetail).toHaveBeenCalled())
    expect(state.openDetail.mock.calls.at(-1)?.[0].context).toMatchObject({
      source: 'quickAssistant',
      operation: 'quick_assistant.send',
      providerId: 'openai',
      modelId: 'gpt-a',
      recordId: 'reply-1'
    })
  })

  it('attributes a reply that failed before its first chunk to the dispatched model', async () => {
    // The assistant's model is still resolving at send time, so the send-time snapshot is empty.
    state.quickAssistantId = 'helper'
    state.assistantLookup = { assistant: { id: 'helper', name: 'Helper' } }
    state.openDetail.mockClear()
    state.sendMessage.mockImplementation(() => undefined)
    render(<QuickAssistantView draggable={false} />)
    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'hello' } })
    fireEvent.keyDown(screen.getByTestId('quick-input'), { code: 'Enter', key: 'Enter' })

    const error = { name: 'AI_APICallError', message: 'Service Unavailable', stack: null, statusCode: 503 }
    act(() => {
      state.overlayOnFinish?.('openai::gpt-a', {
        attemptId: 1,
        isAbort: false,
        isError: true,
        message: { id: 'reply-1', role: 'assistant', parts: [{ type: 'data-error', data: error }] }
      })
    })
    await waitFor(() => expect(state.listMessages.some((message) => message.id === 'reply-1')).toBe(true))
    const { toMessageListItem } = await vi.importActual<typeof MessageListItemModule>(
      '@renderer/components/chat/messages/utils/messageListItem'
    )
    const reply = toMessageListItem(
      state.listMessages.find((message) => message.id === 'reply-1')!,
      {
        assistantId: 'helper',
        topicId: 'temp-topic'
      }
    )

    act(() => {
      void state.chatWindowProps?.openErrorDetail?.({ message: reply, partId: 'reply-1-error', error })
    })

    await waitFor(() => expect(state.openDetail).toHaveBeenCalled())
    expect(state.openDetail.mock.calls.at(-1)?.[0].context).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-a',
      recordId: 'reply-1'
    })
  })

  describe('reopening a failed reply', () => {
    const rateLimited = { name: 'AI_APICallError', message: 'Too Many Requests', stack: null, statusCode: 429 }

    function finishWithErrors(attemptId: number, errors = [rateLimited]) {
      act(() => {
        state.overlayOnFinish?.('openai::gpt-a', {
          attemptId,
          isAbort: false,
          isError: true,
          message: { id: 'reply-1', role: 'assistant', parts: errors.map((data) => ({ type: 'data-error', data })) }
        })
      })
    }

    async function openDetails(partId = 'reply-1-part-0', localizedErrorMessage = 'Too many requests') {
      const { toMessageListItem } = await vi.importActual<typeof MessageListItemModule>(
        '@renderer/components/chat/messages/utils/messageListItem'
      )
      const reply = toMessageListItem(
        state.listMessages.find((message) => message.id === 'reply-1')!,
        {
          topicId: 'temp-topic'
        }
      )
      state.openDetail.mockClear()
      // A remounted card normalizes the error again, so every opening hands over a fresh object.
      act(() => {
        void state.chatWindowProps?.openErrorDetail?.({
          message: reply,
          partId,
          error: { ...rateLimited },
          localizedErrorMessage
        })
      })
      await waitFor(() => expect(state.openDetail).toHaveBeenCalledTimes(1))
      return state.openDetail.mock.calls[0][0] as AppErrorDetailRequest
    }

    /** Where a Doctor analysis of this occurrence is cached and later looked up for a report. */
    const analysisKey = ({ context }: AppErrorDetailRequest) =>
      doctorAgentStateCacheKey(doctorAgentKey(doctorScopeKey(operationSubject(context)), operationIncident(context)))

    beforeEach(async () => {
      render(<QuickAssistantView draggable={false} />)
      fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
      finishWithErrors(1)
      await waitFor(() => expect(state.listMessages.some((message) => message.id === 'reply-1')).toBe(true))
    })

    it('keeps its occurrence, so an earlier analysis is still found', async () => {
      const first = await openDetails()
      const reopened = await openDetails()

      expect(reopened.context).toEqual(first.context)
      expect(analysisKey(reopened)).toBe(analysisKey(first))
    })

    it('shows the current summary while keeping the occurrence', async () => {
      const first = await openDetails()
      const reopened = await openDetails('reply-1-part-0', '请求过于频繁')

      expect(reopened.localizedErrorMessage).toBe('请求过于频繁')
      expect(reopened.context.id).toBe(first.context.id)
    })

    it('gives a new attempt with the same failure its own occurrence', async () => {
      const first = await openDetails()
      finishWithErrors(2)

      expect((await openDetails()).context.id).not.toBe(first.context.id)
    })

    it('gives each failed part its own occurrence', async () => {
      finishWithErrors(2, [rateLimited, rateLimited])
      const first = await openDetails('reply-1-part-0')
      const second = await openDetails('reply-1-part-1')

      expect(second.context.id).not.toBe(first.context.id)
      expect((await openDetails('reply-1-part-0')).context.id).toBe(first.context.id)
    })
  })

  it('keeps typed input out of the clipboard preview', () => {
    render(<QuickAssistantView draggable={false} />)

    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'hello' } })

    expect(screen.getByTestId('quick-input')).toHaveValue('hello')
    expect(screen.queryByTestId('clipboard-preview')).not.toBeInTheDocument()
  })

  it('does not translate a retained draft again when the clipboard refresh finishes', async () => {
    state.readClipboard = true
    const refresh = Promise.withResolvers<string>()
    const readText = vi.fn().mockResolvedValueOnce('old notes').mockReturnValueOnce(refresh.promise)
    vi.stubGlobal('navigator', { clipboard: { readText } })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => {
      state.readClipboard = false
      focus.mockRestore()
      vi.unstubAllGlobals()
    })

    const subscribeShown = vi.fn((_onShown: () => void) => () => {})
    const controls = { subscribeShown, hide: vi.fn(), setPinned: vi.fn() }
    render(<QuickAssistantView windowControls={controls} />)
    expect(await screen.findByTestId('clipboard-preview')).toHaveTextContent('old notes')
    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'draft' } })

    act(() => {
      subscribeShown.mock.calls[0][0]()
    })
    expect(readText).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Translate route' }))
    await waitFor(() => expect(state.translate).toHaveBeenCalledWith('draft', 'en'))

    await act(async () => {
      refresh.resolve('old notes')
      await refresh.promise
    })
    expect(state.translate).toHaveBeenCalledTimes(1)
  })

  it('translates the new clipboard when the hidden window reopens on Translate', async () => {
    state.readClipboard = true
    const readText = vi.fn().mockResolvedValueOnce('first copy').mockResolvedValueOnce('second copy')
    vi.stubGlobal('navigator', { clipboard: { readText } })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => {
      state.readClipboard = false
      focus.mockRestore()
      vi.unstubAllGlobals()
    })

    const subscribeShown = vi.fn((_onShown: () => void) => () => {})
    const controls = { subscribeShown, hide: vi.fn(), setPinned: vi.fn() }
    render(<QuickAssistantView windowControls={controls} />)
    expect(await screen.findByTestId('clipboard-preview')).toHaveTextContent('first copy')
    fireEvent.click(screen.getByRole('button', { name: 'Translate route' }))
    await waitFor(() => expect(state.translate).toHaveBeenCalledWith('first copy', 'en'))

    // Hiding keeps the same view mounted and on the Translate route.
    await act(async () => subscribeShown.mock.calls[0][0]())
    expect(state.translate).toHaveBeenCalledTimes(2)
    expect(state.translate).toHaveBeenLastCalledWith('second copy', 'en')
  })

  it('keeps the refreshed preview after leaving Translate and submitting during the read', async () => {
    state.readClipboard = true
    const refresh = Promise.withResolvers<string>()
    const readText = vi.fn().mockResolvedValueOnce('first copy').mockReturnValueOnce(refresh.promise)
    vi.stubGlobal('navigator', { clipboard: { readText } })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => {
      state.readClipboard = false
      focus.mockRestore()
      vi.unstubAllGlobals()
    })

    const subscribeShown = vi.fn((_onShown: () => void) => () => {})
    const controls = { subscribeShown, hide: vi.fn(), setPinned: vi.fn() }
    render(<QuickAssistantView windowControls={controls} />)
    expect(await screen.findByTestId('clipboard-preview')).toHaveTextContent('first copy')
    fireEvent.click(screen.getByRole('button', { name: 'Translate route' }))
    await waitFor(() => expect(state.translate).toHaveBeenCalledWith('first copy', 'en'))

    act(() => {
      subscribeShown.mock.calls[0][0]()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))
    expect(screen.queryByTestId('clipboard-preview')).not.toBeInTheDocument()
    fireEvent.change(screen.getByTestId('quick-input'), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Translate route' }))
    await waitFor(() => expect(state.translate).toHaveBeenLastCalledWith('draft', 'en'))

    await act(async () => {
      refresh.resolve('second copy')
      await refresh.promise
    })
    expect(state.translate).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))
    expect(screen.getByTestId('clipboard-preview')).toHaveTextContent('second copy')
  })

  it.each(['empty', 'denied', 'disabled'])('drops previous clipboard text when the clipboard is %s', async (reason) => {
    state.readClipboard = true
    const readText = vi.fn().mockResolvedValueOnce('old notes').mockResolvedValue('')
    vi.stubGlobal('navigator', { clipboard: { readText } })
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    onTestFinished(() => {
      state.readClipboard = false
      focus.mockRestore()
      vi.unstubAllGlobals()
    })
    const subscribeShown = vi.fn((_onShown: () => void) => () => {})
    const controls = { subscribeShown, hide: vi.fn(), setPinned: vi.fn() }
    const view = render(<QuickAssistantView windowControls={controls} />)
    expect(await screen.findByTestId('clipboard-preview')).toHaveTextContent('old notes')

    if (reason === 'disabled') {
      state.readClipboard = false
      view.rerender(<QuickAssistantView windowControls={controls} />)
      expect(readText).toHaveBeenCalledTimes(1)
    } else {
      if (reason === 'denied') readText.mockRejectedValueOnce(new Error('Clipboard unavailable'))
      await act(async () => subscribeShown.mock.calls[0][0]())
    }
    const input = screen.getByTestId('quick-input')
    fireEvent.change(input, { target: { value: 'new question' } })
    fireEvent.keyDown(input, { code: 'Enter' })
    expect(state.sendMessage).toHaveBeenCalledWith({ text: 'new question' }, expect.anything())
    expect(screen.queryByTestId('clipboard-preview')).not.toBeInTheDocument()
  })

  it('binds dictation to the temporary topic and replaces the live input selection without sending', async () => {
    render(<QuickAssistantView draggable={false} />)
    await waitFor(() => expect(state.voiceTargetRegistration).not.toBeNull())

    const input = screen.getByTestId<HTMLInputElement>('quick-input')
    fireEvent.change(input, { target: { value: 'hello world' } })
    input.setSelectionRange(6, 11)

    expect(state.voiceTargetRegistration).toMatchObject({
      targetId: 'quick-assistant-input:temp-topic',
      sourceEntityId: 'temp-topic',
      owner: window
    })
    expect(state.voiceTargetRegistration?.captureReplaceRange()).toEqual({ from: 6, to: 11 })

    act(() => {
      expect(state.voiceTargetRegistration?.replaceRange({ from: 6, to: 11 }, 'voice')).toBe(true)
    })

    expect(input).toHaveValue('hello voice')
    expect(input.selectionStart).toBe(11)
    expect(input.selectionEnd).toBe(11)
    expect(state.sendMessage).not.toHaveBeenCalled()
  })

  it('unbinds the old input target and binds a distinct target when the temporary topic changes', async () => {
    const { rerender, unmount } = render(<QuickAssistantView draggable={false} />)
    await waitFor(() => expect(state.bindVoiceTarget).toHaveBeenCalledOnce())

    state.temporaryTopicId = 'temp-topic-next'
    rerender(<QuickAssistantView draggable={false} />)

    await waitFor(() => expect(state.bindVoiceTarget).toHaveBeenCalledTimes(2))
    expect(state.unbindVoiceTarget).toHaveBeenCalledOnce()
    expect(state.bindVoiceTarget.mock.calls[1][0]).toMatchObject({
      targetId: 'quick-assistant-input:temp-topic-next',
      sourceEntityId: 'temp-topic-next'
    })

    unmount()
    expect(state.unbindVoiceTarget).toHaveBeenCalledTimes(2)
  })

  it('reads eligible live text before completion through the incremental coordinator', async () => {
    state.autoReadEnabled = true
    const spoken: string[] = []
    const coordinator = new AutoReadService({
      supportsStreaming: async () => true,
      playback: {
        start: async (input) => {
          spoken.push(input.text)
          return { status: 'started' }
        },
        stopAutoRead: async () => true
      }
    })
    state.autoReadUpdate.mockImplementation((input) => coordinator.update(input))
    const view = render(<QuickAssistantView draggable={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    state.activeExecutions = [{ executionId: 'provider::model', attemptId: 7 }]
    view.rerender(<QuickAssistantView draggable={false} />)
    await act(async () => {
      state.overlayOnUpdate?.('provider::model', {
        type: 'snapshot',
        attemptId: 7,
        message: {
          id: 'active-assistant',
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: 'Private.' },
            { type: 'text', text: 'Live answer. ' }
          ]
        }
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(spoken).toEqual(['Live answer.'])
    await coordinator.setEnabled(true)
    await coordinator.setEnabled(false)
  })

  it('forwards a tracked chat finish to auto-read and exposes that exact result for manual playback', async () => {
    state.autoReadEnabled = true
    const view = render(<QuickAssistantView draggable={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    state.activeExecutions = [{ executionId: 'provider::model', attemptId: 7 }]
    view.rerender(<QuickAssistantView draggable={false} />)
    const message = {
      id: 'quick-result-7',
      role: 'assistant',
      parts: [{ type: 'text', text: 'spoken result', state: 'done' }]
    } as CherryUIMessage

    const finishEvent = {
      attemptId: 7,
      message,
      isAbort: false,
      isError: false
    }
    act(() => {
      state.overlayOnFinish?.('provider::model', finishEvent)
      state.overlayOnFinish?.('provider::model', finishEvent)
    })

    expect(state.autoReadConsume).toHaveBeenCalledOnce()
    expect(state.autoReadConsume).toHaveBeenCalledWith({
      enabled: true,
      message,
      attemptId: 7,
      isAbort: false,
      isError: false,
      eligible: true
    })
    fireEvent.click(screen.getByRole('button', { name: 'Read result aloud' }))
    expect(state.readMessageAloud).toHaveBeenCalledWith({
      messageId: 'quick-result-7',
      parts: message.parts,
      focusOnClose: expect.any(Function)
    })

    const input = screen.getByTestId('quick-input')
    input.blur()
    const focusOnClose = state.readMessageAloud.mock.calls[0][0].focusOnClose as () => void
    act(() => focusOnClose())
    expect(input).toHaveFocus()

    state.isPending = true
    view.rerender(<QuickAssistantView draggable={false} />)
    expect(screen.queryByRole('button', { name: 'Read result aloud' })).not.toBeInTheDocument()
  })

  it('does not infer auto-read from an execution disappearing without a finish event', () => {
    state.autoReadEnabled = true
    const view = render(<QuickAssistantView draggable={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    state.activeExecutions = [{ executionId: 'provider::model', attemptId: 8 }]
    view.rerender(<QuickAssistantView draggable={false} />)

    state.activeExecutions = []
    view.rerender(<QuickAssistantView draggable={false} />)

    expect(state.autoReadConsume).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Read result aloud' })).not.toBeInTheDocument()
  })

  it('marks translate finishes ineligible and never offers manual playback', () => {
    state.autoReadEnabled = true
    const view = render(<QuickAssistantView draggable={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Translate route' }))
    state.activeExecutions = [{ executionId: 'provider::model', attemptId: 9 }]
    view.rerender(<QuickAssistantView draggable={false} />)
    const message = {
      id: 'translated-result',
      role: 'assistant',
      parts: [{ type: 'text', text: 'translated clipboard text', state: 'done' }]
    } as CherryUIMessage

    act(() => {
      state.overlayOnFinish?.('provider::model', {
        attemptId: 9,
        message,
        isAbort: false,
        isError: false
      })
    })

    expect(state.autoReadConsume).toHaveBeenCalledWith(expect.objectContaining({ message, eligible: false }))
    expect(screen.queryByRole('button', { name: 'Read result aloud' })).not.toBeInTheDocument()
    expect(state.readMessageAloud).not.toHaveBeenCalled()
  })

  it('replaces a finished temporary reply at the same anchor and ignores an older replay', async () => {
    const window = render(<QuickAssistantView draggable={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    const finish = (attemptId: number, text: string) =>
      act(() =>
        state.overlayOnFinish?.('provider::model', {
          attemptId,
          isAbort: false,
          isError: false,
          message: { id: 'same-anchor', role: 'assistant', parts: [{ type: 'text', text }] }
        })
      )
    finish(1, 'old reply')
    expect(await screen.findByText('old reply')).toBeInTheDocument()
    finish(2, 'new reply')
    finish(1, 'old reply')
    expect(screen.queryByText('old reply')).not.toBeInTheDocument()
    expect(screen.getAllByText('new reply')).toHaveLength(1)
    state.temporaryTopicId = 'another-topic'
    window.rerender(<QuickAssistantView draggable={false} />)
    expect(screen.queryByText('new reply')).not.toBeInTheDocument()
  })

  it('rejects a stale completion after the temporary topic is reset', () => {
    state.autoReadEnabled = true
    const view = render(<QuickAssistantView draggable={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Chat route' }))
    state.activeExecutions = [{ executionId: 'provider::model', attemptId: 10 }]
    view.rerender(<QuickAssistantView draggable={false} />)

    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))
    act(() => {
      state.overlayOnFinish?.('provider::model', {
        attemptId: 10,
        message: {
          id: 'stale-result-before-rebind',
          role: 'assistant',
          parts: [{ type: 'text', text: 'must stay silent', state: 'done' }]
        },
        isAbort: false,
        isError: false
      })
    })
    state.temporaryTopicId = 'temp-topic-next'
    state.activeExecutions = []
    view.rerender(<QuickAssistantView draggable={false} />)

    act(() => {
      state.overlayOnFinish?.('provider::model', {
        attemptId: 10,
        message: {
          id: 'stale-result',
          role: 'assistant',
          parts: [{ type: 'text', text: 'must stay silent', state: 'done' }]
        },
        isAbort: false,
        isError: false
      })
    })

    expect(state.autoReadConsume).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Read result aloud' })).not.toBeInTheDocument()
  })
})
