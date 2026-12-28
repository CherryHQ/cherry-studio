import { Plus } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { SettingTitle } from '@renderer/components/SettingsPrimitives'

interface HeaderSectionProps {
  customItemsCount: number
  maxCustomItems: number
  onReset: () => void
  onAdd: () => void
}

const SettingsActionsListHeader = memo(({ customItemsCount, maxCustomItems, onReset, onAdd }: HeaderSectionProps) => {
  const { t } = useTranslation()
  const isCustomItemLimitReached = customItemsCount >= maxCustomItems

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <SettingTitle role="heading" aria-level={2}>
        {t('selection.settings.actions.title')}
      </SettingTitle>
      <div className="ml-auto flex items-center gap-2">
        <Tooltip content={t('selection.settings.actions.reset.tooltip')} asChild>
          <Button variant="ghost" className="min-h-8 text-muted-foreground hover:text-foreground" onClick={onReset}>
            {t('selection.settings.actions.reset.button')}
          </Button>
        </Tooltip>
        <Tooltip
          content={
            isCustomItemLimitReached
              ? t('selection.settings.actions.add_tooltip.disabled', { max: maxCustomItems })
              : t('selection.settings.actions.add_tooltip.enabled')
          }>
          <Button variant="outline" className="min-h-8" onClick={onAdd} disabled={isCustomItemLimitReached}>
            <Plus size={16} />
            {t('selection.settings.actions.custom')}
          </Button>
        </Tooltip>
      </div>
    </div>
  )
})

export default SettingsActionsListHeader
