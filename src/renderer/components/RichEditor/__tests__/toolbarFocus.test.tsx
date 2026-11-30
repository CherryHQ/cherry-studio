import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TiptapEditorHTMLElement } from '@tiptap/core'
import { t } from 'i18next'
import type { RefObject } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { findElementByLine } from '../helpers/jumpToLine'
import type { RichEditorRef } from '../types'

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: 'one-light' })
}))

import RichEditor from '../RichEditor'

describe('RichEditor toolbar focus', () => {
  it('resolves a YAML source-line hit to the visible property controls', async () => {
    render(<RichEditor initialContent={'---\nstatus: draft\n---\n\nBody'} autoFocus={false} ariaLabel="Body" />)
    const value = await screen.findByRole('button', { name: 'draft' })
    const { editor } = screen.getByLabelText<TiptapEditorHTMLElement>('Body')
    expect.assert(editor)
    expect(findElementByLine(editor, 2, 'status: draft')).toContainElement(value)
    expect(findElementByLine(editor, 5, 'Body')).toHaveTextContent('Body')
  })

  it('tabs through front matter before the body and reverses the same path', async () => {
    const user = userEvent.setup()
    render(<RichEditor initialContent={'---\nstatus: draft\n---\n\nBody'} autoFocus={false} ariaLabel="Body" />)
    const add = await screen.findByRole('button', { name: t('richEditor.frontMatter.addProperty') })
    const body = screen.getByLabelText('Body')

    act(() => add.focus())
    await user.tab()
    expect(body).toHaveFocus()
    await user.tab({ shift: true })
    expect(add).toHaveFocus()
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
