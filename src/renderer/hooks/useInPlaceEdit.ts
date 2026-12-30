import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { toast } from '@renderer/services/toast'

const logger = loggerService.withContext('useInPlaceEdit')
export interface UseInPlaceEditOptions {
  onSave: ((value: string) => void) | ((value: string) => Promise<void>)
  onCancel?: () => void
  onError?: (error: unknown) => void
  autoSelectOnStart?: boolean
  trimOnSave?: boolean
}

export interface UseInPlaceEditReturn {
  isEditing: boolean
  isSaving: boolean
  startEdit: (initialValue: string) => void
  saveEdit: () => void
  cancelEdit: () => void
  inputProps: React.InputHTMLAttributes<HTMLInputElement> & { ref: React.RefObject<HTMLInputElement | null> }
}

interface InPlaceEditDeps {
  onSave: UseInPlaceEditOptions['onSave']
  onCancel?: () => void
  onError?: (error: unknown) => void
  trimOnSave: boolean
  editValue: string
  setIsSaving: React.Dispatch<React.SetStateAction<boolean>>
  setIsEditing: React.Dispatch<React.SetStateAction<boolean>>
  setEditValue: React.Dispatch<React.SetStateAction<string>>
  t: (key: string) => string
}

class InPlaceEditController {
  private readonly depsRef: { current: InPlaceEditDeps }
  private originalValue = ''
  private isSaving = false
  private isMounted = true
  private blurSaveTimer: number | null = null
  private pendingBlurSave: (() => void) | null = null
  private pointerDown = false
  private pointerEndListener: (() => void) | null = null

  constructor(depsRef: { current: InPlaceEditDeps }) {
    this.depsRef = depsRef
  }

  private clearPendingBlurSave(): void {
    if (this.blurSaveTimer !== null) {
      window.clearTimeout(this.blurSaveTimer)
      this.blurSaveTimer = null
    }
    if (this.pointerEndListener) {
      window.removeEventListener('pointerup', this.pointerEndListener)
      window.removeEventListener('pointercancel', this.pointerEndListener)
      this.pointerEndListener = null
    }
    this.pendingBlurSave = null
  }

  flushPendingBlurSave(): void {
    const pendingSave = this.pendingBlurSave
    this.clearPendingBlurSave()
    pendingSave?.()
  }

  mount(): void {
    this.isMounted = true
  }

  unmount(): void {
    this.isMounted = false
  }

  setPointerDown(value: boolean): void {
    this.pointerDown = value
  }

  startEdit = (initialValue: string): void => {
    this.clearPendingBlurSave()
    this.depsRef.current.setIsEditing(true)
    this.depsRef.current.setEditValue(initialValue)
    this.originalValue = initialValue
  }

  saveEdit = async (): Promise<void> => {
    if (this.isSaving) return
    this.clearPendingBlurSave()

    const { editValue, onError, onSave, setEditValue, setIsEditing, setIsSaving, t, trimOnSave } = this.depsRef.current
    const finalValue = trimOnSave ? editValue.trim() : editValue
    if (finalValue === this.originalValue) {
      if (this.isMounted) setIsEditing(false)
      return
    }

    this.isSaving = true
    if (this.isMounted) setIsSaving(true)

    try {
      await onSave(finalValue)
      if (this.isMounted) {
        setIsEditing(false)
        setEditValue('')
      }
    } catch (error) {
      logger.error('Error saving in-place edit', { error })

      // Call custom error handler if provided, otherwise show default toast
      if (onError) {
        onError(error)
      } else {
        toast.error(t('common.save_failed') || 'Failed to save')
      }
    } finally {
      if (this.isMounted) setIsSaving(false)
      this.isSaving = false
    }
  }

  cancelEdit = (): void => {
    this.clearPendingBlurSave()
    this.depsRef.current.setIsEditing(false)
    this.depsRef.current.setEditValue('')
    this.depsRef.current.onCancel?.()
  }

  handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter') {
      e.preventDefault()
      void this.saveEdit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      this.cancelEdit()
    } else if (e.key === ' ' || e.key === 'Spacebar') {
      e.stopPropagation()
    }
  }

  handleInputChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    this.depsRef.current.setEditValue(e.target.value)
  }

  handleBlur = (): void => {
    if (this.isSaving) return
    this.clearPendingBlurSave()
    this.pendingBlurSave = () => void this.saveEdit()

    if (this.pointerDown) {
      const handlePointerEnd = () => {
        window.removeEventListener('pointerup', handlePointerEnd)
        window.removeEventListener('pointercancel', handlePointerEnd)
        this.pointerEndListener = null
        this.blurSaveTimer = window.setTimeout(() => this.flushPendingBlurSave(), 0)
      }
      this.pointerEndListener = handlePointerEnd
      window.addEventListener('pointerup', handlePointerEnd, { once: true })
      window.addEventListener('pointercancel', handlePointerEnd, { once: true })
      return
    }

    this.blurSaveTimer = window.setTimeout(() => {
      this.blurSaveTimer = null
      this.flushPendingBlurSave()
    }, 0)
  }
}

/**
 * A React hook that provides in-place editing functionality for text inputs
 * @param options - Configuration options for the in-place edit behavior
 * @param options.onSave - Callback function called when edits are saved
 * @param options.onCancel - Optional callback function called when editing is cancelled
 * @param options.autoSelectOnStart - Whether to automatically select text when editing starts (default: true)
 * @param options.trimOnSave - Whether to trim whitespace when saving (default: true)
 * @returns An object containing the editing state and handler functions
 */
export function useInPlaceEdit(options: UseInPlaceEditOptions): UseInPlaceEditReturn {
  const { onSave, onCancel, onError, autoSelectOnStart = true, trimOnSave = true } = options
  const { t } = useTranslation()

  const [isSaving, setIsSaving] = useState(false)
  const [isEditing, setIsEditing] = useState(false)
  const [editValue, setEditValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const [depsRef] = useState<{ current: InPlaceEditDeps }>(() => ({
    current: {
      onSave,
      onCancel,
      onError,
      trimOnSave,
      editValue,
      setIsSaving,
      setIsEditing,
      setEditValue,
      t
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      onSave,
      onCancel,
      onError,
      trimOnSave,
      editValue,
      setIsSaving,
      setIsEditing,
      setEditValue,
      t
    }
  }, [depsRef, editValue, onCancel, onError, onSave, t, trimOnSave])
  const [actions] = useState(() => new InPlaceEditController(depsRef))

  useEffect(() => {
    actions.mount()
    const handlePointerDown = () => {
      actions.setPointerDown(true)
    }
    const handlePointerEnd = () => {
      actions.setPointerDown(false)
    }
    const handleWindowBlur = () => {
      actions.setPointerDown(false)
      actions.flushPendingBlurSave()
    }

    window.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('pointerup', handlePointerEnd, true)
    window.addEventListener('pointercancel', handlePointerEnd, true)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      actions.unmount()
      window.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('pointerup', handlePointerEnd, true)
      window.removeEventListener('pointercancel', handlePointerEnd, true)
      window.removeEventListener('blur', handleWindowBlur)
      actions.flushPendingBlurSave()
    }
  }, [actions])

  useLayoutEffect(() => {
    if (isEditing) {
      inputRef.current?.focus()
      if (autoSelectOnStart) {
        inputRef.current?.select()
      }
    }
  }, [autoSelectOnStart, isEditing])

  return {
    isEditing,
    isSaving,
    startEdit: actions.startEdit,
    saveEdit: actions.saveEdit,
    cancelEdit: actions.cancelEdit,
    inputProps: {
      ref: inputRef,
      value: editValue,
      onChange: actions.handleInputChange,
      onKeyDown: actions.handleKeyDown,
      onBlur: actions.handleBlur,
      disabled: isSaving // 保存时禁用输入
    }
  }
}
