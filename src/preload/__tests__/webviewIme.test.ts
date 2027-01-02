// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installWebviewImeRecovery } from '../webviewIme'

describe('site webview input after returning from the host', () => {
  let dispose: (() => void) | undefined
  let editor: HTMLTextAreaElement

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    editor = document.createElement('textarea')
    editor.value = '保留草稿'
    document.body.append(editor)
    editor.focus()
    dispose = installWebviewImeRecovery('darwin', '156.0.8078.159')
  })

  afterEach(() => {
    dispose?.()
    document.body.replaceChildren()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function returnToGuest() {
    window.dispatchEvent(new FocusEvent('focus'))
    vi.runAllTimers()
  }

  it.each(['darwin', 'win32'] as const)('renews the retained editor on %s and preserves the selection', (platform) => {
    dispose?.()
    dispose = installWebviewImeRecovery(platform, '156.0.8078.159')
    const focus = vi.fn(() => {
      editor.setSelectionRange(0, 0)
      return editor.getAttribute('autocapitalize')
    })
    editor.setAttribute('autocapitalize', 'off')
    editor.setSelectionRange(1, 3, 'backward')
    editor.addEventListener('focus', focus)
    returnToGuest()
    expect(focus).toHaveBeenCalledOnce()
    expect(focus.mock.results[0].value).not.toBe('off')
    expect(editor.getAttribute('autocapitalize')).toBe('off')
    expect(document.activeElement).toBe(editor)
    expect(editor.value).toBe('保留草稿')
    expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([1, 3, 'backward'])
  })

  it('leaves native focus handling intact on newer Chromium', () => {
    dispose?.()
    dispose = installWebviewImeRecovery('win32', '160.0.8195.45')
    const blur = vi.fn()
    editor.addEventListener('blur', blur)
    returnToGuest()
    expect(blur).not.toHaveBeenCalled()
  })

  it('keeps the selection across nested rich text when refocusing resets the caret', () => {
    const rich = document.createElement('div')
    rich.setAttribute('contenteditable', 'true')
    Object.defineProperty(rich, 'isContentEditable', { value: true })
    rich.innerHTML = '<b>你好</b>世界'
    document.body.append(rich)
    rich.focus()
    const selection = document.getSelection()!
    const start = rich.firstChild!.firstChild!
    const end = rich.lastChild!
    selection.setBaseAndExtent(end, 1, start, 1)
    const resetCaret = vi.fn(() => selection.collapse(start, 0))
    rich.addEventListener('focus', resetCaret)
    returnToGuest()
    expect(resetCaret).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(rich)
    expect(rich.hasAttribute('autocapitalize')).toBe(false)
    expect(selection.toString()).toBe('好世')
    expect(selection.anchorNode).toBe(end)
    expect(selection.focusNode).toBe(start)
  })

  it('does not interrupt composition even when it starts before the scheduled frame', () => {
    const blur = vi.fn()
    editor.addEventListener('blur', blur)
    window.dispatchEvent(new FocusEvent('focus'))
    vi.advanceTimersToNextFrame()
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    vi.runAllTimers()
    returnToGuest()
    expect(blur).not.toHaveBeenCalled()
    editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    returnToGuest()
    expect(blur).toHaveBeenCalledOnce()
  })

  it('leaves a new target alone when the user clicks elsewhere or the page handles blur', () => {
    const button = document.createElement('button')
    document.body.append(button)
    window.dispatchEvent(new FocusEvent('focus'))
    button.focus()
    vi.runAllTimers()
    expect(document.activeElement).toBe(button)
    editor.focus()
    editor.addEventListener('blur', () => button.focus())
    returnToGuest()
    expect(document.activeElement).toBe(button)
  })

  it('does not cycle focus for ordinary page interaction or after the guest loses focus', () => {
    const blur = vi.fn()
    editor.addEventListener('blur', blur)
    editor.dispatchEvent(new FocusEvent('focus'))
    vi.runAllTimers()
    window.dispatchEvent(new FocusEvent('focus'))
    window.dispatchEvent(new FocusEvent('blur'))
    vi.runAllTimers()
    window.dispatchEvent(new FocusEvent('focus'))
    editor.readOnly = true
    vi.runAllTimers()
    expect(blur).not.toHaveBeenCalled()
  })
})
