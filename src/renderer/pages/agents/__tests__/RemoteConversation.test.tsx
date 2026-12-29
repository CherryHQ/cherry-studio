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
      case 'remote_desktop.interactions_list':
        return { items: [], nextCursor: null }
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
  const create = vi
    .fn()
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValue({ sessionId: 'new', status: 'applied' })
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
      case 'remote_desktop.interactions_list':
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
        return create()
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
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  const attempts = request.mock.calls.filter(([route]) => route === 'remote_desktop.session_create')
  expect(attempts[1]).toEqual(attempts[0])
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

const desktop = { name: 'Desktop', connectionId: 'home', status: 'direct' as const, models: true, uploads: true }
function project(session: object) {
  const view = request.mock.calls.filter(([route]) => route === 'remote_desktop.session_subscribe').at(-1)![1]
  return act(() => on.mock.calls.at(-1)![1]({ ...view, projection: { session, interactions: {} } }))
}

it.each(['Approve', 'Deny'])('can %s a persisted approval absent from live state', async (action) => {
  const item = {
    interactionId: 'background',
    revision: '7',
    executionId: 'child',
    inputDigest: 'digest',
    status: 'pending',
    input: { text: 'background command' }
  }
  let pending = true
  request.mockImplementation(async (route: string) => {
    if (route === 'remote_desktop.interactions_list') return { items: pending ? [item] : [], nextCursor: null }
    if (route === 'remote_desktop.interaction_get') return { interaction: item }
    if (route === 'remote_desktop.interaction_respond') {
      pending = false
      return { status: 'applied' }
    }
    return undefined
  })
  const user = userEvent.setup()
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RemoteConversation host={desktop} sessionId="background" />
    </SWRConfig>
  )
  await project({})
  await user.click(await screen.findByRole('button', { name: action }))
  expect(request).toHaveBeenCalledWith(
    'remote_desktop.interaction_respond',
    expect.objectContaining({
      params: expect.objectContaining({
        interactionId: 'background',
        expectedRevision: '7',
        response: { kind: action.toLowerCase() }
      })
    })
  )
  await waitFor(() => expect(screen.queryByText('background command')).toBeNull())
  expect(
    request.mock.calls.filter(([route]) => route === 'remote_desktop.interactions_list').length
  ).toBeGreaterThanOrEqual(2)
})

it('preserves draft and uploaded attachment while the desktop reconnects', async () => {
  request.mockImplementation(async (route: string) => {
    if (route === 'remote_desktop.sessions_list')
      return { items: [{ sessionId: 's', title: 'Report' }], nextCursor: null }
    if (route === 'remote_desktop.upload_file') return { filename: 'report.txt', uploadId: 'uploaded' }
    return { items: [], nextCursor: null, status: 'applied' }
  })
  const user = userEvent.setup()
  const page = (status: 'connecting' | 'direct') => (
    <SWRConfig value={{ provider: () => new Map() }}>
      <RemoteAgents host={{ ...desktop, status }} switcher={null} />
    </SWRConfig>
  )
  const view = render(page('direct'))
  await user.click(await screen.findByText('Report'))
  await project({ idleRevision: '2' })
  await user.type(screen.getByRole('textbox', { name: 'Send' }), 'draft')
  await user.click(screen.getByRole('button', { name: 'Attach file' }))
  expect(await screen.findByText(/report.txt/)).toBeVisible()
  view.rerender(page('connecting'))
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  view.rerender(page('direct'))
  await project({ idleRevision: '3' })
  expect(screen.getByRole('textbox', { name: 'Send' })).toHaveValue('draft')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(request).toHaveBeenCalledWith(
    'remote_desktop.message_send',
    expect.objectContaining({
      params: expect.objectContaining({
        text: 'draft',
        expectedIdleRevision: '3',
        attachments: [{ uploadId: 'uploaded' }]
      })
    })
  )
})

it('pages backwards on demand and retries failed tool output when reopened', async () => {
  const ref = {
    contentId: 'output',
    revision: '4',
    byteLength: '3',
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  }
  const history = vi.fn((cursor?: string) => ({
    items: [{ messageId: cursor ?? 'new', revision: '1' }],
    nextCursor: cursor ? null : 'older'
  }))
  const content = vi.fn(() => ({ dataBase64: 'YWJj', nextOffset: '3', eof: true }))
  request.mockImplementation(async (route, { params }) => {
    if (route === 'remote_desktop.messages_list') return history(params.cursor)
    if (route === 'remote_desktop.parts_list')
      return {
        items: [
          params.messageId === 'new'
            ? { kind: 'tool-output', toolName: 'read', partId: 'p', content: { ref } }
            : { kind: 'text', partId: 't', content: { text: 'older message' } }
        ],
        nextCursor: null
      }
    if (route === 'remote_desktop.content_read') return content()
    return { items: [], nextCursor: null }
  })
  const user = userEvent.setup()
  render(<RemoteConversation host={desktop} sessionId="long" />)
  await project({ historyRevision: '9' })
  expect(await screen.findByText('read')).toBeVisible()
  expect(history).toHaveBeenCalledTimes(1)
  expect(content).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Load older messages' }))
  expect(await screen.findByText('older message')).toBeVisible()
  expect(history.mock.calls).toEqual([[undefined], ['older']])
  expect(content).not.toHaveBeenCalled()
  content.mockImplementationOnce(() => {
    throw new Error('Disconnected')
  })
  await user.click(screen.getByText('read'))
  expect(await screen.findByText('error')).toBeVisible()
  await user.click(screen.getByText('read'))
  await user.click(screen.getByText('read'))
  expect(await screen.findByText('abc')).toBeVisible()
  expect(content).toHaveBeenCalledTimes(2)
})

