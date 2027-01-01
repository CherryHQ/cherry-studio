// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { FileDiff } from 'lucide-react'
import { describe, expect, it } from 'vitest'

import { GenUiIcon } from '../../composites/gen-ui/gen-ui-icon'
import { DEFAULT_ICON_STROKE_WIDTH, Icon, type IconGlyphProps } from '../icon'

describe('Icon', () => {
  it('applies the default Cherry Studio stroke width, medium size class, and decorative accessibility attributes', () => {
    const { container } = render(<Icon icon={FileDiff} />)
    const svg = container.querySelector('svg')

    expect(svg).toHaveAttribute('stroke-width', String(DEFAULT_ICON_STROKE_WIDTH))
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).not.toHaveAttribute('role')
    expect(svg).toHaveClass('shrink-0', 'size-4')
    expect(svg).not.toHaveClass('lucide-custom')
  })

  it('maps named size tokens to matching pixel dimensions and utility classes', () => {
    const { container } = render(<Icon icon={FileDiff} size="sm" />)
    const svg = container.querySelector('svg')

    expect(svg).toHaveAttribute('width', '14')
    expect(svg).toHaveAttribute('height', '14')
    expect(svg).toHaveClass('size-3.5')
  })

  it('respects explicit numeric sizes and stroke overrides without forcing size-4', () => {
    const { container } = render(<Icon icon={FileDiff} size={28} strokeWidth={1.75} />)
    const svg = container.querySelector('svg')

    expect(svg).toHaveAttribute('width', '28')
    expect(svg).toHaveAttribute('height', '28')
    expect(svg).toHaveAttribute('stroke-width', '1.75')
    expect(svg).not.toHaveClass('size-4')
  })

  it('omits the numeric size prop when size is not provided so className sizing does not conflict with image fallbacks', () => {
    let received: IconGlyphProps | undefined
    function Probe(props: IconGlyphProps) {
      received = props
      return <svg data-testid="probe" className={props.className} />
    }

    const { getByTestId } = render(<Icon icon={Probe} className="size-3.5" />)

    expect(received?.size).toBeUndefined()
    expect(received?.strokeWidth).toBe(DEFAULT_ICON_STROKE_WIDTH)
    expect(getByTestId('probe')).toHaveClass('shrink-0', 'size-3.5')
    expect(getByTestId('probe')).not.toHaveClass('size-4')
  })

  it('adds lucide-custom alongside semantic tones so Buttons do not override icon color', () => {
    const { container, rerender } = render(<Icon icon={FileDiff} tone="muted" />)
    expect(container.querySelector('svg')).toHaveClass('lucide-custom', 'text-muted-foreground')

    rerender(<Icon icon={FileDiff} tone="primary" />)
    expect(container.querySelector('svg')).toHaveClass('lucide-custom', 'text-primary')
  })

  it('exposes an img role and clears aria-hidden when given an accessible label', () => {
    render(<Icon icon={FileDiff} aria-label="Changed files" />)

    const icon = screen.getByRole('img', { name: 'Changed files' })
    expect(icon).not.toHaveAttribute('aria-hidden')
  })

  it('preserves boolean-only aria-hidden fallback compatibility and normalizes string aria-hidden values', () => {
    let seen: boolean | undefined
    function BooleanFallback(props: {
      size?: number
      className?: string
      strokeWidth?: number
      'aria-hidden'?: boolean
    }) {
      seen = props['aria-hidden']
      return <svg data-testid="bool-fallback" aria-hidden={props['aria-hidden']} />
    }

    render(<GenUiIcon fallback={BooleanFallback} aria-hidden="false" />)
    expect(seen).toBe(false)
    expect(screen.getByTestId('bool-fallback')).toHaveAttribute('aria-hidden', 'false')
  })
})
