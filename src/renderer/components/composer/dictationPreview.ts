import { type Editor, Extension } from '@tiptap/core'
import { type EditorState, Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

export interface ComposerDictationPreviewValue {
  readonly text: string
  /** UTF-16 offset where the still-changing tail of `text` begins. */
  readonly provisionalStart: number
}

const dictationPreviewKey = new PluginKey<ComposerDictationPreviewValue | null>('composerDictationPreview')

export function getComposerDictationPreview(state: EditorState): ComposerDictationPreviewValue | null {
  return dictationPreviewKey.getState(state) ?? null
}

/**
 * Shows or clears the in-progress dictation transcript at the caret. Returns whether the editor is
 * displaying the given preview, so the caller can fall back to another display when it is not.
 */
export function setComposerDictationPreview(editor: Editor, preview: ComposerDictationPreviewValue | null): boolean {
  if (editor.isDestroyed) return false
  const current = getComposerDictationPreview(editor.state)
  if (!preview?.text) {
    if (current) editor.view.dispatch(editor.state.tr.setMeta(dictationPreviewKey, null).setMeta('addToHistory', false))
    return true
  }
  if (!editor.isEditable) return false
  // Redrawing beside the caret would interrupt an input method, so keep what is already shown.
  if (editor.view.composing) return current !== null
  if (current?.text !== preview.text || current.provisionalStart !== preview.provisionalStart) {
    editor.view.dispatch(
      editor.state.tr
        .setMeta(dictationPreviewKey, { text: preview.text, provisionalStart: preview.provisionalStart })
        .setMeta('addToHistory', false)
    )
  }
  return true
}

function renderPreview(preview: ComposerDictationPreviewValue): HTMLElement {
  const element = document.createElement('span')
  element.className = 'composer-dictation-preview whitespace-pre-wrap'
  element.contentEditable = 'false'
  element.setAttribute('aria-hidden', 'true')
  const provisionalStart = Math.min(Math.max(0, preview.provisionalStart), preview.text.length)
  element.append(preview.text.slice(0, provisionalStart))
  const provisional = document.createElement('span')
  provisional.className = 'text-muted-foreground'
  provisional.textContent = preview.text.slice(provisionalStart)
  element.append(provisional)
  return element
}

/**
 * Draws the dictation transcript as a decoration rather than as content: an unfinished transcript
 * must not be sent, saved as a draft, undone, or mistaken for text the user typed.
 */
export const ComposerDictationPreview = Extension.create({
  name: 'composerDictationPreview',

  addProseMirrorPlugins() {
    return [
      new Plugin<ComposerDictationPreviewValue | null>({
        key: dictationPreviewKey,
        state: {
          init: () => null,
          apply: (transaction, value) => {
            const next = transaction.getMeta(dictationPreviewKey) as ComposerDictationPreviewValue | null | undefined
            return next === undefined ? value : next
          }
        },
        props: {
          decorations: (state) => {
            const preview = dictationPreviewKey.getState(state)
            if (!preview) return DecorationSet.empty
            // The final transcript replaces the live selection, so the preview follows the caret.
            return DecorationSet.create(state.doc, [
              Decoration.widget(state.selection.from, () => renderPreview(preview), {
                side: -1,
                ignoreSelection: true,
                key: `dictation-preview:${preview.provisionalStart}:${preview.text}`
              })
            ])
          }
        }
      })
    ]
  }
})
