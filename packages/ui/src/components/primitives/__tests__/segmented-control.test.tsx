// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { SegmentedControl } from '../segmented-control'

const options = [
  { value: 'app', label: 'App' },
  { value: 'window', label: 'Window' },
  { value: 'disabled', label: 'Disabled', disabled: true }
] as const

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('SegmentedControl', () => {
  it('keeps controlled selection until the value prop changes', () => {
    const onValueChange = vi.fn()

    render(<SegmentedControl value="app" options={options} onValueChange={onValueChange} />)

    fireEvent.click(screen.getByRole('radio', { name: 'Window' }))

    expect(onValueChange).toHaveBeenCalledWith('window')
    expect(screen.getByRole('radio', { name: 'App' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Window' })).toHaveAttribute('aria-checked', 'false')
  })

  it('does not emit changes for disabled options', () => {
    const onValueChange = vi.fn()

    render(<SegmentedControl defaultValue="app" options={options} onValueChange={onValueChange} />)

    fireEvent.click(screen.getByRole('radio', { name: 'Disabled' }))

    expect(onValueChange).not.toHaveBeenCalled()
    expect(screen.getByRole('radio', { name: 'App' })).toHaveAttribute('aria-checked', 'true')
  })

  it('names the radiogroup from the caller and each option from its visible label', () => {
    render(<SegmentedControl aria-label="Preview mode" value="app" options={options} />)

    expect(screen.getByRole('radiogroup', { name: 'Preview mode' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'App' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Window' })).toHaveAttribute('aria-checked', 'false')
  })

  it('supports horizontal arrow key navigation via Radix RadioGroup', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn()

    render(<SegmentedControl defaultValue="app" options={options} onValueChange={onValueChange} />)

    await user.tab()
    expect(screen.getByRole('radio', { name: 'App' })).toHaveFocus()
    await user.keyboard('{ArrowRight} ')

    expect(screen.getByRole('radio', { name: 'Window' })).toHaveFocus()
    expect(onValueChange).toHaveBeenCalledWith('window')
    expect(screen.getByRole('radio', { name: 'Window' })).toHaveAttribute('aria-checked', 'true')
  })

  it('slides a persistent indicator horizontally and preserves transitions across same-value re-renders', () => {
    const onValueChange = vi.fn()
    const { rerender } = render(
      <SegmentedControl value="app" options={options.map((o) => ({ ...o }))} onValueChange={onValueChange} />
    )

    const root = screen.getByRole('radiogroup')
    const indicator = root.querySelector<HTMLElement>('[data-slot="segmented-control-indicator"]')
    expect(indicator).not.toBeNull()
    const initialTransform = indicator!.style.transform
    expect(initialTransform).toMatch(/^translateX\(/)

    rerender(<SegmentedControl value="window" options={options.map((o) => ({ ...o }))} onValueChange={onValueChange} />)

    expect(root.querySelector('[data-slot="segmented-control-indicator"]')).toBe(indicator)
    expect(indicator).toHaveClass('transition-[transform,width]')
    expect(indicator).not.toHaveClass('transition-none')
    expect(indicator!.style.transform).not.toBe(initialTransform)

    rerender(<SegmentedControl value="window" options={options.map((o) => ({ ...o }))} onValueChange={onValueChange} />)

    expect(indicator).toHaveClass('transition-[transform,width]')
    expect(indicator).not.toHaveClass('transition-none')
  })
})
