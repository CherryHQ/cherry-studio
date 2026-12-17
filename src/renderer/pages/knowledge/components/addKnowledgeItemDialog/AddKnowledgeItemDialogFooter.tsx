import { useTranslation } from 'react-i18next'

import { Button, DialogClose } from '@cherrystudio/ui'
import { KnowledgeDialogFooter } from '@renderer/components/knowledge/KnowledgeDialogLayout'
import type { KnowledgeItemType } from '@shared/data/types/knowledge'

interface AddKnowledgeItemDialogFooterProps {
  activeSource: KnowledgeItemType
  canSubmit: boolean
  errorMessage: string
  isSubmitting: boolean
  validUrlCount: number
  selectedNoteCount: number
  onSubmit: () => void | Promise<void>
}

const AddKnowledgeItemDialogFooter = ({
  activeSource,
  canSubmit,
  errorMessage,
  isSubmitting,
  selectedNoteCount,
  validUrlCount,
  onSubmit
}: AddKnowledgeItemDialogFooterProps) => {
  const { t } = useTranslation()

  const selectionText =
    activeSource === 'note'
      ? t('knowledge.data_source.add_dialog.footer.selected_notes', { count: selectedNoteCount })
      : t('knowledge.data_source.add_dialog.footer.selected_urls', { count: validUrlCount })
  return (
    // The cancelled 3px padding keeps the buttons' halos inside the overflow clip.
    <div className="-m-[3px] flex min-w-0 shrink-0 flex-col gap-3 overflow-hidden p-[3px]">
      {errorMessage ? (
        <div
          role="alert"
          title={errorMessage}
          className="max-h-16 w-full min-w-0 overflow-y-auto rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-xs leading-4 wrap-break-word whitespace-pre-wrap text-error-subtle-foreground">
          {errorMessage}
        </div>
      ) : null}

      <KnowledgeDialogFooter className="items-center sm:justify-between">
        <span className="text-xs leading-4 text-foreground-tertiary">
          {activeSource === 'url' || selectedNoteCount > 0 ? selectionText : ''}
        </span>

        <div className="flex gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              {t('common.cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="emphasis"
            disabled={!canSubmit || isSubmitting}
            loading={isSubmitting}
            onClick={() => void onSubmit()}>
            {t('common.add')}
          </Button>
        </div>
      </KnowledgeDialogFooter>
    </div>
  )
}

export default AddKnowledgeItemDialogFooter
