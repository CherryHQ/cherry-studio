// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Checkbox } from '../checkbox'
import { ControlRow, ControlSlot } from '../control-row'
import { Label } from '../label'
import { RadioGroup, RadioGroupItem } from '../radio-group'

afterEach(() => {
  cleanup()
})

describe('ControlRow', () => {
  it('renders a label row with a 1lh control slot and toggles a nested checkbox on text click', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <ControlRow className="text-xs leading-relaxed" control={<Checkbox size="sm" />}>
        <span>Accept privacy policy with wrapping text</span>
      </ControlRow>
    )

    const row = container.querySelector('[data-slot="control-row"]')
    const slot = container.querySelector('[data-slot="control-slot"]')
    const checkbox = screen.getByRole('checkbox')

    expect(row?.tagName).toBe('LABEL')
    expect(row).toHaveClass('items-start', 'text-xs', 'leading-relaxed')
    expect(slot?.tagName).toBe('SPAN')
    expect(slot).toHaveClass('inline-flex', 'h-[1lh]', 'shrink-0', 'items-center')
    expect(slot).toContainElement(checkbox)

    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    await user.click(screen.getByText('Accept privacy policy with wrapping text'))
    expect(checkbox).toHaveAttribute('aria-checked', 'true')
  })

  it('selects a nested RadioGroupItem when the label text is clicked', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()
    render(
      <RadioGroup defaultValue="a" onValueChange={onValueChange}>
        <ControlRow control={<RadioGroupItem value="a" />}>
          <span>Option A</span>
        </ControlRow>
        <ControlRow control={<RadioGroupItem value="b" />}>
          <span>Option B</span>
        </ControlRow>
      </RadioGroup>
    )

    await user.click(screen.getByText('Option B'))
    expect(onValueChange).toHaveBeenCalledWith('b')
  })

  it('supports as="div" with explicit htmlFor label linking and inherits line-height onto Label', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <ControlRow as="div" className="leading-snug" control={<Checkbox id="div-row-check" />}>
        <Label htmlFor="div-row-check">Linked label text</Label>
      </ControlRow>
    )

    const row = container.querySelector('[data-slot="control-row"]')
    const checkbox = screen.getByRole('checkbox')

    expect(row?.tagName).toBe('DIV')
    expect(row).toHaveClass('[&_[data-slot=label]]:leading-[inherit]', 'leading-snug')

    await user.click(screen.getByText('Linked label text'))
    expect(checkbox).toHaveAttribute('aria-checked', 'true')
  })

  it('forwards slotClassName, htmlFor, ref, and event handlers', async () => {
    const user = userEvent.setup()
    let forwardedRef: HTMLLabelElement | null = null
    const onMouseEnter = vi.fn()
    const { container } = render(
      <ControlRow
        ref={(node) => {
          forwardedRef = node
        }}
        htmlFor="explicit-check"
        slotClassName="custom-slot"
        onMouseEnter={onMouseEnter}
        control={<Checkbox id="explicit-check" />}>
        <span>Explicit target</span>
      </ControlRow>
    )

    const row = container.querySelector('[data-slot="control-row"]')
    const slot = container.querySelector('[data-slot="control-slot"]')

    expect(forwardedRef).toBe(row)
    expect(row).toHaveAttribute('for', 'explicit-check')
    expect(slot).toHaveClass('h-[1lh]', 'custom-slot')

    await user.hover(row!)
    expect(onMouseEnter).toHaveBeenCalledTimes(1)
  })
})

describe('ControlSlot', () => {
  it('forwards className, children, and DOM props', () => {
    render(
      <ControlSlot className="text-muted-foreground" data-testid="icon-slot">
        <span>icon</span>
      </ControlSlot>
    )

    const slot = screen.getByTestId('icon-slot')
    expect(slot).toHaveAttribute('data-slot', 'control-slot')
    expect(slot).toHaveClass('inline-flex', 'h-[1lh]', 'shrink-0', 'items-center', 'text-muted-foreground')
    expect(slot).toHaveTextContent('icon')
  })
})
