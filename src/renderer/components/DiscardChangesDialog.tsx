import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@cherrystudio/ui'

export function DiscardChangesDialog({
  description,
  onCancel,
  onDiscard
}: {
  description?: ReactNode
  onCancel: () => void
  onDiscard: () => void
}) {
  const { t } = useTranslation()
  return (
    <ConfirmDialog
      open
      destructive
      title={t('common.discard_changes_title')}
      description={description}
      confirmText={t('common.discard_changes')}
      cancelText={t('common.cancel')}
      onOpenChange={(open) => !open && onCancel()}
      onConfirm={onDiscard}
    />
  )
}
