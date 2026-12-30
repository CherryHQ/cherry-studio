import '@testing-library/jest-dom/vitest'
import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values: { model: string; attempt: number; seconds?: number }) =>
      key === 'message.retry.status_in'
        ? `${values.model}:${values.attempt}:${values.seconds}s`
        : `${values.model}:${values.attempt}`
  })
}))

import RetryStatusBlock from '../RetryStatusBlock'

afterEach(() => {
  vi.useRealTimers()
})

describe('RetryStatusBlock', () => {
  it('shows the active retry with shimmer and a visible diagnostic reason', () => {
    render(
      <RetryStatusBlock
        data={{ state: 'retrying', modelId: 'anthropic::claude', attempt: 2, reason: 'http 429: rate limited' }}
      />
    )

    const status = screen.getByText('anthropic::claude:2')
    expect(status.className).toContain('animation-shimmer')
    expect(status.parentElement).toHaveAttribute('title', 'http 429: rate limited')
    expect(screen.getByTestId('retry-status-reason')).toHaveTextContent('http 429: rate limited')
    expect(screen.queryByTestId('retry-status-progress')).toBeNull()
  })

  it('renders live countdown and determinate progress from retryFrom and retryAt', () => {
    vi.useFakeTimers()
    vi.setSystemTime(15_000)

    render(
      <RetryStatusBlock
        data={{
          state: 'retrying',
          modelId: 'anthropic::claude',
          attempt: 3,
          reason: 'http 429: rate limited',
          retryFrom: 10_000,
          retryAt: 20_000
        }}
      />
    )

    expect(screen.getByText('anthropic::claude:3:5s')).toBeInTheDocument()
    const progress = screen.getByTestId('retry-status-progress')
    expect(progress).toHaveAttribute('role', 'progressbar')
    expect(progress).toHaveAttribute('aria-valuenow', '50')

    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(screen.getByText('anthropic::claude:3:3s')).toBeInTheDocument()
    expect(screen.getByTestId('retry-status-progress')).toHaveAttribute('aria-valuenow', '70')

    act(() => {
      vi.advanceTimersByTime(3_000)
    })
    expect(screen.getByText('anthropic::claude:3')).toBeInTheDocument()
    expect(screen.getByTestId('retry-status-progress')).toHaveAttribute('aria-valuenow', '100')
  })

  it('clears itself after the retry operation settles', () => {
    const { container } = render(<RetryStatusBlock data={{ state: 'settled' }} />)

    expect(container).toBeEmptyDOMElement()
  })
})
