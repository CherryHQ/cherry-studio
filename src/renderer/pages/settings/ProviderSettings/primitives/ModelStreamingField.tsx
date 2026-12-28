import { CircleHelp } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Switch, Tooltip } from '@cherrystudio/ui'

import { drawerClasses } from './ProviderSettingsPrimitives'

export function ModelStreamingField({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  const { t } = useTranslation()
  const label = t('settings.models.add.supported_text_delta.label')
  return (
    <div className={drawerClasses.switchCard}>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13px] leading-5 font-normal text-muted-foreground">{label}</span>
          <Tooltip asChild content={t('settings.models.add.supported_text_delta.tooltip')}>
            <span className="inline-flex h-5 w-4 shrink-0 items-center justify-center text-muted-foreground">
              <CircleHelp aria-hidden className="size-3" />
            </span>
          </Tooltip>
        </div>
        <Switch size="sm" aria-label={label} checked={checked} onCheckedChange={onChange} />
      </div>
    </div>
  )
}
