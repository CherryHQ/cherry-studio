import { useTranslation } from 'react-i18next'

import { HelpTooltip, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import {
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'

export function GenUiSettings() {
  const { t } = useTranslation()
  const [enabled, setEnabled] = usePreference('chat.gen_ui.enabled')

  return (
    <SettingsContentColumn>
      <SettingsPageHeader title={t('settings.genUi.title')} description={t('settings.genUi.description')} />
      <SettingGroup>
        <SettingRow className="flex-nowrap">
          <div className="min-w-0 flex-1">
            <SettingRowTitle className="flex items-center gap-1.5">
              <span id="gen-ui-enabled-title">{t('settings.genUi.enabled')}</span>
              <span id="gen-ui-enabled-help" className="sr-only">
                {t('settings.genUi.enabledHelp')}
              </span>
              <HelpTooltip content={t('settings.genUi.enabledHelp')} />
            </SettingRowTitle>
          </div>
          <Switch
            checked={enabled}
            aria-labelledby="gen-ui-enabled-title"
            aria-describedby="gen-ui-enabled-help"
            onCheckedChange={(value) => void setEnabled(value)}
          />
        </SettingRow>
      </SettingGroup>
    </SettingsContentColumn>
  )
}
