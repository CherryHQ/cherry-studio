import { cleanup, render } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import type { Topic } from '@renderer/types/topic'

import { MessageListProvider } from '../../MessageListProvider'
import {
  defaultMessageMenuConfig,
  defaultMessageRenderConfig,
  type MessageListActions,
  type MessageListItem,
  type MessageListProviderValue
} from '../../types'
import MessageMenuBar from '../MessageMenuBar'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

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

function renderMenuBar({
  status,
  recordedModelId,
  actions,
  parts = [] as any[]
}: {
  status: MessageListItem['status']
  recordedModelId?: string
  actions: MessageListActions
  parts?: any[]
}) {
  const message: MessageListItem = {
    id: 'assistant-1',
    role: 'assistant',
    topicId: 'topic-1',
    parentId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    status,
    recordedModelId
  }
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic-1', name: 'Retry visibility', messages: [] } as unknown as Topic,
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
      isMessageTranslating: () => false,
      translationLanguages: []
    },
    actions,
    meta: { selectionLayer: false }
  }
  const { container } = render(
    <I18nextProvider i18n={i18n}>
      <MessageListProvider value={value}>
        <MessageMenuBar
          message={message}
          isLastMessage={false}
          isAssistantMessage
          isProcessing={false}
          messageContainerRef={{ current: document.createElement('div') }}
        />
      </MessageListProvider>
    </I18nextProvider>
  )
  return container.querySelector('[data-ui~="part:message-actions"]')
}

describe('MessageMenuBar failed-reply visibility', () => {
  it('keeps the action bar visible for a failed reply when the surface provides retry', () => {
    const menuBar = renderMenuBar({
      status: 'error',
      recordedModelId: 'openai::gpt-test',
      actions: { regenerateMessage: vi.fn(), retryFailedMessage: vi.fn() }
    })

    expect(menuBar?.classList.contains('show')).toBe(true)
  })

  it('keeps the action bar hover-only for a failed reply when the surface has no retry action', () => {
    const menuBar = renderMenuBar({ status: 'error', actions: { regenerateMessage: vi.fn() } })

    expect(menuBar?.classList.contains('show')).toBe(false)
  })

  it('keeps the action bar hover-only for a successful reply even when retry exists', () => {
    const menuBar = renderMenuBar({
      status: 'success',
      actions: { regenerateMessage: vi.fn(), retryFailedMessage: vi.fn() }
    })

    expect(menuBar?.classList.contains('show')).toBe(false)
  })

  it('keeps the action bar hover-only for a paused reply even when retry exists', () => {
    const menuBar = renderMenuBar({
      status: 'paused',
      actions: { regenerateMessage: vi.fn(), retryFailedMessage: vi.fn() }
    })

    expect(menuBar?.classList.contains('show')).toBe(false)
  })

  it('keeps the action bar hover-only for an error reply without a persisted model id', () => {
    const menuBar = renderMenuBar({
      status: 'error',
      recordedModelId: undefined,
      actions: { regenerateMessage: vi.fn(), retryFailedMessage: vi.fn() }
    })

    expect(menuBar?.classList.contains('show')).toBe(false)
  })

  it('keeps the action bar hover-only for an error reply with partial output', () => {
    const menuBar = renderMenuBar({
      status: 'error',
      recordedModelId: 'openai::gpt-test',
      actions: { regenerateMessage: vi.fn(), retryFailedMessage: vi.fn() },
      parts: [
        { type: 'text', text: 'Partial answer' },
        { type: 'data-error', data: { message: 'failed' } }
      ]
    })

    expect(menuBar?.classList.contains('show')).toBe(false)
  })
})
