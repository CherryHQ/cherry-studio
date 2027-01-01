import { ArrowUpRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'

interface Props {
  readonly providerId: string
  /** Shown instead of the action when several services are on offer. */
  readonly service?: string
}

/** Leads to the page in Cherry's settings that holds the address and the key of a provider. */
export function ProviderSettingsButton({ providerId, service }: Props) {
  const { t } = useTranslation()
  const action = t('interpretation.caption.action.open_provider_settings')
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label={service && `${action}: ${service}`}
      onClick={() => openSettingsTab(`/settings/provider?id=${encodeURIComponent(providerId)}`)}>
      {service ?? action}
      <ArrowUpRight aria-hidden className="size-3.5" />
    </Button>
  )
}
