import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

import { defaultMessageRenderConfig, type MessageListItem } from '../../types'
import MessageFrame from '../MessageFrame'

const state = vi.hoisted(() => ({
  showUserTimestamp: true,
  showUserAvatar: true,
  showProviderName: false,
  provider: undefined as { id: string; name: string } | undefined,
  providerError: undefined as Error | undefined
}))
vi.mock('../../MessageListProvider', () => ({
  useMessageListActions: () => ({}),
  useMessageListMeta: () => ({ userProfile: {} }),
  useMessageListSelection: () => undefined,
  useMessageListEditingId: () => undefined,
  useMessageListItemActivityState: () => ({}),
  useMessageListUiSelectors: () => ({}),
  useMessageRenderConfig: () => ({ ...defaultMessageRenderConfig, messageStyle: 'bubble', ...state })
}))
vi.mock('../../blocks/MessagePartsContext', () => ({ useMessageParts: () => [] }))
vi.mock('../../blocks/MessagePartsRenderer', () => ({ getHoistedAttachments: () => ({ images: [], files: [] }) }))
vi.mock('../../blocks/CompactionAnchorBlock', () => ({ default: () => null }))
vi.mock('../../blocks/MessageImageBlock', () => ({ default: () => null }))
vi.mock('../../blocks/MessageTimelineMarker', () => ({ default: () => null }))
vi.mock('../../list/ScrollOwnershipContext', () => ({ useScrollRuntimeNavigation: () => () => false }))
vi.mock('../../list/SiblingNavigator', () => ({ default: () => <button type="button">Next version</button> }))
vi.mock('../MessageContent', () => ({ default: () => <p>Message body</p> }))
vi.mock('../MessageAttachments', () => ({ default: () => null }))
vi.mock('../MessageMenuBar', () => ({ default: () => <button type="button">Copy message</button> }))
vi.mock('../MessageAvatar', () => ({
  default: () => <span data-testid="user-avatar">P</span>,
  MESSAGE_MODEL_AVATAR_ICON_CLASS: 'message-model-avatar-icon',
  MessageAvatarFrame: ({ children }: { children: ReactNode }) => <span>{children}</span>
}))
vi.mock('@renderer/components/HorizontalScrollContainer', () => ({ default: () => null }))
vi.mock('@cherrystudio/ui/icons', () => ({
  useIcon: () => undefined,
  resolveIconRef: () => undefined,
  resolveModelIconRef: () => undefined
}))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderById: () => ({ provider: state.provider, error: state.providerError })
}))
vi.mock('@renderer/hooks/useTimer', () => ({ useTimer: () => ({ setTimeoutTimer: vi.fn() }) }))
vi.mock('@cherrystudio/ui', () => ({ Button: () => null, ScrollArea: () => null }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const TIMESTAMP_PATTERN = /\d{2}\/\d{2} \d{2}:\d{2}/
const message: MessageListItem = {
  id: 'user-message',
  role: 'user',
  topicId: 'topic-1',
  status: 'success',
  createdAt: '2026-11-29T06:30:00Z'
}
const assistantMessage: MessageListItem = {
  ...message,
  id: 'assistant-message',
  role: 'assistant',
  model: { id: 'gpt-4o', name: 'GPT-4o', provider: 'custom-provider', group: '' }
}
beforeEach(() => {
  state.showUserTimestamp = true
  state.showUserAvatar = true
  state.showProviderName = false
  state.provider = undefined
  state.providerError = undefined
})
it('applies the Settings timestamp preference to Bubble messages while keeping footer actions', () => {
  const { rerender } = render(<MessageFrame message={message} />)
  expect(screen.getByText(TIMESTAMP_PATTERN)).toBeInTheDocument()
  state.showUserTimestamp = false
  rerender(<MessageFrame message={{ ...message }} />)
  expect(screen.queryByText(TIMESTAMP_PATTERN)).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Copy message' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Next version' })).toBeInTheDocument()
})
it('keeps message content and actions when both user chrome preferences are disabled', () => {
  state.showUserAvatar = false
  state.showUserTimestamp = false
  render(<MessageFrame message={message} />)
  expect(screen.queryByTestId('user-avatar')).not.toBeInTheDocument()
  expect(screen.getByText('Message body')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Copy message' })).toBeInTheDocument()
})

it('renders system identity and timestamp independently of user chrome preferences', () => {
  state.showUserAvatar = false
  state.showUserTimestamp = false
  render(<MessageFrame message={{ ...message, id: 'system-message', role: 'system' }} />)
  expect(screen.getByText('chat.message.system')).toBeInTheDocument()
  expect(screen.getByText(TIMESTAMP_PATTERN)).toBeInTheDocument()
})

it('shows the provider name on assistant messages when the Settings option is enabled', () => {
  state.showProviderName = true
  state.provider = { id: 'custom-provider', name: 'My Provider' }
  render(<MessageFrame message={assistantMessage} />)
  expect(screen.getByText('My Provider')).toBeInTheDocument()
})

it('hides the provider name when the provider option is off or the provider lookup fails', () => {
  state.provider = { id: 'custom-provider', name: 'My Provider' }
  const { unmount } = render(<MessageFrame message={assistantMessage} />)
  expect(screen.queryByText('My Provider')).not.toBeInTheDocument()
  unmount()

  state.showProviderName = true
  state.providerError = new Error('Provider not found')
  render(<MessageFrame message={assistantMessage} />)
  expect(screen.queryByText('My Provider')).not.toBeInTheDocument()
})
