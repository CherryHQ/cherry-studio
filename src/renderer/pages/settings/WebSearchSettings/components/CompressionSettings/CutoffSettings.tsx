import { useTranslation } from 'react-i18next'

import { HelpTooltip, Input } from '@cherrystudio/ui'
import { SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { useWebSearchSettings } from '@renderer/hooks/useWebSearch'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { useWebSearchPersist } from '@renderer/pages/settings/WebSearchSettings/hooks/useWebSearchPersist'
import { cn } from '@renderer/utils/style'
import { DEFAULT_WEB_SEARCH_CUTOFF_LIMIT } from '@shared/data/types/webSearch'

const CutoffSettings = () => {
  const { t } = useTranslation()
  const { compressionConfig, updateCompressionConfig } = useWebSearchSettings()
  const persist = useWebSearchPersist()
  const disabled = compressionConfig?.method !== 'cutoff'

  const handleCutoffLimitChange = (value: number | null) => {
    void persist(
      () => updateCompressionConfig({ cutoffLimit: value || DEFAULT_WEB_SEARCH_CUTOFF_LIMIT }),
      'Failed to save web search cutoff limit'
    )
  }

  return (
    <SettingRow>
      <SettingRowTitle className={cn(disabled && 'text-foreground-tertiary')}>
        {t('settings.tool.websearch.compression.cutoff.limit.label')}
        <HelpTooltip content={t('settings.tool.websearch.compression.cutoff.limit.tooltip')} />
      </SettingRowTitle>
      <Input
        aria-label={t('settings.tool.websearch.compression.cutoff.limit.label')}
        placeholder={t('settings.tool.websearch.compression.cutoff.limit.placeholder')}
        value={compressionConfig?.cutoffLimit === undefined ? '' : compressionConfig.cutoffLimit}
        disabled={disabled}
        className={cn(settingsControlClasses.compact, 'ml-auto h-8 text-right')}
        onChange={(e) => {
          const value = e.target.value
          if (value === '') {
            handleCutoffLimitChange(DEFAULT_WEB_SEARCH_CUTOFF_LIMIT)
          } else if (!Number.isNaN(Number(value)) && Number(value) > 0) {
            handleCutoffLimitChange(Number(value))
          }
        }}
      />
    </SettingRow>
  )
}

export default CutoffSettings
