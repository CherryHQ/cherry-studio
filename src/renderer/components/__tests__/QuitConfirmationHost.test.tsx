import '@testing-library/jest-dom/vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Dialog, DialogContent, DialogTitle } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'

import { McpInteractionHost } from '../McpInteractionHost'
import { QuitConfirmationHost } from '../QuitConfirmationHost'

vi.unmock('@cherrystudio/ui')

const payload = {
  requestId: 'one',
  title: 'Quit Cherry Studio?',
  message: 'Tasks are still running.',
  detail: 'Quitting interrupts these tasks.',
  continueLabel: 'Keep running',
  quitLabel: 'Interrupt and quit'
}
const ack = 'app.quit_confirmation.ack'
const respond = 'app.quit_confirmation.respond'
const cancel = () => screen.getByRole('button', { name: payload.continueLabel })
const interrupt = () => screen.getByRole('button', { name: payload.quitLabel })

function setup() {
  const user = userEvent.setup()
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
  const listeners = new Map<string, Set<(data: unknown) => void>>()
  vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
    const handlers = listeners.get(event) ?? new Set()
    handlers.add(callback)
    listeners.set(event, handlers)
    return () => handlers.delete(callback)
  })
  render(
    <>
      <McpInteractionHost />
      <QuitConfirmationHost />
    </>
  )
  const emit = (event: string, data: unknown) => {
    listeners.get(event)!.forEach((handler) => handler(data))
  }
  const show = (requestId = payload.requestId) =>
    act(async () => {
      emit('app.quit_confirmation.requested', { ...payload, requestId })
    })
  const end = (requestId: string) =>
    act(() => {
      emit('app.quit_confirmation.ended', { requestId })
    })
  return { user, request, show, end, emit }
}

afterEach(() => vi.restoreAllMocks())

describe('QuitConfirmationHost', () => {
  it.each(['{Enter}', '{Escape}', 'click'])('keeps running on %s', async (action) => {
    const { user, request, show } = setup()
    await show()
    const dialog = screen.getByRole('dialog', { name: payload.title })
    expect(dialog).toHaveTextContent(payload.message)
    expect(dialog).toHaveTextContent(payload.detail)
    expect(request).toHaveBeenCalledWith(ack, { requestId: 'one' })
    await waitFor(() => expect(cancel()).toHaveFocus())
    if (action === 'click') await user.click(cancel())
    else await user.keyboard(action)
    expect(request).toHaveBeenCalledWith(respond, { requestId: 'one', decision: 'continue' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps focus, Tab and Escape on quit when an MCP form opens later', async () => {
    const { user, request, show, emit } = setup()
    await show()
    expect(screen.getByRole('dialog', { name: payload.title })).toBeVisible()
    expect(cancel()).toHaveFocus()
    await act(async () => {
      emit('mcp.interaction.requested', {
        serverId: 'server-1',
        serverName: 'Form server',
        requestId: 'form-1',
        topicId: 'topic-1',
        kind: 'elicitation',
        payload: {
          params: {
            mode: 'form',
            message: 'Enter your name.',
            requestedSchema: {
              type: 'object',
              properties: { name: { type: 'string', title: 'Name' } },
              required: ['name']
            }
          }
        }
      })
    })
    expect(screen.getByRole('textbox', { hidden: true })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: payload.title })).toBeVisible()
      expect(cancel()).toHaveFocus()
    })
    expect(request.mock.calls.map(([route]) => route)).toEqual([ack])
    await user.tab()
    expect(interrupt()).toHaveFocus()
    await user.tab()
    expect(cancel()).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(request.mock.calls).toEqual([
      [ack, { requestId: 'one' }],
      [respond, { requestId: 'one', decision: 'continue' }]
    ])
    expect(screen.queryByText(payload.title)).not.toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveTextContent('Enter your name.')
    expect(screen.getByRole('textbox')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(request).toHaveBeenLastCalledWith(
      'mcp.interaction.respond',
      expect.objectContaining({
        requestId: 'form-1',
        decision: 'cancel'
      })
    )
  })

  it('keeps Escape on quit when a later modal prevents autofocus', async () => {
    const { user, request, show } = setup()
    await show()
    const onOpenChange = vi.fn()
    await act(async () => {
      render(
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent aria-describedby={undefined} onOpenAutoFocus={(event) => event.preventDefault()}>
            <DialogTitle>Later modal</DialogTitle>
          </DialogContent>
        </Dialog>
      )
    })
    expect(screen.getByText('Later modal')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(request).toHaveBeenCalledWith(respond, { requestId: 'one', decision: 'continue' })
    expect(screen.queryByText(payload.title)).not.toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Later modal' })).toBeVisible()
  })

  it('re-acknowledges without resetting focus and sends only one explicit quit', async () => {
    const { user, request, show } = setup()
    await show()
    await user.tab()
    expect(interrupt()).toHaveFocus()
    await show()
    expect(request.mock.calls.map(([route]) => route)).toEqual([ack, ack])
    expect(interrupt()).toHaveFocus()
    await user.click(interrupt())
    expect(request.mock.calls.filter(([route]) => route === respond)).toEqual([
      [respond, { requestId: 'one', decision: 'quit' }]
    ])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a replay actionable when a rejected ACK queues dismissal before replay', async () => {
    const { user, request, show, emit } = setup()
    const first = Promise.withResolvers<boolean>()
    request.mockReturnValueOnce(first.promise)
    await show()
    await act(async () => {
      first.resolve(false)
      await first.promise
      emit('app.quit_confirmation.requested', payload)
    })
    expect(request.mock.calls).toEqual([
      [ack, { requestId: 'one' }],
      [ack, { requestId: 'one' }]
    ])
    expect(screen.getByRole('dialog', { name: payload.title })).toBeVisible()
    await user.keyboard('{Escape}')
    expect(request).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenLastCalledWith(respond, { requestId: 'one', decision: 'continue' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a replay actionable when the first ACK is rejected after replay succeeds', async () => {
    const { user, request, show } = setup()
    const first = Promise.withResolvers<boolean>()
    request.mockReturnValueOnce(first.promise)
    await show()
    await show()
    expect(request.mock.calls).toEqual([
      [ack, { requestId: 'one' }],
      [ack, { requestId: 'one' }]
    ])
    expect(screen.getByRole('dialog', { name: payload.title })).toBeVisible()
    await act(async () => {
      first.resolve(false)
      await first.promise
    })
    expect(screen.getByRole('dialog', { name: payload.title })).toBeVisible()
    expect(request).toHaveBeenCalledTimes(2)
    await user.keyboard('{Escape}')
    expect(request).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenLastCalledWith(respond, { requestId: 'one', decision: 'continue' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('dismisses only matching ended requests without responding', async () => {
    const { show, end, request } = setup()
    await show()
    end('old')
    expect(cancel()).toBeVisible()
    end('one')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(request.mock.calls.map(([route]) => route)).toEqual([ack])
  })

  it.each(['stale', 'failed'])('dismisses a %s acknowledgment without responding', async (reason) => {
    const { show, request } = setup()
    if (reason === 'stale') request.mockResolvedValueOnce(false)
    else request.mockRejectedValueOnce(new Error('unavailable'))
    await show()
    expect(request.mock.calls.map(([route]) => route)).toEqual([ack])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('allows retry after a rejected response', async () => {
    const { user, request, show } = setup()
    await show()
    request.mockRejectedValueOnce(new Error('unavailable'))
    await user.click(interrupt())
    expect(interrupt()).toBeEnabled()
    await user.click(cancel())
    expect(request).toHaveBeenLastCalledWith(respond, { requestId: 'one', decision: 'continue' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
