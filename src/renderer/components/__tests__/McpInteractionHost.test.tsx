import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import ConversationComposerSlot from '../composer/ConversationComposerSlot'
import { McpInteractionHost } from '../McpInteractionHost'

vi.unmock('@cherrystudio/ui')
afterEach(() => vi.restoreAllMocks())

function listenForRequests() {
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
  const emit = listenForRequests()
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
  await user.click(screen.getByRole('button', { name: /Collapse|折叠/ }))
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

async function collapseCount(value: string) {
  const user = userEvent.setup()
  const emit = listenForRequests()
  const respond = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
  render(
    <McpInteractionHost>
      <ConversationComposerSlot topicId="topic" fallback={<input aria-label="message" />} />
    </McpInteractionHost>
  )
  emit('mcp.interaction.requested', {
    requestId: 'count',
    topicId: 'topic',
    serverId: 'connector',
    serverName: 'Docs',
    kind: 'elicitation',
    payload: {
      params: {
        mode: 'form',
        requestedSchema: {
          type: 'object',
          properties: { count: { type: 'integer', title: 'Count', minimum: 2, maximum: 5 } },
          required: ['count']
        }
      }
    }
  })
  const field = screen.getByRole<HTMLInputElement>('spinbutton')
  const toggle = screen.getByRole('button', { name: /Collapse|折叠/ })
  await user.type(field, value)
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(field).not.toBeVisible()
  const confirm = screen.getByRole('button', { name: /Confirm|确认/ })
  expect(confirm).toBeEnabled()
  return { user, respond, field, toggle, confirm }
}

it('reveals and focuses a collapsed invalid count and accepts the corrected draft once', async () => {
  const { user, respond, field, toggle, confirm } = await collapseCount('1')
  await user.click(confirm)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(field).toBeVisible()
  expect(field).toHaveFocus()
  expect(field).toHaveValue(1)
  const alert = screen.getByRole('alert')
  expect(alert).toBeVisible()
  expect(alert).not.toBeEmptyDOMElement()
  expect(alert).toHaveTextContent(field.validationMessage)
  expect(respond).not.toHaveBeenCalled()

  await user.clear(field)
  await user.type(field, '3')
  expect(screen.queryByRole('alert')).toBeNull()
  await user.click(confirm)
  expect(await screen.findByRole('textbox', { name: 'message' })).toBeVisible()
  expect(respond).toHaveBeenCalledExactlyOnceWith('mcp.interaction.respond', {
    requestId: 'count',
    decision: 'accept',
    value: { count: 3 }
  })
})

it('accepts a valid count directly while collapsed', async () => {
  const { user, respond, confirm } = await collapseCount('3')
  await user.click(confirm)
  expect(await screen.findByRole('textbox', { name: 'message' })).toBeVisible()
  expect(respond).toHaveBeenCalledExactlyOnceWith('mcp.interaction.respond', {
    requestId: 'count',
    decision: 'accept',
    value: { count: 3 }
  })
})

it.each([
  ['cancel', /Cancel|取消/],
  ['decline', /Decline|不同意/]
] as const)('allows %s with a collapsed invalid count', async (decision, name) => {
  const { user, respond } = await collapseCount('1')
  await user.click(screen.getByRole('button', { name }))
  expect(respond).toHaveBeenCalledExactlyOnceWith('mcp.interaction.respond', { requestId: 'count', decision })
})
