import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { AgentSurfaceProvider, AgentChatSlot } from '@renderer/hooks/plugins/agentScope'
import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'

import ChatSlot from '../AgentChatSlot'

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: () => ({ agents: [{ id: 'a', name: 'Writer' }] })
}))
vi.mock('../AgentConversation', () => ({ default: ({ sessionId }: { sessionId: string }) => <div>{sessionId}</div> }))

afterEach(() => vi.restoreAllMocks())

it('keeps a created session on the same resource and resets it when the page switches resources', async () => {
  const create = vi.spyOn(ipcApi, 'request').mockResolvedValue({
    ok: true,
    data: {
      id: 'session-one',
      agentId: 'a',
      name: 'Review',
      workspaceId: null,
      workspacePath: '/repo',
      environmentId: null,
      environmentName: null,
      updatedAt: 'now'
    }
  })
  const page = (resourceId: string) => (
    <AgentSurfaceProvider value={{ ChatSlot, Conversation: () => null }}>
      <AgentChatSlot resourceId={resourceId} name="Review" />
    </AgentSurfaceProvider>
  )
  const user = userEvent.setup()
  const view = render(page('note-1'))
  await user.click(screen.getByRole('button', { name: /Writer/ }))
  expect(create).toHaveBeenCalledWith(
    'plugin.host.call',
    expect.objectContaining({
      path: ['agent', 'sessions', 'create'],
      input: { agentId: 'a', name: 'Review' },
      callId: expect.any(String)
    })
  )
  expect(create.mock.calls[0][1]).toHaveProperty('caller', { kind: 'host' })
  await screen.findByText('session-one')
  view.rerender(page('note-1'))
  expect(screen.getByText('session-one')).toBeInTheDocument()
  view.rerender(page('note-2'))
  expect(screen.queryByText('session-one')).toBeNull()
  expect(screen.getByRole('button', { name: /Writer/ })).toBeEnabled()
})

it('does not grant host commands to a plugin scope without an activation', () => {
  render(
    <PluginScopeProvider pluginId="fixture.disabled">
      <AgentSurfaceProvider value={{ ChatSlot, Conversation: () => null }}>
        <AgentChatSlot resourceId="note" name="Review" />
      </AgentSurfaceProvider>
    </PluginScopeProvider>
  )
  expect(screen.queryByRole('button', { name: /Writer/ })).toBeNull()
})

it('aborts an in-flight host session creation when the slot unmounts without showing an error toast', async () => {
  const pending = Promise.withResolvers<{ ok: false; error: { code: string; message: string } }>()
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (channel) => {
    if (channel === 'plugin.host.call') return pending.promise
    if (channel === 'plugin.host.cancel') return { cancelled: true }
    throw new Error(`Unexpected IPC channel: ${channel}`)
  })
  const errorToastSpy = vi.spyOn(toast, 'error').mockImplementation(() => '')
  const onSessionCreated = vi.fn()

  const user = userEvent.setup()
  const view = render(
    <AgentSurfaceProvider value={{ ChatSlot, Conversation: () => null }}>
      <AgentChatSlot resourceId="note-abort" name="Review" onSessionCreated={onSessionCreated} />
    </AgentSurfaceProvider>
  )

  await user.click(screen.getByRole('button', { name: /Writer/ }))
  const callPayload = request.mock.calls[0][1] as { callId: string }

  view.unmount()

  expect(request).toHaveBeenCalledWith('plugin.host.cancel', { callId: callPayload.callId })
  pending.resolve({ ok: false, error: { code: 'CANCELLED', message: 'cancelled' } })
  await Promise.resolve()
  await Promise.resolve()
  expect(onSessionCreated).not.toHaveBeenCalled()
  expect(errorToastSpy).not.toHaveBeenCalled()
})
