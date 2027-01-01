import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import type { PluginIconComponent } from '@renderer/utils/pluginUi'

interface Props {
  readonly icon?: PluginIconComponent
  readonly name: string
  readonly description?: string
  readonly disabled: boolean
  readonly onTurnOn: () => void
}

/** Fills the page of a plugin that is off until someone switches it on. */
export function PluginOffNotice({ icon: Icon, name, description, disabled, onTurnOn }: Props) {
  const { t } = useTranslation()
  return (
    <div className="mx-4 mt-6 flex flex-col items-center rounded-xl border border-border-subtle px-6 py-14 text-center">
      {Icon && <Icon size={36} strokeWidth={1.5} className="mb-4 text-muted-foreground" />}
      <h2 className="text-base font-medium">{t('settings.plugins.offTitle', { name })}</h2>
      {description && <p className="mt-1.5 max-w-md text-sm text-muted-foreground">{description}</p>}
      <Button className="mt-6 min-w-28" disabled={disabled} onClick={onTurnOn}>
        {t('settings.plugins.turnOn')}
      </Button>
    </div>
  )
}
