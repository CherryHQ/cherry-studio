import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Switch } from '@cherrystudio/ui'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { useWebSearchSettings } from '@renderer/hooks/useWebSearch'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

import { useWebSearchPersist } from '../hooks/useWebSearchPersist'

export const ToolSourceSettings: FC = () => {
  const { theme } = useTheme()
  const { t } = useTranslation()
  const { modelToolsPreferred, setModelToolsPreferred } = useWebSearchSettings()
  const persist = useWebSearchPersist()

  return (
    <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
      <SettingRow className="flex-nowrap">
        <div className="min-w-0">
          <SettingRowTitle>{t('settings.tool.websearch.model_tools_preferred.label')}</SettingRowTitle>
          <SettingDescription id="web-search-tool-source-help" className="mt-1">
            {t('settings.tool.websearch.model_tools_preferred.description')}
          </SettingDescription>
        </div>
        <Switch
          aria-label={t('settings.tool.websearch.model_tools_preferred.label')}
          aria-describedby="web-search-tool-source-help"
          checked={modelToolsPreferred}
          onCheckedChange={(checked) =>
            void persist(() => setModelToolsPreferred(checked), 'Failed to save the model web-tool preference')
          }
        />
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
    </SettingGroup>
  )
}
