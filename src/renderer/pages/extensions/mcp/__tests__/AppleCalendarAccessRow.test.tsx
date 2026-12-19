import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { CalendarAccessStatus } from '@shared/ipc/schemas/system'

import { AppleCalendarAccessRow } from '../AppleCalendarAccessRow'

const mocks = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request } }))

function renderRow(status: CalendarAccessStatus, afterRequest: CalendarAccessStatus = status) {
  mocks.request.mockImplementation(async (route: string) => {
    if (route === 'system.mac.calendar_access_status') return status
    if (route === 'system.mac.request_calendar_access') return afterRequest
    return undefined
  })
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <AppleCalendarAccessRow />
    </SWRConfig>
  )
  return screen.findByRole('group', { name: 'Calendar access' })
}

describe('AppleCalendarAccessRow', () => {
  beforeEach(async () => {
    mocks.request.mockReset()
    await i18n.changeLanguage('en-us')
  })

  it.each([
    ['not-determined', 'Not granted', /macOS asks for it when you click the button/, 'Grant Calendar Access'],
    ['full-access', 'Granted', /read and manage events from every account/, null],
    ['denied', 'Denied', /macOS won't ask again/, 'Open System Settings'],
    ['write-only', 'Add only', /calendar tools need Full Access, even to add one/, 'Open System Settings'],
    ['restricted', 'Restricted', /management policy restricts calendar access/, null]
  ] as const)('shows %s with its label, guidance, and action', async (status, label, hint, action) => {
    const row = within(await renderRow(status))

    expect(row.getByText(label)).toBeVisible()
    expect(row.getByText(hint)).toBeVisible()
    if (action) expect(row.getByRole('button', { name: action })).toBeVisible()
    else expect(row.queryByRole('button')).not.toBeInTheDocument()
  })

  it('shows the answer to the prompt in place', async () => {
    const user = userEvent.setup()
    const row = within(await renderRow('not-determined', 'denied'))

    await user.click(row.getByRole('button', { name: 'Grant Calendar Access' }))

    expect(await row.findByText('Denied')).toBeVisible()
    expect(row.getByRole('button', { name: 'Open System Settings' })).toBeVisible()
  })

  // Access is changed in System Settings, another app, so the row only learns of it on returning.
  it('rereads the status when the window regains focus', async () => {
    const row = within(await renderRow('denied'))
    expect(row.getByText('Denied')).toBeVisible()

    mocks.request.mockResolvedValue('full-access')
    act(() => void window.dispatchEvent(new Event('focus')))

    expect(await row.findByText('Granted')).toBeVisible()
  })

  it('opens the Calendars pane of System Settings', async () => {
    const user = userEvent.setup()
    const row = within(await renderRow('denied'))

    await user.click(row.getByRole('button', { name: 'Open System Settings' }))

    expect(mocks.request).toHaveBeenCalledWith('system.mac.open_calendar_settings')
  })
})
