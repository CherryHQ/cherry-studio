import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, InputNumber, Tooltip } from '@cherrystudio/ui'
import ResetIcon from '@renderer/components/icons/ResetIcon'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { useWebSearchSettings } from '@renderer/hooks/useWebSearch'
import { settingsControlClasses, settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

import { useWebSearchPersist } from '../hooks/useWebSearchPersist'
import { CompressionSettings } from './CompressionSettings'

const DEFAULT_MAX_RESULTS = 5

const BasicSettings: FC = () => {
  const { t } = useTranslation()
  const { maxResults, compressionConfig, setMaxResults } = useWebSearchSettings()
  const isMaxResultsDefault = maxResults === DEFAULT_MAX_RESULTS
  const persist = useWebSearchPersist()

  // `onBlur` fires once per edit with the normalized value, so the field needs
  // no local draft: a failed save leaves the saved value shown.
  const commitMaxResults = (value: number | null) => {
    const next = value === null ? 1 : Math.min(100, Math.max(1, Math.trunc(value)))
    if (next === maxResults) {
      return
    }
    void persist(() => setMaxResults(next), 'Failed to save web search max results')
  }

  const resetMaxResults = () => {
    void persist(() => setMaxResults(DEFAULT_MAX_RESULTS), 'Failed to reset web search max results')
  }

  return (
    <>
      <SettingRow>
        <SettingRowTitle>
          {t('settings.tool.websearch.search_max_result.label')}
          {maxResults > 20 && compressionConfig?.method === 'none' && (
            <HelpTooltip content={t('settings.tool.websearch.search_max_result.tooltip')} />
          )}
        </SettingRowTitle>
        <div className="ml-auto flex max-w-full items-center justify-end gap-2">
          {!isMaxResultsDefault && (
            <Tooltip content={t('common.reset')}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-8 text-muted-foreground hover:text-foreground"
                aria-label={t('common.reset')}
                onClick={resetMaxResults}>
                <ResetIcon size={14} />
              </Button>
            </Tooltip>
          )}
          <InputNumber
            aria-label={t('settings.tool.websearch.search_max_result.label')}
            min={1}
            max={100}
            step={1}
            value={maxResults}
            className={cn(settingsControlClasses.compact, 'h-8 text-right text-sm')}
            onBlur={commitMaxResults}
          />
        </div>
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
      <CompressionSettings />
    </>
  )
}

export default BasicSettings
