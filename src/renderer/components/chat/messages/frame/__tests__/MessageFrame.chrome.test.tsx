import { render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

import { defaultMessageRenderConfig, type MessageListItem } from '../../types'
import MessageFrame from '../MessageFrame'

const state = vi.hoisted(() => ({ showUserTimestamp: true, showUserAvatar: true }))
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
vi.mock('../../list/SiblingNavigator', () => ({ default: () => <button>Next version</button> }))
vi.mock('../MessageHeader', () => ({ default: () => null, AgentSessionDeliveryBadge: () => null }))
vi.mock('../MessageContent', () => ({ default: () => <p>Message body</p> }))
vi.mock('../MessageAttachments', () => ({ default: () => null }))
vi.mock('../MessageMenuBar', () => ({ default: () => <button>Copy message</button> }))
vi.mock('../MessageAvatar', () => ({ default: () => <span data-testid="user-avatar">P</span> }))
vi.mock('@renderer/components/HorizontalScrollContainer', () => ({ default: () => null }))
vi.mock('@renderer/hooks/useTimer', () => ({ useTimer: () => ({ setTimeoutTimer: vi.fn() }) }))
vi.mock('@cherrystudio/ui', () => ({ Button: () => null, ScrollArea: () => null }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const message: MessageListItem = {
  id: 'user-message',
  role: 'user',
  topicId: 'topic-1',
  status: 'success',
  createdAt: '2026-11-29T06:30:00Z'
}
beforeEach(() => {
  state.showUserTimestamp = true
  state.showUserAvatar = true
})
it('applies the Settings timestamp preference to Bubble messages while keeping footer actions', () => {
  const { rerender, container } = render(<MessageFrame message={message} />)
  expect(container.querySelector('.MessageFooter .shrink-0')).not.toBeNull()
  state.showUserTimestamp = false
  rerender(<MessageFrame message={{ ...message }} />)
  expect(container.querySelector('.MessageFooter .shrink-0')).toBeNull()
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

it('keeps the system Bubble avatar and timestamp when user chrome is hidden', () => {
  state.showUserAvatar = false
  state.showUserTimestamp = false
  const { container } = render(<MessageFrame message={{ ...message, id: 'system-message', role: 'system' }} />)
  expect(screen.getByTestId('user-avatar')).toBeInTheDocument()
  expect(container.querySelector('.MessageFooter .shrink-0')).toHaveTextContent(/\d{2}\/\d{2} \d{2}:\d{2}/)
})
