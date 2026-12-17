import { useTranslation } from 'react-i18next'

import { SegmentedControl } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

import { settingsFlatDividerClassName, settingsFlatGroupClassName } from './settingsStyles'

export function LabsSettings() {
  const { t } = useTranslation()
  const [isTabStyleConnected, setIsTabStyleConnected] = usePreference('ui.tabs.connected')

  return (
    <SettingsContentColumn>
      <SettingsPageHeader title={t('settings.labs.title')} className="mb-3" />
      <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-labs-tab-style">
          <SettingRowTitle id="tab-style-label">{t('settings.labs.tab_style')}</SettingRowTitle>
          <SegmentedControl<'floating' | 'connected'>
            aria-labelledby="tab-style-label"
            size="sm"
            className="ml-auto shrink-0"
            value={isTabStyleConnected ? 'connected' : 'floating'}
            options={[
              { value: 'floating', label: t('settings.labs.tab_style.floating') },
              { value: 'connected', label: t('settings.labs.tab_style.connected') }
            ]}
            onValueChange={(value) =>
              void setIsTabStyleConnected(value === 'connected').catch(() => toast.error(t('common.save_failed')))
            }
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </SettingsContentColumn>
  )
}
