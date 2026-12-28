import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

import { RemoteAgents } from '../RemoteAgents'
import { RemoteApproval } from '../RemoteApproval'
import { RemoteConversation } from '../RemoteConversation'

const { request, on } = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request }, useIpcOn: on }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: keyof typeof enUS) => enUS[key] }) }))

it('merges history with streamed text, sends against the idle revision and answers the displayed approval', async () => {
  const interaction = {
    interactionId: 'question',
    summary: 'Read report?',
    revision: '4',
    executionId: 'run',
    inputDigest: 'digest',
    status: 'pending',
    input: { text: 'report.txt' }
  }
  request.mockImplementation(async (route: string) => {
    switch (route) {
      case 'remote_desktop.messages_list':
        return { items: [{ messageId: 'old', revision: '1', role: 'user' }], nextCursor: null }
      case 'remote_desktop.parts_list':
        return { items: [{ partId: 'old-text', kind: 'text', content: { text: 'Earlier message' } }], nextCursor: null }
      case 'remote_desktop.interaction_get':
        return { interaction }
      default:
        return { status: 'applied' }
    }
  })
  const host = { name: 'Studio', connectionId: 'host', status: 'direct' as const, models: true, uploads: true }
  const user = userEvent.setup()
  const view = render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RemoteConversation host={host} sessionId="remote" />
    </SWRConfig>
  )
  const target = request.mock.calls.find(([route]) => route === 'remote_desktop.session_subscribe')![1]
  const publish = (projection: unknown) => act(() => on.mock.calls.at(-1)![1]({ ...target, projection }))
  await publish({ session: { idleRevision: '3', historyRevision: '1' } })
  expect(await screen.findByText('Earlier message')).toBeVisible()
  await user.type(screen.getByRole('textbox'), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(request).toHaveBeenCalledWith('remote_desktop.message_send', {
    connectionId: 'host',
    params: expect.objectContaining({ sessionId: 'remote', expectedIdleRevision: '3', text: 'Hello' })
  })
  await publish({
    session: { activeExecutionId: 'run', historyRevision: '1' },
    messages: { answer: { messageId: 'answer', role: 'assistant', partIds: ['reply', 'tool'] } },
    parts: {
      reply: { kind: 'text', partId: 'reply', content: { text: '**Streaming**' } },
      tool: { kind: 'tool-input', partId: 'tool', toolName: 'read_file', content: { text: 'report.txt' } }
    },
    interactions: { question: interaction }
  })
  expect(await screen.findByText('Streaming')).toBeVisible()
  expect(screen.getByText('read_file')).toBeVisible()
  await user.click(await screen.findByRole('button', { name: 'Approve' }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('remote_desktop.interaction_respond', {
      connectionId: 'host',
      params: expect.objectContaining({ expectedRevision: '4', inputDigest: 'digest', response: { kind: 'approve' } })
    })
  )
  view.unmount()
  expect(request).toHaveBeenCalledWith('remote_desktop.session_unsubscribe', target)
})

it('submits a freeform answer when the remote question offers no predefined choices', async () => {
  const item = {
    interactionId: 'directory',
    revision: '2',
    executionId: 'run',
    toolCallId: 'ask',
    status: 'pending' as const,
    summary: 'Location',
    inputDigest: 'digest'
  }
  const form = {
    version: 1,
    formType: 'question',
    title: 'Location',
    fields: [
      {
        kind: 'select',
        id: 'path',
        label: 'Which directory?',
        multiple: false,
        required: true,
        options: [],
        customText: { mode: 'note' }
      }
    ],
    actions: [{ id: 'submit', label: 'Answer', tone: 'primary', submitMode: 'validate-required' }]
  }
  request.mockImplementation(async (route: string) =>
    route === 'remote_desktop.interaction_get'
      ? { interaction: { ...item, input: { text: '{}' }, form } }
      : { status: 'applied' }
  )
  const user = userEvent.setup()
  render(<RemoteApproval target={{ connectionId: 'host', sessionId: 's' }} item={item} />)
  await user.type(await screen.findByRole('textbox'), 'docs')
  await user.click(screen.getByRole('button', { name: 'Answer' }))
  expect(request).toHaveBeenCalledWith('remote_desktop.interaction_respond', {
    connectionId: 'host',
    params: expect.objectContaining({
      interactionId: 'directory',
      response: { kind: 'submit', actionId: 'submit', values: { path: { selected: [], text: 'docs' } } }
    })
  })
})

it('creates a remote session with the selected workspace and provider model then subscribes to it', async () => {
  const user = userEvent.setup()
  const host = { name: 'Home', connectionId: 'paired', status: 'relay' as const, models: true, uploads: true }
  request.mockImplementation(async (route: string) => {
    switch (route) {
      case 'remote_desktop.agents_list':
        return {
          items: [
            { agentId: 'a', name: 'Agent A' },
            { agentId: 'b', name: 'Agent B' }
          ],
          nextCursor: null
        }
      case 'remote_desktop.sessions_list':
        return { items: [], nextCursor: null }
      case 'remote_desktop.workspaces_list':
        return { items: [{ workspaceId: 'w', name: 'Work project' }], systemWorkspace: true, nextCursor: null }
      case 'remote_desktop.models_list':
        return {
          items: [{ providerName: 'Local', name: 'Test model', providerId: 'p', modelId: 'm' }],
          nextCursor: null
        }
      case 'remote_desktop.session_create':
        return { sessionId: 'new', status: 'applied' }
      default:
        return undefined
    }
  })
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RemoteAgents host={host} switcher={null} />
    </SWRConfig>
  )
  await user.selectOptions(
    screen.getByRole('combobox', { name: 'Agent' }),
    await screen.findByRole('option', { name: 'Agent B' })
  )
  await user.click(screen.getByRole('button', { name: 'New session' }))
  await user.selectOptions(await screen.findByRole('combobox', { name: 'Model' }), '0')
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  expect(request).toHaveBeenCalledWith('remote_desktop.session_create', {
    connectionId: 'paired',
    params: {
      agentId: 'b',
      workspace: { kind: 'registered', id: 'w' },
      model: { providerId: 'p', modelId: 'm' },
      commandId: expect.any(String)
    }
  })
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      'remote_desktop.session_subscribe',
      expect.objectContaining({ connectionId: 'paired', sessionId: 'new' })
    )
  )
})
