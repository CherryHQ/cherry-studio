import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import type { RefObject } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { RichEditorRef } from '../types'

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: 'one-light' })
}))

import RichEditor from '../RichEditor'

describe('RichEditor toolbar focus', () => {
  it('uses one Tab stop for formatting and skips disabled commands during arrow navigation', async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button">Before editor</button>
        <RichEditor autoFocus={false} ariaLabel="Content" enableImageInsertion={false} />
      </>
    )
    const before = screen.getByRole('button', { name: 'Before editor' })
    const toolbar = screen.getByRole('toolbar', { name: t('richEditor.toolbar.label') })
    const bold = within(toolbar).getByRole('button', { name: t('richEditor.toolbar.bold') })
    const italic = within(toolbar).getByRole('button', { name: t('richEditor.toolbar.italic') })
    const link = within(toolbar).getByRole('button', { name: t('richEditor.toolbar.link') })

    await user.click(before)
    await user.tab()
    expect(bold).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(italic).toHaveFocus())
    await user.keyboard('{End}')
    await waitFor(() => expect(link).toHaveFocus())
    await user.tab()
    expect(screen.getByLabelText('Content')).toHaveFocus()
    await user.tab({ shift: true })
    expect(link).toHaveFocus()
    await user.tab({ shift: true })
    expect(before).toHaveFocus()
  })

  it('keeps focus and emits markdown when bold is pressed', () => {
    const editorRef: RefObject<RichEditorRef | null> = { current: null }
    const changes: string[] = []
    const { container } = render(
      <RichEditor
        ref={editorRef}
        initialContent="hello world"
        autoFocus={false}
        ariaLabel="Content"
        onMarkdownChange={(markdown) => changes.push(markdown)}
      />
    )
    const editingSurface = container.querySelector<HTMLElement>('[contenteditable="true"]')!
    const boldButton = screen.getByRole('button', { name: t('richEditor.toolbar.bold') })

    act(() => editingSurface.focus())
    act(() => editorRef.current?.executeCommand('setTextSelection', { from: 1, to: 6 }))
    expect(editingSurface).toHaveFocus()

    // jsdom does not move focus on mousedown; browsers focus the button unless the press is prevented.
    const moveFocus = (event: MouseEvent) => {
      if (!event.defaultPrevented && event.target instanceof HTMLElement) event.target.focus()
    }
    document.addEventListener('mousedown', moveFocus)
    try {
      fireEvent.mouseDown(boldButton)
      fireEvent.click(boldButton)
    } finally {
      document.removeEventListener('mousedown', moveFocus)
    }

    expect(changes).toContain('**hello** world')
    expect(editingSurface).toHaveFocus()
  })
})
