import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import NavbarIcon from '@renderer/components/NavbarIcon'

export function ConversationBackButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()

  return (
    <NavbarIcon tone="conversation" aria-label={t('common.back')} onClick={onClick}>
      <ArrowLeft />
    </NavbarIcon>
  )
}
