import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

const providerState = vi.hoisted(() => ({
  renderConfig: { messageFont: 'sans', fontSize: 14, messageStyle: 'plain' },
  actions: {} as Record<string, unknown>
}))

vi.mock('../../MessageListProvider', () => ({
  useMessageItemActions: () => providerState.actions,
  useMessageListActions: () => providerState.actions,
  useMessageListEditingId: () => undefined,
  useMessageListItemActivityState: () => ({
    isProcessing: false,
    isStreamTarget: false,
    isApprovalAnchor: false
  }),
  useMessageListSelection: () => undefined,
  useMessageListUiSelectors: () => ({}),
  useMessageRenderConfig: () => providerState.renderConfig,
  useOptionalMessageListActions: () => providerState.actions
}))

vi.mock('../../blocks/MessagePartsContext', () => ({
  MessagePartsScopeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useMessageParts: () => [],
  useMessagePartsScopeId: () => 'message-1',
  usePartsMap: () => new Map(),
  useScopedPartsMap: () => new Map()
}))

vi.mock('../../list/ScrollOwnershipContext', () => ({
  useScrollRuntimeNavigation: () => () => false,
  useIsScrollRuntimeManaged: () => false,
  useIsScrollViewportOwned: () => false,
  useRequestScrollReadingControl: () => () => {},
  useScrollRuntimeBoundary: () => ({}),
  ScrollOwnershipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  clampForwardedWheelDelta: (v: number) => v,
  isVerticalScrollContainer: () => false,
  canConsumeVerticalWheel: () => false,
  findNearestVerticalScrollContainer: () => null,
  findVerticalWheelConsumer: () => null,
  findOutermostVerticalScrollContainer: () => null,
  findScrollParent: () => null
}))

vi.mock('../../blocks/IncomingAgentMessage', () => ({
  IncomingAgentMessage: ({
    children,
    footer,
    title,
    badge,
    previewText
  }: {
    children?: React.ReactNode
    footer?: React.ReactNode
    title?: string
    badge?: React.ReactNode
    previewText?: string
  }) => (
    <div data-testid="delivered-agent-message" title={title}>
      {badge}
      <div>{previewText}</div>
      <div>{children}</div>
      <div>{footer}</div>
    </div>
  ),
  extractMessagePreview: () => ''
}))

vi.mock('../MessageContent', () => ({
  default: () => <div data-testid="message-content" />
}))

vi.mock('../MessageMenuBar', () => ({
  default: () => null
}))

vi.mock('../../list/SiblingNavigator', () => ({
  default: () => null
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: vi.fn() })
}))

vi.mock('@renderer/utils/dom', () => ({
  scrollIntoView: vi.fn()
}))

vi.mock('@renderer/utils/message/partsHelpers', () => ({
  canEditAssistantMessageParts: () => false
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) => {
      if (key === 'agent.session_delivery.from') return `From ${values?.agent} / ${values?.session}`
      if (key === 'agent.session_delivery.status.failed') return 'Failed'
      if (key === 'agent.session_delivery.failed.message') return 'Delivery failed before the target session could run.'
      if (key === 'agent.session_delivery.error.target_unavailable') return 'Target unavailable'
      if (key === 'agent.session_delivery.retry') return 'Retry delivery'
      if (key === 'agent.session_delivery.retrying') return 'Retrying…'
      return key
    }
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
}))

vi.mock('@shared/ai/agentSessionTopic', () => ({
  extractAgentSessionId: (topicId: string) => topicId.replace('agent-session:', '')
}))

import type { MessageListItem } from '../../types'
import MessageFrame from '../MessageFrame'

function deliveredMessage(): MessageListItem {
  return {
    id: 'message-1',
    role: 'user',
    topicId: 'agent-session:session-b',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'success',
    delivery: {
      version: 1,
      sender: { agentId: 'agent-a', sessionId: 'session-a' },
      receiver: { agentId: 'agent-b', sessionId: 'session-b' },
      senderSnapshot: { agentName: 'Sender Agent', sessionName: 'Sender Session' },
      receiverSnapshot: { agentName: 'Receiver Agent', sessionName: 'Receiver Session' },
      replyPolicy: 'none',
      sourceMessageId: null,
      outcome: 'failed',
      error: { code: 'TARGET_UNAVAILABLE', message: 'Target unavailable' },
      admittedBeforeFailure: false,
      statusAt: new Date().toISOString(),
      status: 'failed',
      inReplyTo: null,
      turnRef: null
    }
  } as unknown as MessageListItem
}

describe('MessageFrame delivered retry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    providerState.actions = {}
    providerState.renderConfig = { messageFont: 'sans', fontSize: 14, messageStyle: 'plain' }
  })

  it.each([{ style: 'plain' }, { style: 'bubble' }] as const)(
    'surfaces failed incoming delivery with retry in $style style',
    async ({ style }) => {
      providerState.renderConfig = { messageFont: 'sans', fontSize: 14, messageStyle: style }
      vi.mocked(ipcApi.request).mockResolvedValue(true)
      render(<MessageFrame message={deliveredMessage()} />)

      expect(await screen.findByTestId('delivered-agent-message')).toBeInTheDocument()
      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(screen.getByText('Delivery failed before the target session could run.')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Retry delivery' }))
      await waitFor(() =>
        expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.delivery.retry', {
          sessionId: 'session-b',
          messageId: 'message-1'
        })
      )
    }
  )
})
