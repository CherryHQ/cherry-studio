import { readFileSync } from 'node:fs'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import type { Topic } from '@renderer/types/topic'
import type { CherryMessagePart } from '@shared/data/types/message'

import MessageTranslate from '../../blocks/MessageTranslate'
import { MessageListProvider } from '../../MessageListProvider'
import {
  defaultMessageMenuConfig,
  defaultMessageRenderConfig,
  type MessageListItem,
  type MessageListProviderValue
} from '../../types'
import MessageMenuBar from '../MessageMenuBar'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

const animationCss = readFileSync('src/renderer/assets/styles/animation.css', 'utf8')
const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({
    lng: 'en-US',
    load: 'currentOnly',
    keySeparator: false,
    resources: { 'en-US': { translation: en } },
    interpolation: { escapeValue: false }
  })
})
afterEach(cleanup)

function renderReply({ translating = false, processing = false, paused = false } = {}) {
  const message: MessageListItem = {
    id: 'assistant-1',
    role: 'assistant',
    topicId: 'topic-1',
    parentId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: processing ? 'pending' : paused ? 'paused' : 'success'
  }
  const original = 'The original reply is complete.'
  const parts: CherryMessagePart[] = [
    { type: 'text', text: original, state: processing ? 'streaming' : 'done' },
    ...(translating
      ? [{ type: 'data-translation' as const, data: { content: '原回复已完成……', targetLanguage: 'zh-CN' } }]
      : [])
  ]
  const copyText = vi.fn().mockResolvedValue(undefined)
  const regenerateMessage = vi.fn().mockResolvedValue(undefined)
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic-1', name: 'Translation', messages: [] } as unknown as Topic,
      messages: [message],
      partsByMessageId: { [message.id]: parts },
      hasOlder: false,
      messageNavigation: 'none',
      estimateSize: 0,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: defaultMessageRenderConfig,
      selection: { enabled: false, isMultiSelectMode: false, selectedMessageIds: [] },
      menuConfig: defaultMessageMenuConfig,
      getMessageUiState: () => ({}),
      isMessageTranslating: () => translating,
      translationLanguages: []
    },
    actions: { copyText, regenerateMessage },
    meta: { selectionLayer: false }
  }
  render(
    <I18nextProvider i18n={i18n}>
      <style>{animationCss}</style>
      <div className="message-assistant">
        <p data-stream-text="" aria-busy={processing}>
          {original}
        </p>
        <MessageListProvider value={value}>
          {translating && (
            <MessageTranslate block={{ id: 'translation-1', content: '原回复已完成……', status: 'streaming' }} />
          )}
          <MessageMenuBar
            message={message}
            isLastMessage
            isAssistantMessage
            isProcessing={processing}
            messageContainerRef={{ current: document.createElement('div') }}
          />
        </MessageListProvider>
      </div>
    </I18nextProvider>
  )
  return { copyText, original, regenerateMessage }
}

it('disables only Regenerate during a paused reply retry and allows another attempt after failure', async () => {
  const user = userEvent.setup()
  const { regenerateMessage } = renderReply({ paused: true })
  const pending = Promise.withResolvers<void>()
  regenerateMessage.mockReturnValueOnce(pending.promise)
  const retry = screen.getByRole('button', { name: 'Regenerate' })

  await user.dblClick(retry)
  expect(regenerateMessage).toHaveBeenCalledExactlyOnceWith('assistant-1')
  expect(retry).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled()

  await act(async () => pending.reject(new Error('offline')))
  expect(retry).toBeEnabled()
  await user.click(retry)
  expect(regenerateMessage).toHaveBeenCalledTimes(2)
})

describe('Copy during inline translation', () => {
  it('keeps the completed original copyable while translation streams, retaining the regenerate restriction', async () => {
    const { copyText, original } = renderReply({ translating: true })
    const copy = screen.getByLabelText('Copy', { selector: 'button' })
    expect(copy).toBeVisible()
    expect(copy).toBeEnabled()
    fireEvent.click(copy)
    await waitFor(() =>
      expect(copyText).toHaveBeenCalledExactlyOnceWith(original, { successMessage: en['message.copied'] })
    )
    expect(screen.getByLabelText('Regenerate', { selector: 'button' })).not.toBeVisible()
  })

  it.each([false, true])(
    'keeps Copy hidden while the original answer is streaming (translation: %s)',
    (translating) => {
      renderReply({ processing: true, translating })
      expect(screen.getByLabelText('Copy', { selector: 'button' })).not.toBeVisible()
      expect(screen.getByLabelText('Regenerate', { selector: 'button' })).not.toBeVisible()
    }
  )

  it.each([false, true])('keeps Copy hidden until the original stream drains (translation: %s)', (translating) => {
    renderReply({ translating })
    const original = screen.getByText('The original reply is complete.')
    original.setAttribute('aria-busy', 'true')
    expect(screen.getByLabelText('Copy', { selector: 'button' })).not.toBeVisible()
    original.setAttribute('aria-busy', 'false')
    expect(screen.getByRole('button', { name: 'Copy' })).toBeVisible()
  })
})
