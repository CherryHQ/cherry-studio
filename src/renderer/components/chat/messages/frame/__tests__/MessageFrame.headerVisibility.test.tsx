import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import type { Topic } from '@renderer/types/topic'

import { MessageListProvider } from '../../MessageListProvider'
import {
  defaultMessageMenuConfig,
  defaultMessageRenderConfig,
  type MessageListItem,
  type MessageListProviderValue
} from '../../types'
import MessageFrame from '../MessageFrame'

vi.mock('../MessageContent', () => ({ default: () => null }))
vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { round?: number }) => (values?.round ? `${key} ${values.round}` : key),
    i18n: { language: 'en-US' }
  })
}))

const cases = [
  { showMessageHeader: true, presentation: 'standard' },
  { showMessageHeader: false, presentation: 'standard' },
  { showMessageHeader: true, presentation: 'simplified' }
] as const

it.each(cases)('shows one goal round ($presentation, header $showMessageHeader)', (config) => {
  const { showMessageHeader, presentation } = config
  const message: MessageListItem = {
    id: 'assistant-1',
    role: 'assistant',
    topicId: 'topic-1',
    parentId: null,
    createdAt: '2026-01-01T09:30:00',
    status: 'success',
    turnOrigin: { kind: 'goal-round', round: 2 }
  }
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic-1', name: 'Topic', messages: [] } as unknown as Topic,
      messages: [message],
      partsByMessageId: {},
      hasOlder: false,
      messageNavigation: 'none',
      estimateSize: 0,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: { ...defaultMessageRenderConfig, messageStyle: 'bubble', showMessageHeader, presentation },
      selection: { enabled: false, isMultiSelectMode: false, selectedMessageIds: [] },
      menuConfig: defaultMessageMenuConfig,
      getMessageUiState: () => ({}),
      translationLanguages: []
    },
    actions: { copyText: vi.fn() },
    meta: { selectionLayer: false }
  }

  render(
    <MessageListProvider value={value}>
      <MessageFrame message={message} isLatestAssistantMessage />
    </MessageListProvider>
  )

  expect(screen.queryAllByText('01/01 09:30')).toHaveLength(presentation === 'simplified' ? 0 : 1)
  expect(screen.getAllByText('agent.session_turn_origin.goal_round 2')).toHaveLength(1)
})