it('discards an older page when a new history revision arrives during loading', async () => {
  const older = Promise.withResolvers<unknown>()
  const parts = vi.fn((id: string) => ({
    items: [{ kind: 'text', partId: id, content: { text: id } }],
    nextCursor: null
  }))
  request.mockImplementation(async (route, { params }) => {
    if (route === 'remote_desktop.messages_list') {
      if (params.cursor) return older.promise
      return { items: [{ messageId: 'revision-' + params.historyRevision, revision: '1' }], nextCursor: 'cursor' }
    }
    if (route === 'remote_desktop.parts_list') return parts(params.messageId)
    return { items: [], nextCursor: null }
  })
  const user = userEvent.setup()
  render(<RemoteConversation host={desktop} sessionId="changed" />)
  await project({ historyRevision: '10' })
  await user.click(await screen.findByRole('button', { name: 'Load older messages' }))
  expect(request).toHaveBeenCalledWith(
    'remote_desktop.messages_list',
    expect.objectContaining({ params: expect.objectContaining({ cursor: 'cursor', historyRevision: '10' }) })
  )
  await project({ historyRevision: '11' })
  expect(await screen.findByText('revision-11')).toBeVisible()
  await act(async () => {
    older.resolve({ items: [{ messageId: 'stale', revision: '1' }], nextCursor: null })
    await older.promise
  })
  expect(parts).not.toHaveBeenCalledWith('stale')
  expect(screen.queryByText('revision-10')).toBeNull()
})

it('retries an uncertain draft with its original precondition and gives a repeated message a fresh ID', async () => {
  const sends = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({ status: 'applied' })
  request.mockImplementation(async (route, { params }) => {
    if (route === 'remote_desktop.message_send') return sends(params)
    return { items: [], nextCursor: null }
  })
  const user = userEvent.setup()
  render(<RemoteConversation host={desktop} sessionId="retry" />)
  await project({ idleRevision: '3' })
  const input = screen.getByRole('textbox')
  const send = screen.getByRole('button', { name: 'Send' })
  await user.type(input, 'continue')
  await user.click(send)
  await project({ idleRevision: '4' })
  await user.click(send)
  expect(sends.mock.calls[1]).toEqual(sends.mock.calls[0])
  expect(input).toHaveValue('')
  sends.mockResolvedValueOnce({ status: 'accepted' })
  await user.type(input, 'continue')
  await user.click(send)
  await user.type(input, '!{Backspace}')
  await user.click(send)
  expect(sends.mock.calls[3][0].commandId).not.toBe(sends.mock.calls[2][0].commandId)
  expect(sends.mock.calls[2][0].commandId).not.toBe(sends.mock.calls[0][0].commandId)
  expect(sends.mock.calls[2][0].expectedIdleRevision).toBe('4')
})

it('keeps the loaded range and updates overlapping messages when history advances', async () => {
  request.mockImplementation(async (route, { params }) => {
    if (route === 'remote_desktop.messages_list') {
      const revision = params.historyRevision
      const ids = params.cursor ? ['older'] : revision === '1' ? ['edit', 'removed'] : ['added', 'edit']
      return { items: ids.map((messageId) => ({ messageId, revision })), nextCursor: params.cursor ? null : 'more' }
    }
    if (route === 'remote_desktop.parts_list') {
      const text = params.messageId === 'edit' ? 'edit-' + params.messageRevision : params.messageId
      return { items: [{ kind: 'text', partId: 'text', content: { text } }], nextCursor: null }
    }
    return { items: [], nextCursor: null }
  })
  const user = userEvent.setup()
  render(<RemoteConversation host={desktop} sessionId="history" />)
  await project({ historyRevision: '1' })
  await user.click(await screen.findByRole('button', { name: 'Load older messages' }))
  expect(await screen.findByText('older')).toBeVisible()
  await project({ historyRevision: '2' })
  expect(await screen.findByText('added')).toBeVisible()
  expect(screen.getByText('older')).toBeVisible()
  expect(screen.getByText('edit-2')).toBeVisible()
  expect(screen.queryByText('removed')).toBeNull()
  expect(screen.queryByText('edit-1')).toBeNull()
})
