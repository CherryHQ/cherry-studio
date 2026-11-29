import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: 'one-light' })
}))

import RichEditor from '../RichEditor'

const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const originalBounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
beforeEach(() => {
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() }
  })
})
afterEach(() => {
  cleanup()
  if (originalRects) Object.defineProperty(Range.prototype, 'getClientRects', originalRects)
  else Reflect.deleteProperty(Range.prototype, 'getClientRects')
  if (originalBounds) Object.defineProperty(Range.prototype, 'getBoundingClientRect', originalBounds)
  else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
})

const renderEditor = async () => {
  const utils = render(<RichEditor autoFocus={false} />)
  await waitFor(() => expect(screen.getByTestId('rich-editor-toolbar')).toBeInTheDocument())
  return utils
}

const toolbarButtons = () => {
  const toolbar = screen.getByTestId('rich-editor-toolbar')
  return Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'))
}

const pressOnFocused = (init: KeyboardEventInit) => {
  const target = document.activeElement
  if (!target) throw new Error('no focused element')
  return fireEvent.keyDown(target, init)
}

const enabledToolbarButtons = () => toolbarButtons().filter((button) => !button.disabled)

describe('RichEditor toolbar keyboard interaction', () => {
  it('exposes the toolbar role, an accessible name, and a single Tab stop', async () => {
    await renderEditor()
    const toolbar = screen.getByRole('toolbar')
    expect(toolbar).toBeInTheDocument()
    // the toolbar has an accessible name in the active locale
    expect(toolbar.getAttribute('aria-label')).toBeTruthy()

    const enabled = enabledToolbarButtons()
    expect(enabled.length).toBeGreaterThan(4)
    // exactly one button is in the Tab sequence, and it is the first enabled one
    expect(enabled[0]).toHaveAttribute('tabindex', '0')
    enabled.slice(1).forEach((button) => expect(button).toHaveAttribute('tabindex', '-1'))
  })

  it('moves focus between buttons with the arrow keys and wraps at both ends', async () => {
    await renderEditor()
    const toolbar = screen.getByRole('toolbar')
    const enabled = enabledToolbarButtons()

    enabled[0].focus()
    pressOnFocused({ key: 'ArrowRight' })
    expect(document.activeElement).toBe(enabled[1])
    expect(enabled[0]).toHaveAttribute('tabindex', '-1')
    expect(enabled[1]).toHaveAttribute('tabindex', '0')

    pressOnFocused({ key: 'ArrowLeft' })
    expect(document.activeElement).toBe(enabled[0])

    pressOnFocused({ key: 'ArrowLeft' })
    // wraps to the last enabled button
    expect(document.activeElement).toBe(enabled[enabled.length - 1])

    pressOnFocused({ key: 'ArrowRight' })
    // wraps back to the first enabled button
    expect(document.activeElement).toBe(enabled[0])
  })

  it('supports Home and End, and skips disabled buttons', async () => {
    await renderEditor()
    const toolbar = screen.getByRole('toolbar')
    const all = toolbarButtons()
    const enabled = enabledToolbarButtons()

    // undo/redo start disabled and must never receive focus or the Tab stop
    const disabled = all.filter((button) => button.disabled)
    disabled.forEach((button) => expect(button).toHaveAttribute('tabindex', '-1'))

    enabled[0].focus()
    pressOnFocused({ key: 'End' })
    expect(document.activeElement).toBe(enabled[enabled.length - 1])
    expect(enabled[enabled.length - 1].disabled).toBe(false)

    pressOnFocused({ key: 'Home' })
    expect(document.activeElement).toBe(enabled[0])
  })

  it('moves the roving Tab stop to a button when it is clicked', async () => {
    await renderEditor()
    const enabled = enabledToolbarButtons()
    const target = enabled[2]

    fireEvent.mouseDown(target)
    fireEvent.click(target)

    expect(target).toHaveAttribute('tabindex', '0')
    enabled.filter((button) => button !== target).forEach((button) => expect(button).toHaveAttribute('tabindex', '-1'))
  })

  it('leaves arrow keys alone when they come from the math formula textarea', async () => {
    await renderEditor()
    act(() => {
      window.dispatchEvent(
        new CustomEvent('openMathDialog', {
          detail: { defaultValue: 'x^2', position: { x: 0, y: 0, top: 0 }, onSubmit: vi.fn(), onCancel: vi.fn() }
        })
      )
    })
    const textarea = await waitFor(() => {
      const el = document.querySelector('textarea')
      expect(el).not.toBeNull()
      return el as HTMLTextAreaElement
    })
    textarea.focus()
    const enabled = enabledToolbarButtons()

    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      const notCanceled = fireEvent.keyDown(textarea, { key })
      // the event stays uncanceled so the caret moves, and focus stays in the textarea
      expect(notCanceled).toBe(true)
      expect(document.activeElement).toBe(textarea)
    }
    expect(enabled[0]).toHaveAttribute('tabindex', '0')
  })
})
