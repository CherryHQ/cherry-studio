import { ArrowUpRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import type { SettingsPlace } from '@renderer/components/interpretation/captionErrors'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'

interface Props {
  readonly place: SettingsPlace
  /** Shown instead of the action when several services are on offer. */
  readonly service?: string
}

/** Leads to the page in Cherry's settings where something can be put right. */
export function SettingsButton({ place, service }: Props) {
  const { t } = useTranslation()
  const action = t(place.label)
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label={service && `${action}: ${service}`}
      onClick={() => openSettingsTab(place.path)}>
      {service ?? action}
      <ArrowUpRight aria-hidden className="size-3.5" />
    </Button>
  )
}
