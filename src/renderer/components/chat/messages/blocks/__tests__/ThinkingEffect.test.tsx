import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import ThinkingEffect from '../ThinkingEffect'

describe('ThinkingEffect', () => {
  it('renders a 14px leading icon aligned with sibling tool rows', () => {
    const { container } = render(<ThinkingEffect thinkingTimeText="Deep reasoning" isExpanded={false} />)

    const svgs = container.querySelectorAll('svg')
    expect(svgs).toHaveLength(2)
    expect(svgs[0]).toHaveClass('size-3.5')
    expect(svgs[0]).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByText('Deep reasoning')).toBeVisible()
  })
})
