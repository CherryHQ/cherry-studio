import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { expect, it, vi } from 'vitest'

import type AgentSessionMessages from '../components/AgentSessionMessages'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  sessionMessagesProps: undefined as ComponentProps<typeof AgentSessionMessages> | undefined
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../components/AgentRightPane', () => ({ useAgentRightPaneActions: () => ({}) }))
vi.mock('../components/AgentSessionMessages', () => ({
  default: (props: ComponentProps<typeof AgentSessionMessages>) => {
    mocks.sessionMessagesProps = props
    return (
      <div>
        <span>Saved history</span>
        <button type="button" onClick={() => props.loadOlder?.()}>
          Load older
        </button>
      </div>
    )
  }
}))

import AgentChatMain from '../AgentChatMain'

function chat(overrides: Partial<ComponentProps<typeof AgentChatMain>> = {}) {
  return (
    <AgentChatMain
      placement="docked"
      sessionMessagesEnabled
      agentId="agent-1"
      sessionId="child"
      messages={[]}
      activeAgent={undefined}
      partsByMessageId={{}}
      streamingLayers={{ historyPartsByMessageId: {}, liveMessageIds: [] }}
      optimisticAskUserQuestionInputsByToolCallId={{}}
      isLoading={false}
      historyRefreshFailed={false}
      canRetryHistoryRows={false}
      retryHistoryRows={vi.fn()}
      onOpenCitationsPanel={vi.fn()}
      deleteMessage={vi.fn()}
      startEditing={vi.fn()}
      editBusy={false}
      respondToolApproval={vi.fn()}
      {...overrides}
    />
  )
}

it('opens a fork source in place with a way back to the fork', async () => {
  render(chat())

  await mocks.sessionMessagesProps!.navigateToForkSource!({ sourceSessionId: 'parent', returnSessionId: 'child' })
  expect(mocks.navigate).toHaveBeenCalledWith({
    to: '/app/agents',
    search: { sessionId: 'parent', forkReturnSessionId: 'child' }
  })
})

it('shows the refresh failure above the saved history and enables retry only when available', async () => {
  const user = userEvent.setup()
  const loadOlder = vi.fn()
  const retryHistoryRows = vi.fn()
  const { rerender } = render(chat({ loadOlder, retryHistoryRows }))
  const savedHistory = screen.getByText('Saved history')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()

  rerender(chat({ loadOlder, retryHistoryRows, historyRefreshFailed: true }))
  const banner = screen.getByRole('alert')
  expect(banner).toHaveTextContent('common.refresh_failed')
  expect(savedHistory.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
  const retry = within(banner).getByRole('button', { name: 'common.retry' })
  expect(retry).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Load older' }))
  expect(loadOlder).toHaveBeenCalledOnce()

  rerender(chat({ loadOlder, retryHistoryRows, historyRefreshFailed: true, canRetryHistoryRows: true }))
  expect(retry).toBeEnabled()
  fireEvent.click(retry)
  expect(retryHistoryRows).toHaveBeenCalledOnce()
  expect(screen.getByText('Saved history')).toBe(savedHistory)

  rerender(chat({ loadOlder, retryHistoryRows }))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByText('Saved history')).toBe(savedHistory)
})
