import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'

import { useVaultStatus } from './useVaultStatus'

export function BackupRecoveryHint({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const { status } = useVaultStatus()
  if (!status || status.hasPassphraseSlot || status.hasRecoveryCodeSlot) return null
  return (
    <p className="text-sm text-muted-foreground">
      {t('settings.vault.localBackupOnly')}{' '}
      <Button
        type="button"
        variant="link"
        className="h-auto p-0 text-link underline"
        onClick={() => {
          onClose()
          openSettingsTab('/settings/security')
        }}>
        {t('settings.vault.title')}
      </Button>
    </p>
  )
}
