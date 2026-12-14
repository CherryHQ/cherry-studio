import type { FormEvent, KeyboardEvent } from 'react'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Label
} from '@cherrystudio/ui'

interface EditNameDialogProps {
  initialName: string
  inputLabel?: string
  onOpenChange: (open: boolean) => void
  onSubmit: (name: string) => boolean | void | Promise<boolean | void>
  open: boolean
  placeholder?: string
  submitLabel?: string
  title: string
  validateName?: (trimmedName: string) => string | null
}

const EditNameDialog = ({
  initialName,
  inputLabel,
  onOpenChange,
  onSubmit,
  open,
  placeholder,
  submitLabel,
  title,
  validateName
}: EditNameDialogProps) => {
  const { t } = useTranslation()
  const inputId = useId()
  const [name, setName] = useState(initialName)
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    if (!open) {
      setName('')
      setHasAttemptedSubmit(false)
      setIsSubmitting(false)
      return
    }

    setName(initialName)
    setHasAttemptedSubmit(false)
    setIsSubmitting(false)
  }, [initialName, open])

  const trimmedName = name.trim()
  const nameError = trimmedName ? validateName?.(trimmedName) : undefined
  const fieldError = hasAttemptedSubmit && !trimmedName ? t('common.required_field') : nameError

  const submitName = async () => {
    setHasAttemptedSubmit(true)

    if (!trimmedName || nameError) return

    if (trimmedName === initialName.trim()) {
      onOpenChange(false)
      return
    }

    setIsSubmitting(true)
    try {
      const result = await onSubmit(trimmedName)
      if (result !== false) onOpenChange(false)
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submitName()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // IME candidate confirmation still emits keydown; submitting there would save the raw pinyin
    // buffer instead of the composed text. `keyCode === 229` is the legacy fallback.
    // Stop propagation even while composing so the key never reaches a sortable
    // keyboard sensor behind the modal. Never submit mid-composition.
    // oxlint-disable-next-line no-deprecated
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation()
      return
    }
    if (event.key === ' ' || event.key === 'Spacebar') {
      event.stopPropagation()
      return
    }
    if (event.key !== 'Enter') return

    event.preventDefault()
    void submitName()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeOnOverlayClick={false}
        className="max-w-md gap-0 overflow-hidden rounded-2xl border-border-subtle p-0">
        <DialogHeader className="gap-0.5 border-b border-border-subtle px-4 py-3 text-left">
          <DialogTitle className="leading-4">{title}</DialogTitle>
        </DialogHeader>
        <form className="flex flex-col" onSubmit={handleSubmit}>
          <div className="space-y-1 px-4 py-3">
            <Label htmlFor={inputId} className="leading-4 text-muted-foreground">
              {inputLabel ?? t('common.name')}
            </Label>
            <Input
              id={inputId}
              aria-invalid={!!fieldError}
              autoFocus
              className="h-8 rounded-lg px-2.5 leading-4 placeholder:text-muted-foreground"
              placeholder={placeholder}
              value={name}
              onChange={(event) => {
                setName(event.target.value)
                setHasAttemptedSubmit(false)
              }}
              onKeyDown={handleKeyDown}
            />
            {fieldError ? <FieldError className="leading-4">{fieldError}</FieldError> : null}
          </div>
          <DialogFooter className="gap-2 border-t border-border-subtle px-4 py-3 sm:justify-end">
            <Button type="button" variant="outline" className="h-8 rounded-lg px-3" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" loading={isSubmitting} className="h-8 rounded-lg px-3">
              {submitLabel ?? t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export default EditNameDialog
