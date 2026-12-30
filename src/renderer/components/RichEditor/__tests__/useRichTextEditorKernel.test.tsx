// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import type { Editor } from '@tiptap/core'
import { undoDepth } from '@tiptap/pm/history'
import { EditorContent } from '@tiptap/react'
import { StrictMode, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { serializeComposerDocument } from '@renderer/components/composer/composerDraft'
import { createComposerEditorPreset } from '@renderer/components/composer/composerPreset'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'

import { useRichTextEditorKernel } from '../useRichTextEditorKernel'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  vi.advanceTimersByTime(50)
  vi.useRealTimers()
})

function setup(immediatelyRender = true) {
  let current: Editor
  let placeholder = 'Ask anything...'
  function Composer({ placeholder }: { placeholder: string }) {
    const extensions = useMemo(
      () =>
        createComposerEditorPreset({
          placeholder,
          markdownLivePreview: true,
          renderToken: (token) => <span>{token.label}</span>
        }),
      [placeholder]
    )
    const [content, setContent] = useState<ReturnType<Editor['getJSON']>>()
    const editor = useRichTextEditorKernel({
      extensions,
      content,
      immediatelyRender,
      onUpdate: ({ editor }) => setContent(editor.getJSON())
    })
    useEffect(() => {
      if (editor) current = editor
    }, [editor])
    return <EditorContent editor={editor} />
  }
  const tree = (hidden: boolean, present = true, outer = false) => (
    <StrictMode>
      <KeepAliveActivity mode={outer ? 'hidden' : 'visible'}>
        <KeepAliveActivity mode={hidden ? 'hidden' : 'visible'}>
          {present && <Composer placeholder={placeholder} />}
        </KeepAliveActivity>
      </KeepAliveActivity>
    </StrictMode>
  )
  const { rerender, unmount } = render(tree(false))
  return {
    editor: () => current,
    unmount,
    setPlaceholder: (value: string, hidden = false) => {
      placeholder = value
      rerender(tree(hidden))
    },
    show: () => rerender(tree(false)),
    hide: (present = true, outer = false) => {
      rerender(tree(true, present, outer))
      act(() => {
        vi.advanceTimersByTime(50)
      })
    }
  }
}

function placeholderOf(editor: Editor) {
  return editor.view.dom.querySelector('.placeholder')?.getAttribute('data-placeholder')
}

it.each([false, true])('updates streaming and suggestion placeholders without losing undo (hidden %s)', (hidden) => {
  const tab = setup()
  const editor = tab.editor()
  const dom = editor.view.dom
  expect(placeholderOf(editor)).toBe('Ask anything...')
  act(() => {
    editor.commands.insertContent('draft')
    vi.advanceTimersByTime(650)
    editor.commands.clearContent()
  })
  expect(undoDepth(editor.state)).toBe(2)

  if (hidden) tab.hide()
  tab.setPlaceholder('Streaming shortcuts...', hidden)
  if (hidden) tab.show()
  expect(tab.editor()).toBe(editor)
  expect(editor.view.dom).toBe(dom)
  expect(placeholderOf(editor)).toBe('Streaming shortcuts...')

  tab.setPlaceholder('')
  expect(tab.editor()).toBe(editor)
  expect(editor.view.dom).toBe(dom)
  expect(placeholderOf(editor)).toBe('')
  act(() => {
    editor.commands.undo()
  })
  expect(editor.getText()).toBe('draft')
})

it('keeps a mounted reference chip and its undo history when the placeholder changes', async () => {
  const tab = setup()
  const editor = tab.editor()
  await act(async () => {
    editor.commands.insertComposerToken({ id: 'docs', kind: 'reference', label: 'Docs' })
  })
  const chip = screen.getByText('Docs')
  tab.setPlaceholder('Streaming shortcuts...')
  expect(screen.getByText('Docs')).toBe(chip)
  expect(chip.isConnected).toBe(true)
  act(() => {
    editor.commands.undo()
  })
  expect(editor.isEmpty).toBe(true)
  expect(placeholderOf(editor)).toBe('Streaming shortcuts...')
})

