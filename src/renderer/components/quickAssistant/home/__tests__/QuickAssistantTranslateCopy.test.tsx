import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ChangeEventHandler, PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import type { ExecutionFinishEvent } from '@renderer/types/message'
import { translateText } from '@renderer/utils/translate'

import QuickAssistantView from '../QuickAssistantView'

const resizeObserver = ResizeObserver

const state = vi.hoisted(() => ({
  language: 'en-us',
  pending: false,
  finish: null as ((id: string, event: ExecutionFinishEvent) => void) | null,
  stop: vi.fn()
}))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => [key === 'feature.translate.mini_window.target_lang' ? state.language : undefined]
}))
vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => ({ quickModel: { id: 'test::chat' }, translateModel: { id: 'test::translation' } })
}))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/hooks/useAssistant', () => ({ useAssistant: () => ({}) }))
vi.mock('@renderer/hooks/useTemporaryTopic', () => ({
  useTemporaryTopic: () => ({ topicId: 'topic', ready: true, reset: vi.fn() })
}))
vi.mock('@renderer/hooks/useStreamCommands', () => ({
  useStreamCommands: () => ({ stop: state.stop, sendMessage: vi.fn() })
}))
vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ activeExecutions: [], isPending: state.pending })
}))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({
  useTopicCompletion: (_id: string, _active: unknown, finish: typeof state.finish) => {
    state.finish = finish
  }
}))
vi.mock('@renderer/hooks/useTopicSpeech', () => ({ useTopicSpeech: vi.fn() }))
vi.mock('@renderer/services/voice', () => ({ voiceTargetManager: { bind: vi.fn() } }))
vi.mock('@renderer/services/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@renderer/utils/translate', () => ({ translateText: vi.fn() }))
vi.mock('@renderer/components/LanguageSelect', () => ({ default: () => null }))
vi.mock('@renderer/components/chat/messages/utils/messageListItem', () => ({
  toMessageListItem: (message: unknown) => message
}))
vi.mock('../../chat/ChatWindow', () => ({ default: () => null }))
vi.mock('../components/InputBar', () => ({
  default: ({ text, handleChange }: { text: string; handleChange: ChangeEventHandler<HTMLInputElement> }) => (
    <input value={text} onChange={handleChange} />
  )
}))

const controls = { hide: vi.fn(), setPinned: vi.fn(), subscribeShown: () => vi.fn() }
const copy = { name: 'quickAssistant.footer.copy_last_message' }
const writeText = vi.fn()

let user: ReturnType<typeof userEvent.setup>

function WithOutsideButton({ children }: PropsWithChildren) {
  return (
    <>
      <button type="button">outside</button>
      {children}
    </>
  )
}

function outside() {
  return screen.getByRole('button', { name: 'outside' })
}

async function openFeature(route: string) {
  await user.type(screen.getByRole('textbox'), 'hello')
  await user.click(screen.getByRole('button', { name: 'quickAssistant.feature.' + route }))
}

async function pressC(target: HTMLElement) {
  target.focus()
  expect(document.activeElement).toBe(target)
  await user.keyboard('c')
}

async function expectBlocked(target = outside()) {
  await pressC(target)
  expect.soft(writeText).not.toHaveBeenCalled()
  expect.soft(toast.success).not.toHaveBeenCalled()
  expect.soft(screen.queryByRole('button', copy)).toBeNull()
}

async function expectCopy(text: string, target = outside()) {
  const button = await screen.findByRole('button', copy)
  await pressC(target)
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
  expect(toast.success).toHaveBeenCalledExactlyOnceWith('message.copy.success')
  await user.click(button)
  expect(writeText).toHaveBeenCalledTimes(2)
  expect(writeText).toHaveBeenLastCalledWith(text)
  expect(toast.success).toHaveBeenCalledTimes(2)
  expect(toast.success).toHaveBeenLastCalledWith('message.copy.success')
}

