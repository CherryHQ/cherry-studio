import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { Sidebar } from '../Sidebar'

vi.unmock('@cherrystudio/ui')

describe('Sidebar application discovery', () => {
  it('keeps Launchpad at the end of the scrollable shortcuts list', () => {
    const open = vi.fn()
    render(
      <Sidebar
        width={50}
        setWidth={vi.fn()}
        entries={[{ key: 'notes', label: 'Notes', renderIcon: () => null, isActive: false, onOpen: open }]}
        fixedEntry={{ key: 'launchpad', label: 'Launchpad', renderIcon: () => null, isActive: false, onOpen: open }}
      />
    )

    const notes = screen.getByRole('button', { name: 'Notes' })
    // Launchpad should scroll with the shortcuts, below their last icon.
    const scrollArea = notes.closest<HTMLElement>('.overflow-y-auto')!
    expect(within(scrollArea).getAllByRole('button')).toEqual([
      notes,
      screen.getByRole('button', { name: 'Launchpad' })
    ])
  })

  it('keeps the Launchpad reachable when the shortcuts list is empty', async () => {
    const onOpen = vi.fn()
    const user = userEvent.setup()
    render(
      <Sidebar
        width={200}
        setWidth={vi.fn()}
        entries={[]}
        fixedEntry={{ key: 'launchpad', label: 'Launchpad', renderIcon: () => null, isActive: false, onOpen }}
        emptyHint="Right-click an app in Launchpad to pin it here."
      />
    )

    expect(screen.getByText('Right-click an app in Launchpad to pin it here.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Launchpad' }))
    expect(onOpen).toHaveBeenCalledOnce()
  })
})
