import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Editor } from '@tiptap/core'
import { CellSelection, TableMap } from '@tiptap/pm/tables'
import i18n from 'i18next'
import { Activity } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'

import type { RichEditorRef } from '../types'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: 'one-light' })
}))

import RichEditor from '../RichEditor'

beforeAll(async () => {
  await i18n.changeLanguage('en-us')
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => new DOMRect()
})

afterEach(async () => {
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 20))
})

const tableMarkdown = '| H1 | H2 | H3 |\n| --- | --- | --- |\n| R1C1 | R1C2 | R1C3 |\n| R2C1 | R2C2 | R2C3 |'

function getTableEditor() {
  return screen.getByLabelText<HTMLElement & { editor: Editor }>('Table editor').editor
}

async function openTableMenu(
  user: ReturnType<typeof userEvent.setup>,
  editor: Editor,
  axis: 'row' | 'column',
  index: number
) {
  const { doc, tr } = editor.state
  const map = TableMap.get(doc.child(0))
  const row = axis === 'row'
  const first = row ? index * map.width : index
  const last = row ? first + map.width - 1 : first + (map.height - 1) * map.width
  // The fixtures start with the table, so its content starts at position 1.
  act(() => editor.view.dispatch(tr.setSelection(CellSelection.create(doc, 1 + map.map[first], 1 + map.map[last]))))

  // TableView reveals its handle on the animation frame after selection changes.
  const handle = await waitFor(() => {
    const element = editor.view.dom.querySelector<HTMLElement>(`.${axis}-action-trigger`)
    expect(element).toBeVisible()
    return element!
  })
  await user.click(handle)
  return within(await screen.findByRole('menu'))
}

function tableCells(editor: Editor) {
  return editor.state.doc.child(0).children.map((row) => row.children.map((cell) => cell.textContent))
}

describe('RichEditor table action menus', () => {
  it('changes the intended rows and columns after the editor instance is replaced', async () => {
    const user = userEvent.setup()
    const onMarkdownChange = vi.fn<(markdown: string) => void>()
    const view = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <RichEditor
          ariaLabel="Table editor"
          initialContent={tableMarkdown}
          autoFocus={false}
          onMarkdownChange={onMarkdownChange}
        />
      </Activity>
    )
    const { rerender } = render(view('visible'))
    const firstEditor = getTableEditor()
    expect(firstEditor.isDestroyed).toBe(false)
    rerender(view('hidden'))
    await waitFor(() => expect(firstEditor.isDestroyed).toBe(true))

    rerender(view('visible'))
    const editor = await waitFor(() => {
      const secondEditor = getTableEditor()
      expect(secondEditor).not.toBe(firstEditor)
      expect(secondEditor.isDestroyed).toBe(false)
      return secondEditor
    })

    const selectAction = async (axis: 'row' | 'column', index: number, name: string) => {
      const menu = await openTableMenu(user, editor, axis, index)
      onMarkdownChange.mockClear()
      await user.click(menu.getByRole('menuitem', { name }))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(onMarkdownChange.mock.lastCall?.[0]).toBe(editor.getMarkdown())
    }
    const header = ['H1', 'H2', 'H3']
    const firstRow = ['R1C1', 'R1C2', 'R1C3']
    const lastRow = ['R2C1', 'R2C2', 'R2C3']
    const emptyRow = ['', '', '']

    await selectAction('row', 1, 'Insert Above')
    expect(tableCells(editor)).toEqual([header, emptyRow, firstRow, lastRow])
    await selectAction('row', 2, 'Insert Below')
    expect(tableCells(editor)).toEqual([header, emptyRow, firstRow, emptyRow, lastRow])
    await selectAction('row', 2, 'Delete rows')
    expect(tableCells(editor)).toEqual([header, emptyRow, emptyRow, lastRow])

    await selectAction('column', 1, 'Insert Before')
    expect(tableCells(editor)).toEqual([
      ['H1', '', 'H2', 'H3'],
      ['', '', '', ''],
      ['', '', '', ''],
      ['R2C1', '', 'R2C2', 'R2C3']
    ])
    await selectAction('column', 2, 'Insert After')
    expect(tableCells(editor)).toEqual([
      ['H1', '', 'H2', '', 'H3'],
      ['', '', '', '', ''],
      ['', '', '', '', ''],
      ['R2C1', '', 'R2C2', '', 'R2C3']
    ])
    await selectAction('column', 2, 'Delete columns')
    expect(tableCells(editor)).toEqual([
      ['H1', '', '', 'H3'],
      ['', '', '', ''],
      ['', '', '', ''],
      ['R2C1', '', '', 'R2C3']
    ])
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('reports that the only row cannot be deleted and preserves the document', async () => {
    const user = userEvent.setup()
    render(
      <RichEditor
        ariaLabel="Table editor"
        initialContent={'| A1 | A2 | A3 |\n| --- | --- | --- |\n\nAfter table'}
        autoFocus={false}
      />
    )
    const editor = getTableEditor()
    const before = editor.state.doc.toJSON()

    const menu = await openTableMenu(user, editor, 'row', 0)
    await user.click(menu.getByRole('menuitem', { name: 'Delete rows' }))

    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(editor.state.doc.toJSON()).toEqual(before)
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(i18n.t('common.error'))
  })

  it("reports an error if the menu's editor is destroyed before activation", async () => {
    const user = userEvent.setup()
    render(<RichEditor ariaLabel="Table editor" initialContent={tableMarkdown} autoFocus={false} />)
    const editor = getTableEditor()
    const menu = await openTableMenu(user, editor, 'row', 1)
    act(() => editor.destroy())
    const chain = vi.spyOn(editor, 'chain')

    await user.click(menu.getByRole('menuitem', { name: 'Insert Below' }))

    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(chain).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(i18n.t('common.error'))
  })
})

describe('RichEditor accessibility', () => {
  it('restores an editable document after the containing tab hides and resumes', async () => {
    const view = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <RichEditor initialContent="retained document" autoFocus={false} />
      </Activity>
    )
    const { container, rerender } = render(view('visible'))
    await waitFor(() =>
      expect(container.querySelector('[contenteditable="true"]')).toHaveTextContent('retained document')
    )
    rerender(view('hidden'))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    rerender(view('visible'))
    await waitFor(() =>
      expect(container.querySelector('[contenteditable="true"]')).toHaveTextContent('retained document')
    )
  })

  it('keeps the toolbar from shrinking inside the editor column when the note body grows', () => {
    const { getByTestId } = render(
      <RichEditor initialContent={'long note body\n\n'.repeat(200)} autoFocus={false} showToolbar />
    )
    const toolbar = getByTestId('rich-editor-toolbar')
    expect(toolbar).toHaveClass('ToolbarWrapper')

    // jsdom does no layout and ignores @layer when computing styles, so read the rule from the injected
    // stylesheet: a toolbar that may shrink is clipped away by a growing note body in the flex column.
    const css = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules).map((rule) => rule.cssText))
      .join('\n')
    expect(css).toMatch(/\.ToolbarWrapper\s*\{[^}]*flex-shrink:\s*0/)
  })

  // Asserted on the attribute rather than through `getByRole('textbox', { name })`: ProseMirror
  // leaves the contenteditable without an explicit `role`, and giving every editor in the app one
  // changes how assistive tech navigates rich content — a separate decision from naming this one.
  it('names the editing surface for callers with no visible label', () => {
    const { container } = render(<RichEditor initialContent="" autoFocus={false} ariaLabel="Content" />)

    expect(container.querySelector('[contenteditable="true"]')).toHaveAttribute('aria-label', 'Content')
  })

  it('reads the live selection and exposes the current draft immediately after edits', async () => {
    const editorRef: { current: RichEditorRef | null } = { current: null }
    render(<RichEditor ref={editorRef} initialContent="alpha beta" autoFocus={false} />)
    await waitFor(() => expect(editorRef.current?.getMarkdown()).toBe('alpha beta'))

    act(() => editorRef.current?.executeCommand('setTextSelection', { from: 7, to: 11 }))
    expect(editorRef.current?.getSelection()).toEqual({ from: 7, to: 11, text: 'beta' })

    act(() => {
      editorRef.current?.insertText('fresh')
      expect(editorRef.current?.getMarkdown()).toBe('alpha fresh')
    })
    expect(editorRef.current?.getSelection()).toEqual({ from: 12, to: 12, text: '' })
  })
})

