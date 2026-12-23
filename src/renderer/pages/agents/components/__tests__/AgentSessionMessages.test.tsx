import { render } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import AgentSessionMessages from '../AgentSessionMessages'

const useAgentMessageListProviderValueMock = vi.hoisted(() =>
  vi.fn((params: unknown) => {
    void params
    return { state: {}, actions: {}, meta: {} }
  })
)
const ipcRequestMock = vi.hoisted(() => vi.fn(() => Promise.resolve(undefined)))
const ipcListenMock = vi.hoisted(() =>
  vi.fn<
    (
      event: string,
      listener: (event: { sessionId: string; info?: { resume: boolean }; restoreUnavailable?: boolean }) => void
    ) => () => void
  >(() => () => {})
)
const provisioningSnapshotMock = vi.hoisted(() => ({
  snapshot: {
    workspaceId: null,
    pendingProvision: null,
    operationId: null,
    progress: null,
    environmentSwitching: false
  } as {
    workspaceId: string | null
    pendingProvision: null
    operationId: string | null
    progress: null
    environmentSwitching: boolean
    activity?: {
      pluginId: string
      text: string
      files: string[]
      images?: string[]
      attached?: boolean
      logs: string[]
      stages: []
      status: 'running' | 'stopping' | 'failed' | 'completed' | 'switching'
    }
  }
}))

vi.mock('@renderer/components/chat/messages/MessageList', () => ({
  default: () => <div data-testid="message-list" />
}))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  MessageListProvider: ({ children }: PropsWithChildren) => <div data-testid="message-list-provider">{children}</div>
}))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: () => ['anchor']
}))

vi.mock('@renderer/hooks/agent/useAgentWorkspaceProvisioning', () => ({
  useAgentWorkspaceProvisioning: () => provisioningSnapshotMock.snapshot
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSession: () => ({
    session: {
      id: 'session-1',
      agentId: 'agent-1',
      name: 'Agent session',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
  })
}))

vi.mock('../../messages/agentMessageListAdapter', () => ({
  useAgentMessageListProviderValue: useAgentMessageListProviderValueMock
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequestMock, on: ipcListenMock }
}))

describe('AgentSessionMessages', () => {
  beforeEach(() => {
    provisioningSnapshotMock.snapshot = {
      workspaceId: null,
      pendingProvision: null,
      operationId: null,
      progress: null,
      environmentSwitching: false
    }
    useAgentMessageListProviderValueMock.mockClear()
    ipcRequestMock.mockClear()
    ipcListenMock.mockClear()
  })

  it('shows the ID-derived avatar for a blank agent avatar in the assistant profile of the message list', () => {
    render(
      <AgentSessionMessages
        agentId="agent-1"
        sessionId="session-1"
        messages={[]}
        activeAgent={{ id: 'agent-1', name: 'Blank avatar agent', configuration: { avatar: '   ' } } as any}
        partsByMessageId={{}}
        isLoading={false}
      />
    )

    expect(useAgentMessageListProviderValueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        assistantProfile: expect.objectContaining({
          name: 'Blank avatar agent',
          avatar: deriveCherryIpAvatar('agent-1')
        })
      })
    )
  })

  it('uses the active session workspace path for message actions', () => {
    render(
      <AgentSessionMessages
        agentId="agent-1"
        sessionId="session-1"
        workspacePath="/Users/alice/Data/Agents/agent-1/session-1"
        messages={[]}
        partsByMessageId={{}}
        isLoading={false}
      />
    )

    expect(useAgentMessageListProviderValueMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/Users/alice/Data/Agents/agent-1/session-1' })
    )
  })

  it('allows continuation of a local task even when the native thread cannot resume', () => {
    const checked = vi.fn()
    const view = render(
      <AgentSessionMessages
        agentId="local"
        sessionId="session-1"
        messages={[]}
        partsByMessageId={{}}
        isLoading={false}
        onLocalRestoreChecked={checked}
      />
    )
    const listener = ipcListenMock.mock.calls[0][1]
    expect(checked).toHaveBeenLastCalledWith(false)
    listener({ sessionId: 'session-1', info: { resume: false } })
    expect(checked).toHaveBeenLastCalledWith(false)
    listener({ sessionId: 'session-1', restoreUnavailable: true })
    expect(checked).toHaveBeenLastCalledWith(true)
    view.unmount()
    expect(ipcRequestMock).not.toHaveBeenCalled()
  })

  it('can mount and unmount a history view without issuing an execution command', () => {
    const view = render(
      <AgentSessionMessages
        agentId="agent-1"
        sessionId="session-1"
        messages={[]}
        partsByMessageId={{}}
        isLoading={false}
      />
    )

    view.unmount()
    expect(ipcRequestMock).not.toHaveBeenCalled()
  })
  it('keeps the completed provisioning marker on the active first turn after edit-resend branches it', () => {
    provisioningSnapshotMock.snapshot = {
      ...provisioningSnapshotMock.snapshot,
      activity: {
        pluginId: 'vcs',
        attached: true,
        text: '',
        files: [],
        logs: [],
        stages: [],
        status: 'completed'
      }
    }
    render(
      <AgentSessionMessages
        agentId="agent-1"
        sessionId="session-1"
        messages={[{ id: 'edited-user-message', role: 'user' } as any]}
        partsByMessageId={{}}
        isLoading={false}
      />
    )

    const params = useAgentMessageListProviderValueMock.mock.calls.at(-1)?.[0] as
      | { firstTurnActivity?: { messageId?: string } }
      | undefined
    expect(params?.firstTurnActivity?.messageId).toBe('edited-user-message')
  })
})
