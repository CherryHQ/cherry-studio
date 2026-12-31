import { Editor } from '@tiptap/core'
import { afterEach, describe, expect, it } from 'vitest'

import { serializeComposerDocument } from '../composerDraft'
import { createComposerInputAdapter } from '../composerInputAdapter'
import { createComposerEditorPreset } from '../composerPreset'

describe('composer dictation preview', () => {
  let editor: Editor | undefined

  afterEach(() => {
    editor?.destroy()
    editor = undefined
  })

  function createEditor(text = '') {
    editor = new Editor({ extensions: createComposerEditorPreset({ placeholder: 'Ask anything' }), content: '' })
    const adapter = createComposerInputAdapter(editor)
    if (text) adapter.insertText(text, { tokenizeVariables: false })
    return { editor, adapter }
  }

  const preview = (current: Editor) => current.view.dom.querySelector('.composer-dictation-preview')

  it('draws the transcript at the caret without making it part of the draft', () => {
    const { editor, adapter } = createEditor('Hello world')
    editor.commands.setTextSelection(7)

    expect(adapter.setDictationPreview!({ text: '你好世界', provisionalStart: 2 })).toBe(true)

    const shown = preview(editor)
    expect(shown?.textContent).toBe('你好世界')
    expect(shown?.querySelector('.text-muted-foreground')?.textContent).toBe('世界')
    expect(shown?.previousSibling?.textContent).toBe('Hello ')
    expect(shown?.nextSibling?.textContent).toBe('world')
    expect(serializeComposerDocument(editor).text).toBe('Hello world')
    expect(editor.state.selection.from).toBe(7)
    expect(editor.can().undo()).toBe(true)
    editor.commands.undo()
    expect(serializeComposerDocument(editor).text).toBe('')
  })

  it('replaces the previous revision instead of appending to it', () => {
    const { editor, adapter } = createEditor()

    adapter.setDictationPreview!({ text: 'ni hao', provisionalStart: 0 })
    adapter.setDictationPreview!({ text: '你好', provisionalStart: 2 })

    expect(editor.view.dom.querySelectorAll('.composer-dictation-preview')).toHaveLength(1)
    expect(preview(editor)?.textContent).toBe('你好')
    expect(editor.can().undo()).toBe(false)
  })

  it('keeps text typed during dictation and commits the final transcript once at the caret', () => {
    const { editor, adapter } = createEditor('Hello world')
    editor.commands.setTextSelection(7)
    adapter.setDictationPreview!({ text: 'brave', provisionalStart: 0 })

    adapter.insertText('big ', { tokenizeVariables: false })
    expect(preview(editor)?.previousSibling?.textContent).toBe('Hello big ')

    expect(adapter.setDictationPreview!(null)).toBe(true)
    expect(preview(editor)).toBeNull()
    expect(adapter.replaceRange!(adapter.captureReplaceRange!()!, 'brave new')).toBe(true)
    expect(serializeComposerDocument(editor).text).toBe('Hello big brave newworld')
  })

  it('hides the empty-input placeholder while a transcript is shown', () => {
    const { editor, adapter } = createEditor()
    const placeholder = () => editor.view.dom.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')
    expect(placeholder()).toBe('Ask anything')

    adapter.setDictationPreview!({ text: 'hello', provisionalStart: 0 })
    expect(placeholder()).toBe('')

    adapter.setDictationPreview!(null)
    expect(placeholder()).toBe('Ask anything')
  })

  it('declines to show a transcript in a read-only editor', () => {
    const { editor, adapter } = createEditor('Locked')
    editor.setEditable(false)

    expect(adapter.setDictationPreview!({ text: 'hello', provisionalStart: 0 })).toBe(false)
    expect(preview(editor)).toBeNull()
  })
})
