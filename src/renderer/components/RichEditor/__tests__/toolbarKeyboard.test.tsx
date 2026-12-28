import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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
  const utils = render(
    <>
      <button type="button">Before editor</button>
      <RichEditor autoFocus={false} />
    </>
  )
  await waitFor(() => expect(screen.getByTestId('rich-editor-toolbar')).toBeInTheDocument())
  return utils
}

const toolbarButtons = () => {
  const toolbar = screen.getByTestId('rich-editor-toolbar')
  return Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'))
}

const enabledToolbarButtons = () => toolbarButtons().filter((button) => !button.disabled)

// Radix RovingFocusGroup keeps the entry stop on the group until keyboard entry;
// Tab into the toolbar and wait for the first enabled button to take focus.
const tabIntoToolbar = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('button', { name: 'Before editor' }))
  await user.tab()
  await waitFor(() => expect(enabledToolbarButtons()[0]).toHaveFocus())
}

describe('RichEditor toolbar keyboard interaction', () => {
  it('exposes the toolbar role, an accessible name, and a single Tab stop', async () => {
    const user = userEvent.setup()
    await renderEditor()
    const toolbar = screen.getByRole('toolbar')
    expect(toolbar).toBeInTheDocument()
    // the toolbar has an accessible name in the active locale
    expect(toolbar.getAttribute('aria-label')).toBeTruthy()

    const enabled = enabledToolbarButtons()
    expect(enabled.length).toBeGreaterThan(4)

    await tabIntoToolbar(user)
    // after entry, exactly one button is in the Tab sequence, and it is the first enabled one
    expect(enabled[0]).toHaveAttribute('tabindex', '0')
    enabled.slice(1).forEach((button) => expect(button).toHaveAttribute('tabindex', '-1'))
  })

  it('moves focus between buttons with the arrow keys and wraps at both ends', async () => {
    const user = userEvent.setup()
    await renderEditor()
    const enabled = enabledToolbarButtons()
    await tabIntoToolbar(user)

    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(enabled[1]).toHaveFocus())
    expect(enabled[0]).toHaveAttribute('tabindex', '-1')
    expect(enabled[1]).toHaveAttribute('tabindex', '0')

    await user.keyboard('{ArrowLeft}')
    await waitFor(() => expect(enabled[0]).toHaveFocus())

    await user.keyboard('{ArrowLeft}')
    // wraps to the last enabled button
    await waitFor(() => expect(enabled[enabled.length - 1]).toHaveFocus())

    await user.keyboard('{ArrowRight}')
    // wraps back to the first enabled button
    await waitFor(() => expect(enabled[0]).toHaveFocus())
  })

  it('supports Home and End, and skips disabled buttons', async () => {
    const user = userEvent.setup()
    await renderEditor()
    const all = toolbarButtons()
    const enabled = enabledToolbarButtons()

    // undo/redo start disabled and must never receive focus or the Tab stop
    const disabled = all.filter((button) => button.disabled)
    disabled.forEach((button) => expect(button).toHaveAttribute('tabindex', '-1'))

    await tabIntoToolbar(user)
    await user.keyboard('{End}')
    await waitFor(() => expect(enabled[enabled.length - 1]).toHaveFocus())
    expect(enabled[enabled.length - 1].disabled).toBe(false)

    await user.keyboard('{Home}')
    await waitFor(() => expect(enabled[0]).toHaveFocus())
  })

  it('leaves arrow keys alone when they come from the math formula textarea', async () => {
    const user = userEvent.setup()
    await renderEditor()
    const enabled = enabledToolbarButtons()
    await tabIntoToolbar(user)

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

    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      const notCanceled = fireEvent.keyDown(textarea, { key })
      // the event stays uncanceled so the caret moves, and focus stays in the textarea
      expect(notCanceled).toBe(true)
      expect(document.activeElement).toBe(textarea)
    }
    // the toolbar's roving stop is undisturbed
    expect(enabled[0]).toHaveAttribute('tabindex', '0')
  })

  it('moves the roving tab stop to a button that was clicked with the pointer', async () => {
    const user = userEvent.setup()
    await renderEditor()
    const enabled = enabledToolbarButtons()
    await tabIntoToolbar(user)
    expect(enabled[0]).toHaveAttribute('tabindex', '0')

    await user.click(enabled[2])
    await waitFor(() => expect(enabled[2]).toHaveAttribute('tabindex', '0'))
    expect(enabled[0]).toHaveAttribute('tabindex', '-1')
  })

  it('keeps editor focus on a pointer click and re-enters the toolbar on the clicked button', async () => {
    const user = userEvent.setup()
    await renderEditor()
    const enabled = enabledToolbarButtons()
    await tabIntoToolbar(user)

    const editor = document.querySelector<HTMLElement>('.ProseMirror')
    expect(editor).not.toBeNull()
    act(() => editor!.focus())
    expect(editor).toHaveFocus()

    await user.click(enabled[2])
    // mousedown is prevented, so the click must not steal focus from the editor
    expect(editor).toHaveFocus()

    await user.tab({ shift: true })
    await waitFor(() => expect(enabled[2]).toHaveFocus())
  })
})
