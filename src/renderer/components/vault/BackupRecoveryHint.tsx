import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

import { useVaultStatus } from './useVaultStatus'

export function BackupRecoveryHint() {
  const { t } = useTranslation()
  const { status } = useVaultStatus()
  if (!status || status.hasPassphraseSlot || status.hasRecoveryCodeSlot) return null
  return (
    <p className="text-sm text-muted-foreground">
      {t('settings.vault.localBackupOnly')}{' '}
      <Link to="/settings/security" className="text-link underline">
        {t('settings.vault.title')}
      </Link>
    </p>
  )
}