describe('Quick Assistant copy', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', resizeObserver)
    vi.clearAllMocks()
    user = userEvent.setup()
    writeText.mockResolvedValue(undefined)
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(writeText)
    state.language = 'en-us'
    state.pending = false
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('leaves the clipboard untouched after the configured translation model fails', async () => {
    vi.mocked(translateText).mockRejectedValueOnce(new Error('translate.error.not_configured'))
    render(<QuickAssistantView windowControls={controls} />, { wrapper: WithOutsideButton })
    await expectBlocked()
    await openFeature('translate')
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('translate.error.not_configured'))
    )
    await expectBlocked()
  })

  it('blocks both copy paths after a stream fails with visible text', async () => {
    vi.mocked(translateText).mockImplementationOnce(async (_text, _lang, respond) => {
      respond?.('Partial', false)
      throw new Error('Stream interrupted')
    })
    render(<QuickAssistantView windowControls={controls} />, { wrapper: WithOutsideButton })
    await openFeature('translate')
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await screen.findByText('Partial')
    await expectBlocked()
  })

  async function openFinishedTranslation() {
    vi.mocked(translateText).mockImplementationOnce(async (_text, _lang, respond) => {
      respond?.('Bonjour', true)
      return 'Bonjour'
    })
    render(<QuickAssistantView windowControls={controls} />, { wrapper: WithOutsideButton })
    await openFeature('translate')
    await screen.findByText('Bonjour')
  }

  it('reports clipboard rejection without reporting success', async () => {
    await openFinishedTranslation()
    writeText.mockRejectedValueOnce(new Error('Clipboard denied'))
    await user.click(await screen.findByRole('button', copy))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Bonjour')
    expect.soft(toast.success).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('message.copy.failed')
  })

  it('waits for the clipboard write before reporting success', async () => {
    const write = Promise.withResolvers<void>()
    await openFinishedTranslation()
    writeText.mockReturnValueOnce(write.promise)
    await screen.findByRole('button', copy)
    await pressC(outside())
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Bonjour')
    expect(toast.success).not.toHaveBeenCalled()
    write.resolve()
    await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith('message.copy.success'))
  })

  it('copies the finished translation by keyboard and footer in the floating window', async () => {
    await openFinishedTranslation()
    await expectCopy('Bonjour')
  })

  it('only copies the finished translation inside the preview and resets on language change', async () => {
    const request = Promise.withResolvers<string>()
    vi.mocked(translateText)
      .mockImplementationOnce(async (_text, _lang, respond) => {
        const text = await request.promise
        respond?.(text, true)
        return text
      })
      .mockImplementationOnce(async (_text, _lang, respond) => {
        respond?.('你好', true)
        return '你好'
      })
    const view = render(<QuickAssistantView />, { wrapper: WithOutsideButton })
    await openFeature('translate')
    await waitFor(() => expect(translateText).toHaveBeenCalledOnce())
    const esc = screen.getByRole('button', { name: 'quickAssistant.footer.esc' })
    await expectBlocked(esc)
    request.resolve(' Hello ')
    await screen.findByText('Hello')
    await screen.findByRole('button', copy)
    await pressC(outside())
    expect.soft(writeText).not.toHaveBeenCalled()
    expect.soft(toast.success).not.toHaveBeenCalled()
    await expectCopy(' Hello ', esc)
    vi.clearAllMocks()
    state.language = 'zh-cn'
    view.rerender(<QuickAssistantView />)
    await expectBlocked(esc)
    await expectCopy('你好', esc)
  })

  it.each(['chat', 'summary', 'explanation'])(
    'guards %s while loading and copies the completed reply',
    async (route) => {
      const view = render(<QuickAssistantView windowControls={controls} />, { wrapper: WithOutsideButton })
      await openFeature(route)
      state.pending = true
      view.rerender(<QuickAssistantView windowControls={controls} />)
      act(() =>
        state.finish?.('execution', {
          attemptId: 1,
          userMessageId: 'user',
          isAbort: false,
          isError: false,
          message: { id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'Answer' }] }
        })
      )
      await expectBlocked()
      state.pending = false
      view.rerender(<QuickAssistantView windowControls={controls} />)
      await expectCopy('Answer')
    }
  )
})
