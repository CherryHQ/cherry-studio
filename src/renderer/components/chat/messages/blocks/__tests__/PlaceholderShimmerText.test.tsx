import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { DisclosureScopeContext } from '../../hooks/useMessageDisclosureState'
import { PlaceholderShimmerText } from '../PlaceholderShimmerText'

describe('PlaceholderShimmerText', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders a composited shimmer overlay without duplicating DOM textContent', () => {
    const { getByTestId } = render(
      <PlaceholderShimmerText data-testid="shimmer" className="truncate">
        {'github'} : {'list_prs'}
      </PlaceholderShimmerText>
    )

    const host = getByTestId('shimmer')
    expect(host.className).toContain('animation-shimmer')
    expect(host.className).toContain('animation-shimmer-composited')
    expect(host.textContent).toBe('github : list_prs')

    const overlay = host.querySelector('.animation-shimmer-aligned')
    expect(overlay).not.toBeNull()
    expect(overlay?.getAttribute('data-shimmer-text')).toBe('github : list_prs')
    expect(overlay?.textContent).toBe('')
  })

  it('falls back cleanly when children include non-text elements', () => {
    const { getByTestId } = render(
      <PlaceholderShimmerText data-testid="shimmer">
        <strong>Thinking</strong>
      </PlaceholderShimmerText>
    )

    const host = getByTestId('shimmer')
    expect(host.className).toContain('animation-shimmer')
    expect(host.className).not.toContain('animation-shimmer-composited')
    expect(host.textContent).toBe('Thinking')
  })

  it('renders a plain span inside DisclosureScopeContext', () => {
    const { getByTestId } = render(
      <DisclosureScopeContext value="process-group-1">
        <PlaceholderShimmerText data-testid="shimmer">Processing</PlaceholderShimmerText>
      </DisclosureScopeContext>
    )

    const host = getByTestId('shimmer')
    expect(host.className).not.toContain('animation-shimmer')
    expect(host.textContent).toBe('Processing')
  })
})