describe('RichEditor silent Markdown synchronization', () => {
  it.each([false, true])(
    'loads changed and empty Markdown silently (focused: %s), then reports typing',
    async (focused) => {
      const editorRef: { current: RichEditorRef | null } = { current: null }
      const onChange = vi.fn()
      const onHtmlChange = vi.fn()
      const onContentChange = vi.fn()
      const user = userEvent.setup()
      const { getByLabelText } = render(
        <RichEditor
          ref={editorRef}
          initialContent="original"
          autoFocus={false}
          ariaLabel="Content"
          onMarkdownChange={onChange}
          onHtmlChange={onHtmlChange}
          onContentChange={onContentChange}
        />
      )
      await waitFor(() => expect(editorRef.current?.getMarkdown()).toBe('original'))
      const surface = getByLabelText('Content')
      if (focused) act(() => surface.focus())
      expect(document.activeElement === surface).toBe(focused)
      onChange.mockClear()
      onHtmlChange.mockClear()
      onContentChange.mockClear()

      act(() => editorRef.current?.setMarkdown('# A #'))
      expect(editorRef.current?.getMarkdown()).not.toBe('')
      expect(editorRef.current?.getMarkdown()).toContain('A')
      expect(surface.querySelector('h1')?.textContent).toBe('A')
      expect(surface.textContent).toBe('A')
      expect(onChange.mock.calls).toEqual([])
      expect(onHtmlChange.mock.calls).toEqual([])
      expect(onContentChange.mock.calls).toEqual([])

      act(() => editorRef.current?.setMarkdown(''))
      expect(editorRef.current?.getMarkdown()).toBe('')
      expect(surface.textContent).toBe('')
      expect(onChange.mock.calls).toEqual([])
      expect(onHtmlChange.mock.calls).toEqual([])
      expect(onContentChange.mock.calls).toEqual([])

      act(() => surface.focus())
      // jsdom has no Range layout; ProseMirror reads it when scrolling typed text into view.
      const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
      const originalBounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
      Object.defineProperties(Range.prototype, {
        getClientRects: { configurable: true, value: () => [] },
        getBoundingClientRect: { configurable: true, value: () => new DOMRect() }
      })
      try {
        await user.type(surface, 'typed', { skipClick: true })
      } finally {
        if (originalRects) Object.defineProperty(Range.prototype, 'getClientRects', originalRects)
        else Reflect.deleteProperty(Range.prototype, 'getClientRects')
        if (originalBounds) Object.defineProperty(Range.prototype, 'getBoundingClientRect', originalBounds)
        else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
      }
      expect(editorRef.current?.getMarkdown()).toBe('typed')
      expect(onChange.mock.calls.at(-1)).toEqual(['typed'])
      expect(onContentChange.mock.calls.at(-1)).toEqual(['typed'])
      expect(onHtmlChange.mock.calls.at(-1)).toEqual(['<p>typed</p>'])
    }
  )
})
