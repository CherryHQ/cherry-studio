import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { TopicType } from '@renderer/types/topic'
import type { CherryMessagePart } from '@shared/data/types/message'

import { MessageListProvider } from '../../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListItem, type MessageListProviderValue } from '../../types'
import MessageFrame from '../MessageFrame'

vi.mock('../ContextHandoffDivider', () => ({
  ContextHandoffDivider: ({ state, mode, fromAgent, toAgent, deltaMessageCount }: any) => (
    <div
      data-testid="context-handoff-divider"
      data-state={state}
      data-mode={mode}
      data-from={fromAgent?.name}
      data-to={toAgent?.name}
      data-delta={deltaMessageCount ?? ''}
    />
  )
}))

vi.mock('../MessageHeader', () => ({
  default: ({ contentSlot }: any) => <div data-testid="mock-message-header">{contentSlot}</div>,
  AgentSessionDeliveryBadge: () => null
}))

vi.mock('../MessageContent', () => ({
  default: () => <div data-testid="mock-message-content" />
}))

function renderFrame(message: MessageListItem, messageParts: CherryMessagePart[], isMultiSelectMode = false) {
  const value: MessageListProviderValue = {
    state: {
      topic: {
        id: 'agent-session:session-1',
        type: TopicType.Session,
        assistantId: 'agent-b',
        name: 'Session',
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
      renderConfig: { ...defaultMessageRenderConfig, messageStyle: 'bubble' },
      selection: { enabled: isMultiSelectMode, isMultiSelectMode, selectedMessageIds: [] }
    },
    actions: {},
    meta: { selectionLayer: false }
  }

  return render(
    <MessageListProvider value={value}>
      <MessageFrame message={message} messageParts={messageParts} />
    </MessageListProvider>
  )
}

describe('MessageFrame context handoff rendering', () => {
  it('renders a committed ContextHandoffDivider immediately before the message when contextHandoff is present', () => {
    const message: MessageListItem = {
      id: 'user-2',
      role: 'user',
      topicId: 'agent-session:session-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      contextHandoff: {
        mode: 'delta',
        fromAgentId: 'agent-a',
        fromAgentName: 'Agent A',
        toAgentId: 'agent-b',
        toAgentName: 'Agent B',
        deltaMessageCount: 2
      }
    }

    const { container } = renderFrame(message, [{ type: 'text', text: 'Continue with Agent B' }])

    const divider = screen.getByTestId('context-handoff-divider')
    expect(divider).toHaveAttribute('data-state', 'committed')
    expect(divider).toHaveAttribute('data-mode', 'delta')
    expect(divider).toHaveAttribute('data-from', 'Agent A')
    expect(divider).toHaveAttribute('data-to', 'Agent B')
    expect(divider).toHaveAttribute('data-delta', '2')
    expect(divider.nextElementSibling).toHaveClass('message-user')
    expect(container.querySelector('.message-user')?.contains(divider)).toBe(false)
  })

  it('does not render a handoff divider on context boundary rows', () => {
    const boundary: MessageListItem = {
      id: 'clear-1',
      role: 'user',
      topicId: 'agent-session:session-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      isContextBoundary: true,
      contextHandoff: {
        mode: 'full',
        fromAgentName: 'Agent A',
        toAgentId: 'agent-b',
        toAgentName: 'Agent B'
      }
    }

    renderFrame(boundary, [{ type: 'data-clear', data: {} }])

    expect(screen.queryByTestId('context-handoff-divider')).not.toBeInTheDocument()
  })
})
