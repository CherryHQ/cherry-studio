import { useTranslation } from 'react-i18next'

import { SegmentedControl } from '@cherrystudio/ui'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { useWebSearchSettings } from '@renderer/hooks/useWebSearch'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { useWebSearchPersist } from '@renderer/pages/settings/WebSearchSettings/hooks/useWebSearchPersist'
import { DEFAULT_WEB_SEARCH_CUTOFF_LIMIT } from '@shared/data/types/webSearch'

import CutoffSettings from './CutoffSettings'

type CompressionMethod = 'none' | 'cutoff'

const CompressionSettings = () => {
  const { t } = useTranslation()
  const { compressionConfig, updateCompressionConfig } = useWebSearchSettings()
  const persist = useWebSearchPersist()

  const handleCompressionMethodChange = (value: CompressionMethod) => {
    void persist(
      () =>
        updateCompressionConfig({
          method: value,
          ...(value === 'cutoff'
            ? { cutoffLimit: compressionConfig?.cutoffLimit || DEFAULT_WEB_SEARCH_CUTOFF_LIMIT }
            : {})
        }),
      'Failed to save web search compression method'
    )
  }

  const compressionMethodOptions: Array<{ value: CompressionMethod; label: string }> = [
    { value: 'none', label: t('settings.tool.websearch.compression.method.none') },
    { value: 'cutoff', label: t('settings.tool.websearch.compression.method.cutoff') }
  ]

  return (
    <>
      <SettingRow>
        <SettingRowTitle>{t('settings.tool.websearch.compression.method.label')}</SettingRowTitle>
        <SegmentedControl<CompressionMethod>
          size="sm"
          className="ml-auto h-8 max-w-full [&_[role=radio]]:h-6.5"
          aria-label={t('settings.tool.websearch.compression.method.label')}
          value={compressionConfig?.method || 'none'}
          options={compressionMethodOptions}
          onValueChange={handleCompressionMethodChange}
        />
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
      <CutoffSettings />
    </>
  )
}

export default CompressionSettings
