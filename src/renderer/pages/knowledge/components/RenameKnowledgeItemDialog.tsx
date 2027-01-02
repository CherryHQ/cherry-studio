import { useTranslation } from 'react-i18next'

import { type KnowledgeFileRenameError, validateRenamedFileName } from '@shared/utils/file'

import KnowledgeEntityNameDialog from './KnowledgeEntityNameDialog'

const RENAME_ERROR_KEYS = {
  empty: 'knowledge.data_source.rename.error.empty',
  too_long: 'knowledge.data_source.rename.error.too_long',
  invalid: 'knowledge.data_source.rename.error.invalid',
  extension_changed: 'knowledge.data_source.rename.error.extension_changed'
} as const satisfies Record<KnowledgeFileRenameError, string>

interface RenameKnowledgeItemDialogProps {
  open: boolean
  initialName: string
  onSubmit: (name: string) => Promise<void>
  onOpenChange: (open: boolean) => void
  /** Shown when the name will not survive a reindex of the folder the file came from. */
  warning?: string
}

const RenameKnowledgeItemDialog = ({
  open,
  initialName,
  onSubmit,
  onOpenChange,
  warning
}: RenameKnowledgeItemDialogProps) => {
  const { t } = useTranslation()

  // Field-level validation: a rejected name belongs beside the input, not in the operation-failure
  // banner, which is reserved for a failed rename.
  const validateName = (name: string) => {
    const validation = validateRenamedFileName(initialName, name)
    return validation.valid ? null : t(RENAME_ERROR_KEYS[validation.reason])
  }

  const handleSubmit = async (name: string) => {
    const validation = validateRenamedFileName(initialName, name)
    if (!validation.valid) return
    if (validation.name !== initialName) {
      await onSubmit(validation.name)
    }
    onOpenChange(false)
  }

  return (
    <KnowledgeEntityNameDialog
      open={open}
      title={t('knowledge.data_source.rename.title')}
      submitLabel={t('knowledge.data_source.actions.rename')}
      initialName={initialName}
      isSubmitting={false}
      submitErrorMessage={t('knowledge.data_source.rename.failed')}
      namePlaceholder={t('knowledge.data_source.rename.placeholder')}
      nameRequiredMessage={t('knowledge.data_source.rename.error.empty')}
      validateName={validateName}
      warning={warning}
      onSubmit={handleSubmit}
      onOpenChange={onOpenChange}
    />
  )
}

export default RenameKnowledgeItemDialog
