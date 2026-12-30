import { render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { WindowFrameContext } from '@renderer/hooks/useWindowFrame'
import { ipcApi } from '@renderer/ipc'

import type AgentSessionMessages from '../components/AgentSessionMessages'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  pathname: '/app/agents',
  sessionMessagesProps: undefined as ComponentProps<typeof AgentSessionMessages> | undefined
}))

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ state: { location: { pathname: mocks.pathname } }, navigate: mocks.navigate })
}))
vi.mock('../components/AgentRightPane', () => ({ useAgentRightPaneActions: () => ({}) }))
vi.mock('../components/AgentSessionMessages', () => ({
  default: (props: ComponentProps<typeof AgentSessionMessages>) => {
    mocks.sessionMessagesProps = props
    return null
  }
}))

import AgentChatMain from '../AgentChatMain'

afterEach(() => {
  vi.restoreAllMocks()
})

it.each([
  { mode: 'embedded', pathname: '/app/agents', main: false },
  { mode: 'embedded', pathname: '/app/scheduled-tasks', main: false },
  { mode: 'window', pathname: '/app/agents', main: false },
  { mode: 'window', pathname: '/app/scheduled-tasks', main: true }
] as const)('opens a fork source with a return path from $mode $pathname', async ({ mode, pathname, main }) => {
  mocks.navigate.mockClear()
  mocks.pathname = pathname
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(undefined)
  render(
    <WindowFrameContext value={{ mode }}>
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
        onOpenCitationsPanel={vi.fn()}
        deleteMessage={vi.fn()}
        startEditing={vi.fn()}
        editBusy={false}
        respondToolApproval={vi.fn()}
      />
    </WindowFrameContext>
  )

  await mocks.sessionMessagesProps!.navigateToForkSource!({ sourceSessionId: 'parent', returnSessionId: 'child' })
  if (main) {
    expect(request).toHaveBeenCalledWith('navigation.open_route_in_main', {
      path: '/app/agents?sessionId=parent&forkReturnSessionId=child'
    })
    expect(mocks.navigate).not.toHaveBeenCalled()
    return
  }
  expect(request).not.toHaveBeenCalledWith('navigation.open_route_in_main', expect.anything())
  expect(mocks.navigate).toHaveBeenCalledWith({
    to: '/app/agents',
    search: { sessionId: 'parent', forkReturnSessionId: 'child' }
  })
})
