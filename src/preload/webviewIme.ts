function refreshEditorFocus(editor: HTMLElement) {
  const field = editor instanceof HTMLTextAreaElement ? editor : null
  const range = field && ([field.selectionStart, field.selectionEnd, field.selectionDirection] as const)

  const selection = field ? null : document.getSelection()
  const saved = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null
  const backward = saved && selection?.anchorNode === saved.endContainer && selection.anchorOffset === saved.endOffset

  editor.blur()
  // The page's blur handler may have closed the editor or moved focus to another control.
  if (!editor.isConnected || !document.hasFocus() || document.activeElement !== document.body) return
  // An autofocus update cached while the guest was inactive can suppress an identical input state.
  // Change a text-input flag only during focus so Chromium notifies both AppKit and Windows TSF.
  const original = editor.getAttribute('autocapitalize')
  const temporary = editor.autocapitalize === 'characters' ? 'off' : 'characters'
  editor.setAttribute('autocapitalize', temporary)
  try {
    editor.focus({ preventScroll: true })
  } finally {
    if (editor.getAttribute('autocapitalize') === temporary) {
      if (original === null) editor.removeAttribute('autocapitalize')
      else editor.setAttribute('autocapitalize', original)
    }
  }
  if (document.activeElement !== editor) return

  if (field && range) {
    const [start, end, direction] = range
    if (field.selectionStart !== start || field.selectionEnd !== end || field.selectionDirection !== direction) {
      field.setSelectionRange(start, end, direction)
    }
  } else if (selection && saved && editor.contains(saved.commonAncestorContainer)) {
    const { startContainer, startOffset, endContainer, endOffset } = saved
    if (backward) selection.setBaseAndExtent(endContainer, endOffset, startContainer, startOffset)
    else selection.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset)
  }
}

// Chromium 156 can keep the DOM caret but drop the native IME target on guest activation.
// Remove after picking up Chromium's SyncActiveViewWithFocus (crbug.com/574348050).
export function installWebviewImeRecovery(platform: NodeJS.Platform, chromeVersion: string | undefined) {
  if ((platform !== 'darwin' && platform !== 'win32') || !chromeVersion?.startsWith('156.')) return undefined

  let composing = false
  let frame: number | undefined
  const cancel = () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }
  const onFocus = (event: FocusEvent) => {
    if (event.target !== event.currentTarget) return
    const editor = document.activeElement
    if (composing || !(editor instanceof HTMLElement)) return
    if (!(editor instanceof HTMLTextAreaElement) && !editor.isContentEditable) return

    cancel()
    // The first frame can still be processing the host's focus change.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (!document.hasFocus() || document.activeElement !== editor || !editor.isConnected) return
        if (editor instanceof HTMLTextAreaElement ? editor.readOnly || editor.disabled : !editor.isContentEditable)
          return
        refreshEditorFocus(editor)
      })
    })
  }
  const onCompositionStart = () => {
    composing = true
    cancel()
  }
  const onCompositionEnd = () => {
    composing = false
  }

  const controller = new AbortController()
  const { signal } = controller
  window.addEventListener('focus', onFocus, { signal })
  window.addEventListener('blur', cancel, { signal })
  window.addEventListener('compositionstart', onCompositionStart, { capture: true, signal })
  window.addEventListener('compositionend', onCompositionEnd, { capture: true, signal })
  return () => {
    cancel()
    controller.abort()
  }
}
