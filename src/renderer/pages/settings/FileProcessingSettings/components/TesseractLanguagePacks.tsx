import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { Combobox, type ComboboxOption } from '@cherrystudio/ui'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { settingsFlatDividerClassName, settingsFlatFieldClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

type TesseractLanguagePacksProps = {
  options: ComboboxOption[]
  selectedLanguages: string[]
  onChange: (value: string | string[]) => void
}

export function TesseractLanguagePacks({ options, selectedLanguages, onChange }: TesseractLanguagePacksProps) {
  const { t } = useTranslation()
  const renderSelectedLanguages = useCallback(
    (selectedValue: string | string[], availableOptions: ComboboxOption[]) => {
      const selectedValues = Array.isArray(selectedValue) ? selectedValue : []
      if (selectedValues.length === 0) return <span className="text-muted-foreground">{t('common.select')}</span>

      const firstValue = selectedValues[0]
      const firstOption = availableOptions.find((option) => option.value === firstValue)

      return (
        <div className="flex min-w-0 items-center gap-1">
          <span className="truncate rounded bg-primary/10 px-2 py-0.5 text-xs text-primary">
            {firstOption?.label ?? firstValue}
          </span>
          {selectedValues.length > 1 && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              +{selectedValues.length - 1}
            </span>
          )}
        </div>
      )
    },
    [t]
  )

  return (
    <>
      <SettingRow>
        <SettingRowTitle>{t('settings.tool.file_processing.fields.languages')}</SettingRowTitle>
        <div className={cn(settingsFlatFieldClassName, 'ml-auto')}>
          <Combobox
            multiple
            width="100%"
            aria-label={t('settings.tool.file_processing.fields.languages')}
            className="h-8 bg-transparent dark:bg-input/30"
            popoverAlign="end"
            value={selectedLanguages}
            options={options}
            onChange={onChange}
            renderValue={renderSelectedLanguages}
            searchable={false}
            placeholder={t('common.select')}
            emptyText={t('common.no_results')}
          />
        </div>
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}
