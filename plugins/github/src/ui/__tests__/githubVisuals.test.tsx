// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { GitHubDetailTab } from '../githubVisuals'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('ignores middle clicks on the close tooltip outside the tab', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  const user = userEvent.setup()
  const onClose = vi.fn()
  render(
    <GitHubDetailTab number={101} icon={null} isActive closeLabel="Close tab" onSelect={vi.fn()} onClose={onClose} />
  )

  await user.hover(screen.getByRole('button', { name: 'Close tab' }))
  const tooltip = await screen.findByText('Close tab', { selector: '[data-slot="tooltip-content"]' })
  await user.pointer({ target: tooltip, keys: '[MouseMiddle]' })

  expect(onClose).not.toHaveBeenCalled()
  expect(fireEvent.mouseDown(tooltip, { button: 1 })).toBe(true)
  expect(fireEvent.mouseUp(tooltip, { button: 1 })).toBe(true)
})
