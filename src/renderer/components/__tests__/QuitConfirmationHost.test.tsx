import '@testing-library/jest-dom/vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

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
  const listeners = new Map<string, (data: unknown) => void>()
  vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
    listeners.set(event, callback)
    return () => listeners.delete(event)
  })
  render(<QuitConfirmationHost />)
  const show = (requestId = payload.requestId) =>
    act(async () => {
      listeners.get('app.quit_confirmation.requested')!({ ...payload, requestId })
    })
  const end = (requestId: string) =>
    act(() => {
      listeners.get('app.quit_confirmation.ended')!({ requestId })
    })
  return { user, request, show, end }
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
