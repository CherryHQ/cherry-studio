import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import ConversationComposerSlot from '../composer/ConversationComposerSlot'
import { McpInteractionHost } from '../McpInteractionHost'

vi.unmock('@cherrystudio/ui')
afterEach(() => vi.restoreAllMocks())

// A delayed response must not enter another topic, remove a new question or submit the ordinary draft.
it('routes each prompt to its own composer and retains edited values after a false response', async () => {
  const user = userEvent.setup()
  const listeners = new Map<string, Set<(data: unknown) => void>>()
  vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
    const set = listeners.get(event) ?? new Set()
    set.add(callback)
    listeners.set(event, set)
    return () => set.delete(callback)
  })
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
  const emit = (event: string, data: unknown) =>
    act(() => {
      listeners.get(event)?.forEach((handler) => handler(data))
    })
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
