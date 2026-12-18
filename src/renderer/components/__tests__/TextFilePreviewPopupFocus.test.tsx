// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PopupHost } from '@renderer/components/PopupHost'
import TextFilePreviewPopup from '@renderer/components/TextFilePreviewPopup'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'

vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())

afterEach(() => {
  act(() => {
    for (const entry of [...popupService.getSnapshot()]) popupService.settle(entry.instanceId, undefined)
  })
  cleanup()
  vi.clearAllMocks()
})

describe('TextFilePreviewPopup focus (fix/26145)', () => {
  it('makes file content keyboard-focusable and returns focus to the opener on close', async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button" data-testid="opener">
          Attachment card
        </button>
        <PopupHost />
      </>
    )

    const opener = screen.getByTestId('opener')
    opener.focus()
    expect(opener).toHaveFocus()

    let result!: Promise<void>
    act(() => {
      result = TextFilePreviewPopup.show('hello\nworld', 'notes.txt')
    })

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toBeInTheDocument()

    // Plain-text content is now a Tab stop so keyboard users can scroll it.
    const content = screen.getByRole('document', { name: 'notes.txt' })
    expect(content).toHaveAttribute('tabindex', '0')

    content.focus()
    expect(content).toHaveFocus()

    // Escape closes the Dialog (Radix) which settles the popup.
    await user.keyboard('{Escape}')
    await result
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, POPUP_EXIT_MS))
    })

    await waitFor(() => expect(opener).toHaveFocus())
    expect(document.activeElement).not.toBe(document.body)
  })

  it('returns focus to the explicitly passed opener, not the element focused at show time', async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button" data-testid="card">
          Attachment card
        </button>
        <button type="button" data-testid="other">
          Open
        </button>
        <PopupHost />
      </>
    )

    // Focus has already moved to the adjacent button by the time the async
    // file read and lazy import finish: the threading from the initiating
    // click must win over this stale element.
    const card = screen.getByTestId('card')
    const other = screen.getByTestId('other')
    other.focus()
    expect(other).toHaveFocus()

    let result!: Promise<void>
    act(() => {
      result = TextFilePreviewPopup.show('hello\nworld', 'notes.txt', undefined, card)
    })

    await screen.findByRole('dialog')
    expect(card).not.toHaveFocus()

    // Escape closes the Dialog (Radix) which settles the popup.
    await user.keyboard('{Escape}')
    await result
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, POPUP_EXIT_MS))
    })

    await waitFor(() => expect(card).toHaveFocus())
    expect(document.activeElement).not.toBe(document.body)
  })
})
