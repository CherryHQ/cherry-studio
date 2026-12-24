import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, values: { model: string; attempt: number }) => `${values.model}:${values.attempt}`
  })
}))

import RetryStatusBlock from '../RetryStatusBlock'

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
  })

  it('clears itself after the retry operation settles', () => {
    const { container } = render(<RetryStatusBlock data={{ state: 'settled' }} />)

    expect(container).toBeEmptyDOMElement()
  })
})
