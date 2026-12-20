import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import ConversationComposerSlot from '../composer/ConversationComposerSlot'
import { McpInteractionHost } from '../McpInteractionHost'

vi.unmock('@cherrystudio/ui')
afterEach(() => vi.restoreAllMocks())

function listen() {
  const listeners = new Map<string, Set<(data: unknown) => void>>()
  vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
    const set = listeners.get(event) ?? new Set()
    set.add(callback)
    listeners.set(event, set)
    return () => set.delete(callback)
  })
  const emit = (event: string, data: unknown) =>
    act(() => {
      listeners.get(event)?.forEach((handler) => handler(data))
    })
  return emit
}

// A delayed response must not enter another topic, remove a new question or submit the ordinary draft.
it('routes each prompt to its own composer and retains edited values after a false response', async () => {
  const user = userEvent.setup()
  const emit = listen()
  const respond = vi.spyOn(ipcApi, 'request').mockResolvedValue(false)
  const compose = (topicId: string) => (
    <McpInteractionHost>
      <ConversationComposerSlot topicId={topicId} fallback={<input aria-label="message" defaultValue="unsent" />} />
    </McpInteractionHost>
  )
  const { rerender } = render(compose('another'))
  const request = {
    requestId: 'first',
    topicId: 'topic',
    serverId: 'connector',
    serverName: 'Docs',
    kind: 'elicitation',
    payload: {
      params: {
        mode: 'form',
        message: 'Project name',
        requestedSchema: { type: 'object', properties: { name: { type: 'string', title: 'Name' } }, required: ['name'] }
      }
    }
  }
  emit('mcp.interaction.requested', request)
  emit('mcp.interaction.requested', request)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('textbox')).toHaveValue('unsent')
  rerender(compose('topic'))
  expect(screen.getByRole('region', { name: 'Project name' })).toBeVisible()
  await user.type(screen.getByRole('textbox'), 'Cherry')
  rerender(compose('another'))
  expect(screen.getByRole('textbox')).toHaveValue('unsent')
  rerender(compose('topic'))
  expect(screen.getByRole('textbox')).toHaveValue('Cherry')
  await user.click(screen.getByRole('button', { name: /Confirm|确认/ }))
  await waitFor(() =>
    expect(respond).toHaveBeenCalledWith('mcp.interaction.respond', {
      requestId: 'first',
      decision: 'accept',
      value: { name: 'Cherry' }
    })
  )
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.getByRole('textbox')).toHaveValue('Cherry')
  emit('mcp.interaction.ended', { requestId: 'first' })
  expect(screen.getByRole('textbox')).toHaveValue('unsent')
})

it('answers window forms in order without consuming the owning composer question', async () => {
  const user = userEvent.setup()
  const emit = listen()
  const respond = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
  render(
    <McpInteractionHost>
      <ConversationComposerSlot topicId="other" fallback={<input />} />
    </McpInteractionHost>
  )
  const ask = (requestId: string, topicId?: string) =>
    emit('mcp.interaction.requested', {
      requestId,
      topicId,
      serverId: 'server',
      serverName: 'Docs',
      kind: 'elicitation',
      payload: {
        params: {
          mode: 'form',
          message: requestId,
          requestedSchema: {
            type: 'object',
            properties: { name: { type: 'string', pattern: '^[A-Z]' } },
            required: ['name']
          }
        }
      }
    })
  ask('Owned', 'other')
  expect(screen.getByRole('region', { name: 'Owned' })).toBeVisible()
  ask('First')
  ask('Second')
  ask('Third')
  ask('Fourth')
  const dialog = screen.getByRole('dialog', { name: 'First' })
  const confirm = within(dialog).getByRole('button', { name: /Confirm|确认/ })
  expect(confirm).toBeDisabled()
  const input = within(dialog).getByRole('textbox')
  await user.type(input, 'invalid')
  await user.click(confirm)
  expect(await within(dialog).findByRole('alert')).toBeVisible()
  expect(respond).not.toHaveBeenCalled()
  await user.clear(input)
  await user.type(input, 'Cherry')
  await user.click(confirm)
  expect(respond).toHaveBeenCalledWith('mcp.interaction.respond', {
    requestId: 'First',
    decision: 'accept',
    value: { name: 'Cherry' }
  })
  for (const [requestId, button, decision] of [
    ['Second', /Decline|不同意/, 'decline'],
    ['Third', /Cancel|取消/, 'cancel'],
    ['Fourth', null, 'cancel']
  ] as const) {
    const next = await screen.findByRole('dialog', { name: requestId })
    if (button) await user.click(within(next).getByRole('button', { name: button }))
    else await user.keyboard('{Escape}')
    expect(respond).toHaveBeenLastCalledWith('mcp.interaction.respond', { requestId, decision })
  }
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('region', { name: 'Owned' })).toBeVisible()
})

it('rejects unsafe window URLs and routes each authorization decision to its request', async () => {
  const user = userEvent.setup()
  const emit = listen()
  const respond = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
  render(
    <McpInteractionHost>
      <ConversationComposerSlot topicId="other" fallback={<input />} />
    </McpInteractionHost>
  )
  for (const [decision, button] of [
    ['cancel', /Cancel|取消/],
    ['decline', /Decline|不同意/],
    ['accept', /Confirm|确认/]
  ] as const) {
    const url = decision === 'cancel' ? 'file:///unsafe' : 'https://example.org/auth'
    emit('mcp.interaction.requested', {
      requestId: decision,
      serverId: 'server',
      serverName: 'Docs',
      kind: 'elicitation',
      payload: { params: { mode: 'url', message: 'Authorize', url } }
    })
    const dialog = within(screen.getByRole('dialog', { name: 'Authorize' }))
    if (decision === 'cancel') expect(dialog.getByRole('button', { name: /Confirm|确认/ })).toBeDisabled()
    await user.click(dialog.getByRole('button', { name: button }))
    expect(respond).toHaveBeenLastCalledWith(
      'mcp.interaction.respond',
      expect.objectContaining({ requestId: decision, decision })
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  }
})
