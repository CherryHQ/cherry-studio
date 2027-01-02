import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { MessageListProvider } from '../../MessageListProvider'
import {
  defaultMessageMenuConfig,
  defaultMessageRenderConfig,
  type MessageListActions,
  type MessageListItem,
  type MessageListProviderValue
} from '../../types'
import MessageFrame from '../MessageFrame'

vi.mock('../MessageHeader', () => ({
  default: ({ contentSlot, footerSlot }: any) => (
    <div>
      {contentSlot}
      {footerSlot}
    </div>
  ),
  AgentSessionDeliveryBadge: () => null
}))

vi.mock('../MessageContent', () => ({
  default: () => <div data-testid="mock-message-content" />
}))

vi.mock('../MessageMenuBar', () => ({
  default: () => <div data-testid="mock-menu-bar" />
}))

function renderFrame(
  message: MessageListItem,
  actions: MessageListActions,
  messageParts: CherryMessagePart[] = [{ type: 'data-error', data: { message: 'failed' } } as any]
) {
  const value: MessageListProviderValue = {
    state: {
      topic: {
        id: 'topic-1',
        assistantId: 'assistant-1',
        name: 'Topic',
        lastActivityAt: '',
        createdAt: '',
        updatedAt: '',
        messages: []
      },
      messages: [message],
      partsByMessageId: { [message.id]: messageParts },
      messageNavigation: 'none',
      estimateSize: 400,
      overscan: 6,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 600,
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

  return render(
    <MessageListProvider value={value}>
      <MessageFrame message={message} messageParts={messageParts} />
    </MessageListProvider>
  )
}

function assistantMessage(overrides: Partial<MessageListItem> = {}): MessageListItem {
  return {
    id: 'assistant-1',
    role: 'assistant',
    topicId: 'topic-1',
    parentId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'error',
    recordedModelId: 'openai::gpt-test',
    ...overrides
  }
}

describe('MessageFrame failed-reply footer visibility', () => {
  it('keeps an older retryable reply footer visible without hover', () => {
    const { container } = renderFrame(assistantMessage(), {
      regenerateMessage: vi.fn(),
      retryFailedMessage: vi.fn()
    })

    const footer = container.querySelector('.MessageFooter')

    expect(footer?.classList.contains('opacity-100')).toBe(true)
    expect(footer?.classList.contains('opacity-0')).toBe(false)
  })

  it('keeps the footer hover-only when the surface has no retry action', () => {
    const { container } = renderFrame(assistantMessage(), { regenerateMessage: vi.fn() })

    const footer = container.querySelector('.MessageFooter')

    expect(footer?.classList.contains('opacity-0')).toBe(true)
    expect(footer?.classList.contains('opacity-100')).toBe(false)
  })

  it('keeps the footer hover-only for a paused reply and a snapshot-only error reply', () => {
    const actions = { regenerateMessage: vi.fn(), retryFailedMessage: vi.fn() }

    const paused = renderFrame(assistantMessage({ id: 'assistant-paused', status: 'paused' }), actions)
    expect(paused.container.querySelector('.MessageFooter')?.classList.contains('opacity-0')).toBe(true)
    paused.unmount()

    const snapshotOnly = renderFrame(
      assistantMessage({ id: 'assistant-snapshot', recordedModelId: undefined }),
      actions
    )
    expect(snapshotOnly.container.querySelector('.MessageFooter')?.classList.contains('opacity-0')).toBe(true)
  })

  it('keeps the footer hover-only for an error reply with partial output', () => {
    const partial = renderFrame(
      assistantMessage({ id: 'assistant-partial' }),
      { regenerateMessage: vi.fn(), retryFailedMessage: vi.fn() },
      [{ type: 'text', text: 'Partial answer' }, { type: 'data-error', data: { message: 'failed' } } as any]
    )

    expect(partial.container.querySelector('.MessageFooter')?.classList.contains('opacity-0')).toBe(true)
    expect(partial.container.querySelector('.MessageFooter')?.classList.contains('opacity-100')).toBe(false)
  })
})
