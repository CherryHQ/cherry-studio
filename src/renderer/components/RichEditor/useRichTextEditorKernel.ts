import { Editor, type EditorOptions } from '@tiptap/core'
import { useEditorState } from '@tiptap/react'
import { type RefObject, use, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import {
  ActivityLifecycleContext,
  type ActivityLifecycleController
} from '@renderer/components/layout/KeepAliveActivity'

export interface UseRichTextEditorKernelOptions {
  extensions: EditorOptions['extensions']
  content?: EditorOptions['content']
  editable?: boolean
  immediatelyRender?: boolean
  placeholder?: string
  enableSpellCheck?: boolean
  shouldRerenderOnTransaction?: boolean
  editorProps?: EditorOptions['editorProps']
  handlePaste?: EditorOptions['editorProps']['handlePaste']
  onUpdate?: EditorOptions['onUpdate']
  onBlur?: EditorOptions['onBlur']
  onCreate?: EditorOptions['onCreate']
}

class KernelEditorManager {
  private editor: Editor | null = null
  private timer?: ReturnType<typeof setTimeout>
  private cancelSuspended?: () => void
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly options: RefObject<Partial<EditorOptions>>,
    immediate: boolean
  ) {
    if (immediate) {
      this.editor = this.createEditor()
      // A discarded render never gets an effect cleanup.
      this.scheduleDestroy()
    }
  }

  private createEditor() {
    return new Editor({
      ...this.options.current,
      onUpdate: (event) => this.options.current.onUpdate?.(event),
      onBlur: (event) => this.options.current.onBlur?.(event),
      onCreate: (event) => this.options.current.onCreate?.(event)
    })
  }

  getSnapshot = () => this.editor

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  cancelDestroy() {
    clearTimeout(this.timer)
  }

  mount(activity: ActivityLifecycleController | null) {
    this.cancelDestroy()
    this.cancelSuspended?.()
    this.cancelSuspended = undefined
    if (!this.editor || this.editor.isDestroyed) {
      this.editor = this.createEditor()
      this.listeners.forEach((notify) => notify())
    }
    return () => {
      if (activity?.isHidden()) this.cancelSuspended = activity.onSuspendedCleanup(this.destroyNow)
      else this.scheduleDestroy()
    }
  }

  private scheduleDestroy() {
    // StrictMode reconnects synchronously and cancels this timer.
    this.timer = setTimeout(this.destroyNow, 1)
  }

  private destroyNow = () => {
    if (this.editor && !this.editor.isDestroyed) this.editor.destroy()
    this.editor = null
  }
}

function areExtensionsEqual(previous: EditorOptions['extensions'] | undefined, next: EditorOptions['extensions']) {
  return (
    previous !== undefined &&
    previous.length === next.length &&
    next.every((extension, index) => extension === previous[index])
  )
}

export function useRichTextEditorKernel({
  extensions,
  content = '',
  editable = true,
  immediatelyRender,
  enableSpellCheck = false,
  shouldRerenderOnTransaction = false,
  editorProps,
  handlePaste,
  onUpdate,
  onBlur,
  onCreate
}: UseRichTextEditorKernelOptions) {
  const mergedEditorProps = useMemo<EditorOptions['editorProps']>(() => {
    const readOnlyStyle = editable
      ? ''
      : 'user-select: text; -webkit-user-select: text; -moz-user-select: text; -ms-user-select: text;'
    const mergeAttributes = (attributes: Record<string, string> = {}) => {
      const baseStyle = typeof attributes.style === 'string' ? attributes.style : ''

      return {
        ...attributes,
        style: [baseStyle, readOnlyStyle].filter(Boolean).join('; '),
        spellcheck: enableSpellCheck ? 'true' : 'false'
      }
    }
    const baseAttributes = editorProps?.attributes

    return {
      ...editorProps,
      ...(handlePaste && { handlePaste }),
      attributes:
        typeof baseAttributes === 'function'
          ? (state) => mergeAttributes(baseAttributes(state))
          : mergeAttributes(baseAttributes)
    }
  }, [editable, editorProps, enableSpellCheck, handlePaste])

  const options = { extensions, content, editable, editorProps: mergedEditorProps, onUpdate, onBlur, onCreate }
  const optionsRef = useRef(options)
  const [manager] = useState(() => new KernelEditorManager(optionsRef, immediatelyRender !== false))
  useLayoutEffect(() => {
    manager.cancelDestroy()
  }, [manager])
  useLayoutEffect(() => {
    optionsRef.current = options
  })
  const activity = use(ActivityLifecycleContext)
  const editor = useSyncExternalStore(manager.subscribe, manager.getSnapshot)
  useEffect(() => manager.mount(activity), [manager, activity])
  useEditorState({
    editor,
    selector: ({ transactionNumber }) => (shouldRerenderOnTransaction ? transactionNumber : null)
  })

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    if (editor.options.editorProps === mergedEditorProps && areExtensionsEqual(editor.options.extensions, extensions)) {
      return
    }
    editor.setOptions({ extensions, editorProps: mergedEditorProps })
  }, [editor, extensions, mergedEditorProps])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    // Suppress the update event: an editability toggle is not a content change, and the
    // default `emitUpdate = true` would replay the current document text through onUpdate.
    editor.setEditable(editable, false)
  }, [editor, editable])

  return editor
}
