import { type FC, useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { DiscardChangesDialog } from '@renderer/components/DiscardChangesDialog'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { BracesVariableIcon } from '@renderer/components/icons/BracesVariableIcon'
import PromptEditorField, { type PromptEditorFieldHandles } from '@renderer/components/PromptEditorField'
import { PromptPolishActions } from '@renderer/components/resourceCatalog/dialogs/components/PromptPolishActions'
import type { Prompt, PromptVisibility } from '@shared/data/types/prompt'
import { PROMPT_CONTENT_MAX, PROMPT_TITLE_MAX } from '@shared/data/types/prompt'

const QUICK_PHRASE_POLISH_SYSTEM_PROMPT = [
  'You are a user-prompt editor. Improve the supplied reusable user message without changing its intent or behavior.',
  'Keep it as a user-authored request or instruction.',
  'Do not convert it into a system prompt or introduce an assistant persona.',
  'Keep the output in the same language as the input.',
  'Preserve all requirements, constraints, Markdown structure, code, URLs, and output-format instructions.',
  'Preserve every placeholder token verbatim, including tokens shaped like {{name}} and ${name}; keep duplicate occurrences.',
  'Return only the polished quick phrase with no explanation, wrapper, or code fence.'
].join('\n')

const QUICK_PHRASE_GENERATION_SYSTEM_PROMPT = [
  'You are a user-prompt writer. Create a reusable user message or instruction from the supplied title.',
  'Do not turn it into a system prompt or describe assistant behavior unless the title explicitly asks for that.',
  'Keep the output in the same language as the input.',
  'Preserve all requirements, constraints, Markdown structure, code, URLs, and output-format instructions.',
  'Preserve every placeholder token verbatim, including tokens shaped like {{name}} and ${name}; keep duplicate occurrences.',
  'Return only the generated quick phrase with no explanation, wrapper, or code fence.'
].join('\n')

interface FormData {
  title: string
  content: string
  visibility: PromptVisibility
}

export interface PromptEditFailure {
  readonly error: unknown
  readonly title: string
  readonly operation: string
  readonly recordId?: string
}

interface PromptEditDialogProps {
  open: boolean
  prompt?: Prompt | null
  defaultVisibility?: PromptVisibility
  saving?: boolean
  /** A save failure shown inside the dialog, since its focus trap keeps a toast's Details out of keyboard reach. */
  failure?: PromptEditFailure | null
  onSave: (data: { title: string; content: string; visibility: PromptVisibility }) => Promise<void>
  onCancel: () => void
}

const PromptEditDialog: FC<PromptEditDialogProps> = ({
  open,
  prompt,
  defaultVisibility = 'global',
  saving,
  failure,
  onSave,
  onCancel
}) => {
  const { t } = useTranslation()
  const [formData, setFormData] = useState<FormData>({ title: '', content: '', visibility: defaultVisibility })
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [resetPreviewKey, setResetPreviewKey] = useState(0)
  const [polishing, setPolishing] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const promptEditorRef = useRef<PromptEditorFieldHandles | null>(null)
  const visibilitySwitchId = useId()
  const variablePlaceholder = t('settings.prompts.variablePlaceholder')

  const isEdit = !!prompt
  const trimmedTitleLength = formData.title.trim().length
  const canSave =
    trimmedTitleLength > 0 &&
    trimmedTitleLength <= PROMPT_TITLE_MAX &&
    formData.content.length > 0 &&
    formData.content.length <= PROMPT_CONTENT_MAX
  const isSaving = saving || isSubmitting
  const hasDraft =
    formData.title !== (prompt?.title ?? '') ||
    formData.content !== (prompt?.content ?? '') ||
    formData.visibility !== (prompt?.visibility ?? defaultVisibility) ||
    polishing

  useEffect(() => {
    if (open) {
      setFormData({
        title: prompt?.title ?? '',
        content: prompt?.content ?? '',
        visibility: prompt?.visibility ?? defaultVisibility
      })
    } else {
      setIsSubmitting(false)
      setConfirmDiscard(false)
    }
  }, [defaultVisibility, open, prompt])

  const submit = useCallback(async () => {
    try {
      setIsSubmitting(true)
      await onSave({
        title: formData.title,
        content: formData.content,
        visibility: formData.visibility
      })
    } catch {
      // Parent mutation handlers surface the error; keep the modal usable.
    } finally {
      setIsSubmitting(false)
    }
  }, [formData, onSave])

  const handleOk = useCallback(async () => {
    if (!canSave) return
    await submit()
  }, [canSave, submit])

  const requestClose = () => {
    if (isSaving) return
    if (hasDraft) setConfirmDiscard(true)
    else onCancel()
  }

  const handlePromptActionChange = useCallback((content: string) => {
    setFormData((current) => ({ ...current, content }))
    setResetPreviewKey((key) => key + 1)
  }, [])

  const appendVariable = useCallback(() => {
    setFormData((current) => {
      const separator = current.content.length > 0 && !/\s$/.test(current.content) ? ' ' : ''

      return {
        ...current,
        content: `${current.content}${separator}${variablePlaceholder}`
      }
    })
    setResetPreviewKey((key) => key + 1)
  }, [variablePlaceholder])

  const handleInsertVariable = useCallback(() => {
    const insertedAtCursor = promptEditorRef.current?.insertText(variablePlaceholder) ?? false
    if (!insertedAtCursor) {
      appendVariable()
    }
  }, [appendVariable, variablePlaceholder])

  const promptActions = (
    <>
      <PromptPolishActions
        value={formData.content}
        fallbackSource={formData.title}
        emptyValueSystemPrompt={QUICK_PHRASE_GENERATION_SYSTEM_PROMPT}
        existingValueSystemPrompt={QUICK_PHRASE_POLISH_SYSTEM_PROMPT}
        onChange={handlePromptActionChange}
        onRunningChange={setPolishing}
        disabled={isSaving}
      />
      <Tooltip content={t('library.config.prompt.insert_variable')}>
        <Button
          type="button"
          variant="ghost"
          aria-label={t('library.config.prompt.insert_variable')}
          onClick={handleInsertVariable}
          disabled={isSaving || polishing}
          className="flex size-6 min-h-0 items-center justify-center rounded-md border border-border-subtle p-0 text-muted-foreground! shadow-none transition-colors hover:bg-accent/50 hover:text-foreground! focus-visible:bg-accent/50 focus-visible:text-foreground! focus-visible:ring-0 disabled:cursor-not-allowed disabled:opacity-40">
          <BracesVariableIcon className="size-3" />
        </Button>
      </Tooltip>
    </>
  )

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && requestClose()}>
      <DialogContent
        guardDismiss={isSaving || hasDraft}
        closeOnOverlayClick={false}
        className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle>{isEdit ? t('settings.prompts.edit') : t('settings.prompts.add')}</DialogTitle>
        </DialogHeader>

        <div className="-m-1 flex min-h-0 min-w-0 flex-col gap-4 overflow-y-auto overscroll-contain p-1">
          <label className="flex flex-col gap-1 font-medium text-foreground text-sm">
            {t('settings.prompts.titleLabel')}
            <Input
              autoFocus
              placeholder={t('settings.prompts.titlePlaceholder')}
              value={formData.title}
              onChange={(event) => setFormData((current) => ({ ...current, title: event.target.value }))}
            />
          </label>

          <PromptEditorField
            ref={promptEditorRef}
            label={<span className="font-medium text-foreground text-sm">{t('settings.prompts.contentLabel')}</span>}
            value={formData.content}
            onChange={(content) => setFormData((current) => ({ ...current, content }))}
            placeholder={t('settings.prompts.contentPlaceholder')}
            actions={promptActions}
            resetPreviewKey={resetPreviewKey}
            disabled={polishing}
          />

          <div className="flex items-center gap-2">
            <label htmlFor={visibilitySwitchId} className="font-medium text-muted-foreground text-sm">
              {t('settings.prompts.visibility.global.label')}
            </label>
            <Switch
              id={visibilitySwitchId}
              size="sm"
              checked={formData.visibility === 'global'}
              disabled={isSaving}
              onCheckedChange={(checked) =>
                setFormData((current) => ({ ...current, visibility: checked ? 'global' : 'restricted' }))
              }
            />
          </div>
        </div>

        {failure ? (
          <ErrorNotice
            variant="inline"
            title={failure.title}
            detail={
              <ErrorDetailAction
                error={failure.error}
                message={failure.title}
                source="settings.prompts"
                operation={failure.operation}
                {...(failure.recordId ? { recordId: failure.recordId } : {})}
              />
            }
          />
        ) : null}

        <DialogFooter>
          <Button variant="outline" onClick={requestClose} disabled={isSaving}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void handleOk()} loading={isSaving} disabled={!canSave || isSaving}>
            {t('common.confirm')}
          </Button>
        </DialogFooter>
        {confirmDiscard && <DiscardChangesDialog onCancel={() => setConfirmDiscard(false)} onDiscard={onCancel} />}
      </DialogContent>
    </Dialog>
  )
}

export default PromptEditDialog
