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

function createInPlaceEditActions(depsRef: { current: InPlaceEditDeps }) {
  let originalValue = ''
  let isSaving = false
  let isMounted = true
  let blurSaveTimer: number | null = null
  let pendingBlurSave: (() => void) | null = null
  let pointerDown = false
  let pointerEndListener: (() => void) | null = null

  const clearPendingBlurSave = () => {
    if (blurSaveTimer !== null) {
      window.clearTimeout(blurSaveTimer)
      blurSaveTimer = null
    }
    if (pointerEndListener) {
      window.removeEventListener('pointerup', pointerEndListener)
      window.removeEventListener('pointercancel', pointerEndListener)
      pointerEndListener = null
    }
    pendingBlurSave = null
  }

  const flushPendingBlurSave = () => {
    const pendingSave = pendingBlurSave
    clearPendingBlurSave()
    pendingSave?.()
  }

  const startEdit = (initialValue: string) => {
    clearPendingBlurSave()
    depsRef.current.setIsEditing(true)
    depsRef.current.setEditValue(initialValue)
    originalValue = initialValue
  }

  const saveEdit = async () => {
    if (isSaving) return
    clearPendingBlurSave()

    const { editValue, onError, onSave, setEditValue, setIsEditing, setIsSaving, t, trimOnSave } = depsRef.current
    const finalValue = trimOnSave ? editValue.trim() : editValue
    if (finalValue === originalValue) {
      if (isMounted) setIsEditing(false)
      return
    }

    isSaving = true
    if (isMounted) setIsSaving(true)

    try {
      await onSave(finalValue)
      if (isMounted) {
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
      if (isMounted) setIsSaving(false)
      isSaving = false
    }
  }

  const cancelEdit = () => {
    clearPendingBlurSave()
    depsRef.current.setIsEditing(false)
    depsRef.current.setEditValue('')
    depsRef.current.onCancel?.()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter') {
      e.preventDefault()
      void saveEdit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      cancelEdit()
    } else if (e.key === ' ' || e.key === 'Spacebar') {
      e.stopPropagation()
    }
  }

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    depsRef.current.setEditValue(e.target.value)
  }

  const handleBlur = () => {
    if (isSaving) return
    clearPendingBlurSave()
    pendingBlurSave = () => void saveEdit()

    if (pointerDown) {
      const handlePointerEnd = () => {
        window.removeEventListener('pointerup', handlePointerEnd)
        window.removeEventListener('pointercancel', handlePointerEnd)
        pointerEndListener = null
        blurSaveTimer = window.setTimeout(flushPendingBlurSave, 0)
      }
      pointerEndListener = handlePointerEnd
      window.addEventListener('pointerup', handlePointerEnd, { once: true })
      window.addEventListener('pointercancel', handlePointerEnd, { once: true })
      return
    }

    blurSaveTimer = window.setTimeout(() => {
      blurSaveTimer = null
      flushPendingBlurSave()
    }, 0)
  }

  const mount = () => {
    isMounted = true
  }

  const unmount = () => {
    isMounted = false
  }

  const setPointerDown = (value: boolean) => {
    pointerDown = value
  }

  return {
    mount,
    unmount,
    setPointerDown,
    flushPendingBlurSave,
    startEdit,
    saveEdit,
    cancelEdit,
    handleKeyDown,
    handleInputChange,
    handleBlur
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
  const [actions] = useState(() => createInPlaceEditActions(depsRef))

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
