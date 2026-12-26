import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type RefObject, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { CodeEditorHandles } from '@cherrystudio/ui'
import type { RichEditorRef } from '@renderer/components/RichEditor/types'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: () => [false, vi.fn()]
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCmTheme: 'light', activeCodeTheme: 'one-light' }),
  useCmTheme: () => 'light'
}))

vi.mock('@renderer/hooks/useNotesSettings', () => ({
  useNotesSettings: () => ({
    settings: {
      defaultViewMode: 'edit',
      defaultEditMode: 'preview'
    }
  })
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key })
}))

import { getCommand } from '@renderer/components/RichEditor/command'

import NotesEditor from '../NotesEditor'

Range.prototype.getClientRects = () => [] as unknown as DOMRectList
Range.prototype.getBoundingClientRect = () => new DOMRect()
Object.defineProperty(CSS, 'highlights', {
  configurable: true,
  value: new Map()
})

describe('NotesEditor RichEditor integration', () => {
  it('keeps command filtering local while preserving toolbar transactions', async () => {
    const editorRef: RefObject<RichEditorRef | null> = { current: null }
    const initialContent = '12345678901234567890'
    const TestEditor = () => {
      const [content, setContent] = useState(initialContent)

      return (
        <NotesEditor
          activeNodeId="/notes/example.md"
          currentContent={content}
          tokenCount={content.length}
          editorRef={editorRef}
          codeEditorRef={{ current: null }}
          onMarkdownChange={setContent}
        />
      )
    }
    const { container } = render(<TestEditor />)

    // NotesEditor lazy-loads RichEditor; the real module is heavy enough to exceed the 1s default.
    await waitFor(() => expect(editorRef.current).not.toBeNull(), { timeout: 10_000 })
    expect(screen.getByText('notes.characters: 20')).toBeInTheDocument()
    expect(screen.queryByTestId('toolbar-image')).not.toBeInTheDocument()
    expect(screen.queryByTestId('toolbar-inlineMath')).not.toBeInTheDocument()
    expect(screen.getByTestId('toolbar-blockMath')).toBeInTheDocument()
    expect(getCommand('image')).toBeDefined()
    expect(getCommand('inlineMath')).toBeDefined()

    const contentEditable = container.querySelector<HTMLElement>('[contenteditable="true"]')
    expect(contentEditable).not.toBeNull()
    fireEvent.focus(contentEditable!)

    act(() => editorRef.current?.insertText('x'))
    await waitFor(() => expect(screen.getByText('notes.characters: 21')).toBeInTheDocument())

    const undoButton = screen.getByTestId('toolbar-undo')
    await waitFor(() => expect(undoButton).toBeEnabled())
    fireEvent.blur(contentEditable!)
    fireEvent.click(undoButton)
    await waitFor(() => expect(screen.getByText('notes.characters: 20')).toBeInTheDocument())

    const redoButton = screen.getByTestId('toolbar-redo')
    await waitFor(() => expect(redoButton).toBeEnabled())
    fireEvent.click(redoButton)
    await waitFor(() => expect(screen.getByText('notes.characters: 21')).toBeInTheDocument())

    await waitFor(() => expect(undoButton).toBeEnabled())
    fireEvent.click(undoButton)
    await waitFor(() => expect(screen.getByText('notes.characters: 20')).toBeInTheDocument())
  })

  it.each(['preview', 'source'] as const)('inserts an editable local timestamp in %s mode', async (mode) => {
    const user = userEvent.setup()
    const editorRef: RefObject<RichEditorRef | null> = { current: null }
    const codeEditorRef: RefObject<CodeEditorHandles | null> = { current: null }
    const initialContent = 'Event: '
    let saved = initialContent
    function TestEditor() {
      const [content, setContent] = useState(initialContent)
      return (
        <NotesEditor
          activeNodeId="/notes/date.md"
          currentContent={content}
          tokenCount={content.length}
          editorRef={editorRef}
          codeEditorRef={codeEditorRef}
          onMarkdownChange={(next) => {
            saved = next
            setContent(next)
          }}
        />
      )
    }
    render(<TestEditor />)
    const action = () => screen.getByRole('button', { name: 'notes.insert_date_time' })
    await waitFor(() => expect(action()).toBeEnabled(), { timeout: 10_000 })
    if (mode === 'source') {
      await user.click(screen.getByRole('combobox'))
      await user.click(screen.getByRole('option', { name: 'notes.settings.editor.edit_mode.source_mode' }))
      await waitFor(() => expect(action()).toBeEnabled(), { timeout: 10_000 })
    } else {
      act(() => {
        editorRef.current?.focus()
        editorRef.current?.executeCommand('setTextSelection', { from: 1, to: 6 })
      })
    }

    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(2026, 11, 3, 9, 7))
      await user.click(action())
    } finally {
      vi.useRealTimers()
    }
    const expected = mode === 'source' ? '2026-12-03 09:07Event:' : '2026-12-03 09:07:'
    await waitFor(() => expect(saved.trimEnd()).toBe(expected))
    if (mode === 'preview') {
      await user.click(screen.getByTestId('toolbar-undo'))
      await waitFor(() => expect(saved.trimEnd()).toBe('Event:'))
      await user.click(screen.getByTestId('toolbar-redo'))
      await waitFor(() => expect(saved.trimEnd()).toBe(expected))
    }

    await user.click(screen.getByRole('combobox'))
    await user.click(screen.getByRole('option', { name: 'notes.settings.editor.view_mode.read_mode' }))
    expect(screen.queryByRole('button', { name: 'notes.insert_date_time' })).toBeNull()
    expect(saved.trimEnd()).toBe(expected)
  })

  it('renders loaded bracket math in preview and read without rewriting, and preserves it on text edits', async () => {
    const user = userEvent.setup()
    const editorRef: RefObject<RichEditorRef | null> = { current: null }
    const initialContent = String.raw`before \[ a^2+b^2=c^2 \] after`
    let externalContent = initialContent
    const TestEditor = () => {
      const [content, setContent] = useState(initialContent)
      return (
        <NotesEditor
          activeNodeId="/notes/math.md"
          currentContent={content}
          tokenCount={content.length}
          editorRef={editorRef}
          codeEditorRef={{ current: null }}
          onMarkdownChange={(next) => {
            externalContent = next
            setContent(next)
          }}
        />
      )
    }
    const { container } = render(<TestEditor />)
    // KaTeX output and its error markers are the rendering contract for loaded formulas.
    const expectFormula = async () => {
      await waitFor(() => expect(container.querySelector('.katex')).not.toBeNull(), { timeout: 10_000 })
      expect(container.querySelector('.katex-error, .inline-math-error, .block-math-error')).toBeNull()
      expect(externalContent).toBe(initialContent)
    }
    await expectFormula()
    await user.click(screen.getByRole('combobox'))
    await user.click(screen.getByRole('option', { name: 'notes.settings.editor.view_mode.read_mode' }))
    await expectFormula()
    expect(container.querySelector('[contenteditable="true"]')).toBeNull()
    await user.click(screen.getByRole('combobox'))
    await user.click(screen.getByRole('option', { name: 'notes.settings.editor.edit_mode.preview_mode' }))
    await expectFormula()
    act(() => {
      editorRef.current?.focus()
      editorRef.current?.replaceRange({ from: 1, to: 8 }, 'edited ')
    })
    await waitFor(() => expect(externalContent).toBe(String.raw`edited \[ a^2+b^2=c^2 \] after`))
  })

  it('renders note-relative images in preview and read without rewriting, and preserves them across edits', async () => {
    const user = userEvent.setup()
    const editorRef: RefObject<RichEditorRef | null> = { current: null }
    const initialContent = [
      '# Export folder note',
      '',
      'Body line before the image.',
      '',
      '![](assets/img-1.png)',
      '',
      'Body line after the image.'
    ].join('\n')
    let externalContent = initialContent
    const TestEditor = () => {
      const [content, setContent] = useState(initialContent)
      return (
        <NotesEditor
          activeNodeId="/notes/QA-relative-image-note.md"
          imageBaseDir="/notes/"
          currentContent={content}
          tokenCount={content.length}
          editorRef={editorRef}
          codeEditorRef={{ current: null }}
          onMarkdownChange={(next) => {
            externalContent = next
            setContent(next)
          }}
        />
      )
    }
    const { container } = render(<TestEditor />)

    const expectResolvedImage = async () => {
      await waitFor(
        () => expect(container.querySelector('img')?.getAttribute('src')).toBe('file:///notes/assets/img-1.png'),
        { timeout: 10_000 }
      )
    }

    await expectResolvedImage()
    expect(externalContent).toBe(initialContent)

    await user.click(screen.getByRole('combobox'))
    await user.click(screen.getByRole('option', { name: 'notes.settings.editor.view_mode.read_mode' }))
    await expectResolvedImage()
    expect(externalContent).toBe(initialContent)

    await user.click(screen.getByRole('combobox'))
    await user.click(screen.getByRole('option', { name: 'notes.settings.editor.edit_mode.preview_mode' }))
    await expectResolvedImage()
    expect(externalContent).toBe(initialContent)

    const endPos = editorRef.current!.getContent().length + 4
    act(() => {
      const surface = container.querySelector<HTMLElement>('[contenteditable="true"]')!
      surface.focus()
      editorRef.current?.executeCommand('setTextSelection', endPos)
      editorRef.current?.executeCommand('splitBlock')
      editorRef.current?.insertText('Edited during acceptance check.')
    })

    await waitFor(() =>
      expect(externalContent).toBe(
        [
          '# Export folder note',
          '',
          'Body line before the image.',
          '',
          '![](assets/img-1.png)',
          '',
          'Body line after the image.',
          '',
          'Edited during acceptance check.'
        ].join('\n')
      )
    )
    expect(container.querySelector('img')?.getAttribute('src')).toBe('file:///notes/assets/img-1.png')
  })
})