it('keeps the committed editor alive until passive effects run', () => {
  const created: Editor[] = []
  let current: Editor | null = null
  function Composer() {
    const editor = useRichTextEditorKernel({
      extensions: createComposerEditorPreset(),
      onCreate: ({ editor }) => {
        created.push(editor)
      }
    })
    useEffect(() => {
      current = editor
    }, [editor])
    return <EditorContent editor={editor} />
  }
  function SlowSibling() {
    useLayoutEffect(() => {
      vi.advanceTimersByTime(5)
    }, [])
    return null
  }

  render(
    <>
      <Composer />
      <SlowSibling />
    </>
  )
  act(() => {
    vi.advanceTimersByTime(5)
  })
  expect({ creates: created.length, destroyed: created[0]?.isDestroyed, sameEditor: current === created[0] }).toEqual({
    creates: 1,
    destroyed: false,
    sameEditor: true
  })
})

it('preserves separate undo groups, redo and new edits across repeated tab switches', () => {
  const tab = setup()
  const original = tab.editor()
  act(() => {
    original.commands.insertContent('first')
    vi.advanceTimersByTime(650)
    original.commands.insertContent(' second')
    original.commands.undo()
  })
  expect(original.getText()).toBe('first')
  act(() => {
    original.commands.insertContent(' second')
  })
  for (let i = 0; i < 2; i++) {
    tab.hide()
    tab.show()
    const editor = tab.editor()
    expect(editor.getText()).toBe('first second')
    const depth = undoDepth(editor.state)
    act(() => {
      expect({ depth, undo: editor.commands.undo() }).toEqual({ depth: 2, undo: true })
    })
    expect(editor.getText()).toBe('first')
    expect(editor).toBe(original)
    expect(editor.view.dom.isConnected).toBe(true)
    act(() => {
      editor.commands.redo()
    })
    expect(editor.getText()).toBe('first second')
  }
  act(() => {
    vi.advanceTimersByTime(650)
    original.commands.insertContent(' third')
  })
  expect(original.getText()).toBe('first second third')
  act(() => {
    original.commands.undo()
  })
  expect(original.getText()).toBe('first second')
})

it('remounts a reference chip with live preview and keeps its draft through undo', async () => {
  const tab = setup()
  await act(async () => {
    tab.editor().commands.insertComposerToken({ id: 'docs', kind: 'reference', label: 'Docs' })
  })
  const initial = serializeComposerDocument(tab.editor())
  expect(initial.tokens).toHaveLength(1)
  act(() => {
    vi.advanceTimersByTime(650)
    tab.editor().commands.insertContent('**bold**')
  })
  const draft = serializeComposerDocument(tab.editor())
  tab.hide()
  tab.show()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20)
  })
  expect(screen.getByText('Docs').isConnected).toBe(true)
  expect(serializeComposerDocument(tab.editor())).toEqual(draft)
  act(() => {
    tab.editor().commands.undo()
  })
  expect(serializeComposerDocument(tab.editor())).toEqual(initial)
})

it.each([true, false])('destroys a visible editor after StrictMode remount (immediate %s)', (immediate) => {
  const tab = setup(immediate)
  act(() => {
    vi.advanceTimersByTime(50)
  })
  expect(tab.editor().isDestroyed).toBe(false)
  tab.unmount()
  vi.advanceTimersByTime(1)
  expect(tab.editor().isDestroyed).toBe(true)
})

it('releases a hidden editor immediately on closing the outer tab', () => {
  const tab = setup()
  tab.hide()
  tab.hide(true, true)
  expect(tab.editor().isDestroyed).toBe(false)
  tab.unmount()
  expect(tab.editor().isDestroyed).toBe(true)
})

it('releases an editor removed while hidden on reveal', () => {
  const tab = setup()
  const editor = tab.editor()
  tab.hide()
  tab.hide(false)
  expect(editor.isDestroyed).toBe(false)
  tab.show()
  expect(editor.isDestroyed).toBe(true)
})
