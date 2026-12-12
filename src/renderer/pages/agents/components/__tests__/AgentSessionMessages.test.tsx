import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MessageListState } from '@renderer/components/chat/messages/types'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'

import AgentSessionMessages from '../AgentSessionMessages'

const useAgentMessageListProviderValueMock = vi.hoisted(() =>
  vi.fn(({ messageTail }: Pick<MessageListState, 'messageTail'>) => ({ state: { messageTail }, actions: {}, meta: {} }))
)
const reauthorizeCherryInMock = vi.hoisted(() => vi.fn(async () => true))
const tailMountState = vi.hoisted(() => ({ mounted: true }))
const ipcRequestMock = vi.hoisted(() => vi.fn(() => Promise.resolve(undefined)))
const ipcListenMock = vi.hoisted(() =>
  vi.fn<
    (
      event: string,
      listener: (event: { sessionId: string; info?: { resume: boolean }; restoreUnavailable?: boolean }) => void
    ) => () => void
  >(() => () => {})
)

vi.mock('@renderer/components/chat/messages/MessageList', () => ({
  default: () => <div data-testid="message-list" />
}))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  MessageListProvider: ({
    children,
    value
  }: PropsWithChildren<{ value: ReturnType<typeof useAgentMessageListProviderValueMock> }>) => (
    <div data-testid="message-list-provider">
      {children}
      {tailMountState.mounted ? value.state.messageTail?.content : null}
    </div>
  ),
  useMessageListActions: () => ({})
}))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: () => ['anchor']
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

vi.mock('@renderer/hooks/agent/useAgentSessionBackgroundTasks', () => ({
  useAgentSessionBackgroundTasks: () => [{ id: 'task-1', type: 'local_workflow', description: 'Indexing files' }]
}))

vi.mock('@renderer/services/oauth', () => ({
  reauthorizeCherryIn: reauthorizeCherryInMock
}))

vi.mock('../../messages/agentMessageListAdapter', () => ({
  useAgentMessageListProviderValue: useAgentMessageListProviderValueMock
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequestMock, on: ipcListenMock }
}))

describe('AgentSessionMessages', () => {
  beforeEach(() => {
    tailMountState.mounted = true
    useAgentMessageListProviderValueMock.mockClear()
    ipcRequestMock.mockClear()
    ipcListenMock.mockClear()
    reauthorizeCherryInMock.mockClear()
  })

  it.each([
    ['managed CherryIN', 'Authentication required for provider "cherryin". Re-authorize CherryIN.', true],
    ['manual CherryIN', 'invalid token', false],
    ['Codex OAuth', 'Authentication required for provider "openai-codex". Sign in again.', false]
  ])('shows recovery and preserves background tasks for %s', async (_kind, errorMessage, showRecovery) => {
    const message = `401: ${JSON.stringify({ error: { message: errorMessage, type: 'new_api_error' } })}`
    render(
      <AgentSessionMessages
        sessionId="session-1"
        messages={[{ id: 'reply', role: 'assistant', parts: [] }]}
        partsByMessageId={{ reply: [{ type: 'data-error', data: { message } }] }}
        isLoading={false}
      />
    )

    expect(screen.getByText('Indexing files')).toBeInTheDocument()
    const name = i18n.t('error.chat.cherryin_reauthorize')
    if (showRecovery) {
      await userEvent.click(screen.getByRole('button', { name }))
      expect(reauthorizeCherryInMock).toHaveBeenCalledOnce()
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
      expect(screen.getByText('Indexing files')).toBeInTheDocument()
    } else {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
  })

  it('keeps the recovery button visible when re-authorization returns false', async () => {
    reauthorizeCherryInMock.mockResolvedValueOnce(false)
    const message =
      '401: {"error":{"message":"Authentication required for provider \\"cherryin\\". Re-authorize CherryIN."}}'
    render(
      <AgentSessionMessages
        sessionId="session-1"
        messages={[{ id: 'reply', role: 'assistant', parts: [] }]}
        partsByMessageId={{ reply: [{ type: 'data-error', data: { message } }] }}
        isLoading={false}
      />
    )

    const name = i18n.t('error.chat.cherryin_reauthorize')
    await userEvent.click(screen.getByRole('button', { name }))
    expect(reauthorizeCherryInMock).toHaveBeenCalledOnce()
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(i18n.t('error.chat.cherryin_keys_unchanged'))
    expect(toast.success).not.toHaveBeenCalled()
    const retry = screen.getByRole('button', { name })
    expect(retry).toBeEnabled()

    await userEvent.click(retry)
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })

  it('keeps the recovery button dismissed across tail row unmount and remount, and shows it for a new failed reply', async () => {
    const message =
      '401: {"error":{"message":"Authentication required for provider \\"cherryin\\". Re-authorize CherryIN."}}'
    const view = render(
      <AgentSessionMessages
        sessionId="session-1"
        messages={[{ id: 'reply-1', role: 'assistant', parts: [] }]}
        partsByMessageId={{ 'reply-1': [{ type: 'data-error', data: { message } }] }}
        isLoading={false}
      />
    )

    const name = i18n.t('error.chat.cherryin_reauthorize')
    await userEvent.click(screen.getByRole('button', { name }))
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    tailMountState.mounted = false
    view.rerender(
      <AgentSessionMessages
        sessionId="session-1"
        messages={[{ id: 'reply-1', role: 'assistant', parts: [] }]}
        partsByMessageId={{ 'reply-1': [{ type: 'data-error', data: { message } }] }}
        isLoading={false}
      />
    )
    expect(screen.queryByText('Indexing files')).not.toBeInTheDocument()

    tailMountState.mounted = true
    view.rerender(
      <AgentSessionMessages
        sessionId="session-1"
        messages={[{ id: 'reply-1', role: 'assistant', parts: [] }]}
        partsByMessageId={{ 'reply-1': [{ type: 'data-error', data: { message } }] }}
        isLoading={false}
      />
    )
    expect(screen.getByText('Indexing files')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    view.rerender(
      <AgentSessionMessages
        sessionId="session-1"
        messages={[
          { id: 'reply-1', role: 'assistant', parts: [] },
          { id: 'reply-2', role: 'assistant', parts: [] }
        ]}
        partsByMessageId={{
          'reply-1': [{ type: 'data-error', data: { message } }],
          'reply-2': [{ type: 'data-error', data: { message } }]
        }}
        isLoading={false}
      />
    )
    expect(screen.getByRole('button', { name })).toBeVisible()
  })

  it('normalizes blank agent avatars before passing the assistant profile to the message list', () => {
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
          avatar: '🤖'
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
})
