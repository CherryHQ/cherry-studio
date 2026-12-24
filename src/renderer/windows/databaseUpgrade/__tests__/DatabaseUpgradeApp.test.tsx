import { act, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import DatabaseUpgradeApp from '../DatabaseUpgradeApp'

it('keeps the readout below completion until the database commits, even after a long wait', () => {
  vi.useFakeTimers()
  try {
    const props = { message: 'Updating database…', usedDatabaseBytes: 32 * 1024 * 1024 }
    const view = render(<DatabaseUpgradeApp {...props} complete={false} />)
    const bar = screen.getByRole('progressbar', { name: 'Updating database…' })
    const fill = bar.querySelector('progress')!

    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    const early = fill.value
    act(() => {
      vi.advanceTimersByTime(20_000)
    })
    const later = fill.value
    act(() => {
      vi.advanceTimersByTime(10 * 60_000)
    })

    expect(early).toBeGreaterThan(0)
    expect(later).toBeGreaterThan(early)
    expect(fill.value).toBeGreaterThan(later)
    expect(fill.value).toBeLessThan(fill.max)
    expect(bar).toHaveAttribute('aria-valuenow', String(fill.value))
    expect(fill).toHaveAttribute('aria-hidden', 'true')
    expect(bar).not.toHaveTextContent('≈')
    view.rerender(<DatabaseUpgradeApp {...props} complete />)
    expect(fill.value).toBe(100)
    expect(bar).toHaveAttribute('aria-valuenow', '100')
  } finally {
    vi.useRealTimers()
  }
})

it('fills more slowly for a larger database over the same elapsed time', () => {
  vi.useFakeTimers()
  try {
    function sample(usedDatabaseBytes: number) {
      const view = render(
        <DatabaseUpgradeApp message="Updating database…" usedDatabaseBytes={usedDatabaseBytes} complete={false} />
      )
      act(() => {
        vi.advanceTimersByTime(5_000)
      })
      const value = view.container.querySelector('progress')!.value
      view.unmount()
      return value
    }
    expect(sample(16 * 1024 * 1024)).toBeGreaterThan(sample(256 * 1024 * 1024))
  } finally {
    vi.useRealTimers()
  }
})
