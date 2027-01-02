import type { FormEvent } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, FieldError, Input, Label } from '@cherrystudio/ui'
import {
  KnowledgeDialogBody,
  KnowledgeDialogField,
  KnowledgeDialogFooter,
  KnowledgeDialogHeader
} from '@renderer/components/knowledge/KnowledgeDialogLayout'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'

export interface KnowledgeEntityNameDialogProps {
  open: boolean
  title: string
  submitLabel: string
  initialName: string
  isSubmitting: boolean
  submitErrorMessage: string
  namePlaceholder: string
  nameRequiredMessage: string
  onSubmit: (name: string) => Promise<void>
  onOpenChange: (open: boolean) => void
  validateName?: (trimmedName: string) => string | null
  includeErrorDetails?: boolean
  /** Shown above the field when the name has a consequence the user should know before saving. */
  warning?: string
}

const KnowledgeEntityNameDialog = ({
  open,
  title,
  submitLabel,
  initialName,
  isSubmitting,
  submitErrorMessage,
  onSubmit,
  onOpenChange,
  namePlaceholder,
  nameRequiredMessage,
  validateName,
  includeErrorDetails = true,
  warning
}: KnowledgeEntityNameDialogProps) => {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return

    setName(initialName)
    setHasAttemptedSubmit(false)
    setSubmitError(null)
  }, [initialName, open])

  const normalizedName = name.trim()
  const nameError = normalizedName ? validateName?.(normalizedName) : undefined
  const fieldError = hasAttemptedSubmit && !normalizedName ? nameRequiredMessage : nameError

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()

    setHasAttemptedSubmit(true)
    setSubmitError(null)

    if (!normalizedName || nameError) {
      return
    }

    try {
      await onSubmit(normalizedName)
    } catch (error) {
      setSubmitError(includeErrorDetails ? formatErrorMessageWithPrefix(error, submitErrorMessage) : submitErrorMessage)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeOnOverlayClick={false} size="sm">
        <KnowledgeDialogHeader>{title}</KnowledgeDialogHeader>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <KnowledgeDialogBody>
            {warning ? <p className="text-muted-foreground text-xs">{warning}</p> : null}
            <KnowledgeDialogField>
              <Label htmlFor="knowledge-entity-name">{t('common.name')}</Label>
              <Input
                id="knowledge-entity-name"
                autoFocus
                value={name}
                aria-invalid={!!fieldError}
                placeholder={namePlaceholder}
                onChange={(event) => {
                  setName(event.target.value)
                  setSubmitError(null)
                }}
              />
              {fieldError || submitError ? <FieldError>{fieldError || submitError}</FieldError> : null}
            </KnowledgeDialogField>
          </KnowledgeDialogBody>

          <KnowledgeDialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="emphasis" loading={isSubmitting}>
              {submitLabel}
            </Button>
          </KnowledgeDialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export default KnowledgeEntityNameDialog
