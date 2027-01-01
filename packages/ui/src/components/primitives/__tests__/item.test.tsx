// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { FolderOpen } from 'lucide-react'
import { describe, expect, it } from 'vitest'

import { Item, ItemMedia } from '../item'

describe('Item compact desktop row', () => {
  it('applies compact row height, spacing, inset, and typography tokens', () => {
    const { container } = render(
      <Item size="compact">
        <ItemMedia variant="icon-compact">
          <FolderOpen />
        </ItemMedia>
        <span>Workspace</span>
      </Item>
    )

    const item = container.querySelector('[data-slot="item"]')
    const media = container.querySelector('[data-slot="item-media"]')
    expect(item).toHaveAttribute('data-size', 'compact')
    expect(item).toHaveClass('min-h-7', 'flex-nowrap', 'gap-2', 'px-3', 'py-1', 'text-[13px]', 'leading-5')
    expect(media).toHaveAttribute('data-variant', 'icon-compact')
    expect(media).toHaveClass('size-3.5', 'text-muted-foreground', '[&_svg]:size-3.5', '[&_svg]:stroke-[1.5]')
  })

  it('forwards compact row classes through asChild onto interactive elements', () => {
    render(
      <Item asChild size="compact">
        <button type="button">Changes</button>
      </Item>
    )

    const button = screen.getByRole('button', { name: 'Changes' })
    expect(button).toHaveAttribute('data-slot', 'item')
    expect(button).toHaveAttribute('data-size', 'compact')
    expect(button).toHaveClass('min-h-7', 'gap-2', 'px-3')
  })
})
