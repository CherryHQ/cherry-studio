import { Fragment, type SetStateAction, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Checkbox,
  HelpTooltip,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'
import type { FileProcessorCapabilityOverride } from '@shared/data/preference/preferenceTypes'
import {
  type DocumentToMarkdownCapability,
  MINERU_EXTRA_FORMATS,
  MINERU_LANGUAGES,
  MINERU_MODEL_VERSIONS,
  MineruPageRangesSchema
} from '@shared/data/presets/fileProcessing'

type Props = {
  capability: DocumentToMarkdownCapability
  onChange: <K extends keyof FileProcessorCapabilityOverride>(
    field: K,
    value: SetStateAction<FileProcessorCapabilityOverride[K]>
  ) => Promise<boolean>
}

export function MineruSettings({ capability, onChange }: Props) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<string>()
  const [invalid, setInvalid] = useState(false)
  const pages = draft ?? capability.pageRanges ?? ''
  const formats = capability.extraFormats ?? []
  const divider = <SettingDivider className={settingsFlatDividerClassName} />
  const savePages = async (value: string) => {
    const result = MineruPageRangesSchema.safeParse(value)
    setInvalid(!result.success)
    if (!result.success) return
    const normalized = result.data.replace(/\s/g, '') || undefined
    if (normalized !== capability.pageRanges) await onChange('pageRanges', normalized)
    setDraft(undefined)
  }
  const switches = [
    ['isOcr', t('settings.tool.file_processing.processors.mineru.fields.ocr'), false],
    ['enableFormula', t('settings.tool.file_processing.processors.mineru.fields.formula'), true],
    ['enableTable', t('settings.tool.file_processing.processors.mineru.fields.table'), true],
    ['keepExtractedImages', t('settings.tool.file_processing.processors.mineru.fields.images'), true]
  ] as const
  const selects = [
    ['modelId', t('settings.tool.file_processing.processors.mineru.fields.model'), MINERU_MODEL_VERSIONS],
    ['language', t('common.language'), MINERU_LANGUAGES]
  ] as const
  return (
    <>
      {selects.map(([field, label, options]) => (
        <Fragment key={field}>
          <SettingRow>
            <SettingRowTitle>{label}</SettingRowTitle>
            <Select value={capability[field] ?? options[0]} onValueChange={(value) => void onChange(field, value)}>
              <SelectTrigger size="sm" className={cn(settingsControlClasses.inlineText, 'ml-auto')} aria-label={label}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end" className={settingsSelectContentClassName}>
                {options.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          {divider}
        </Fragment>
      ))}
      {switches.map(([field, label, fallback]) => (
        <Fragment key={field}>
          <SettingRow>
            <SettingRowTitle>{label}</SettingRowTitle>
            <Switch
              aria-label={label}
              checked={capability[field] ?? fallback}
              onCheckedChange={(checked) => void onChange(field, checked)}
            />
          </SettingRow>
          {divider}
        </Fragment>
      ))}
      <SettingRow>
        <div>
          <SettingRowTitle>{t('settings.tool.file_processing.processors.mineru.fields.pages')}</SettingRowTitle>
          <p className="text-xs text-muted-foreground">
            {t('settings.tool.file_processing.processors.mineru.fields.scope')}
          </p>
          {invalid ? (
            <p role="alert" className="text-xs text-destructive">
              {t('settings.tool.file_processing.processors.mineru.fields.invalid')}
            </p>
          ) : null}
        </div>
        <div className={cn(settingsControlClasses.inlineText, 'ml-auto flex items-center gap-2')}>
          <Input
            aria-label={t('settings.tool.file_processing.processors.mineru.fields.pages')}
            aria-invalid={invalid}
            className="h-8 flex-1 text-left"
            placeholder="1-5, 8"
            value={pages}
            onChange={(event) => {
              setDraft(event.target.value)
              setInvalid(false)
            }}
            onBlur={() => void savePages(pages)}
          />
          <Button
            onMouseDown={(event) => event.preventDefault()}
            className="h-8"
            variant="outline"
            disabled={!pages}
            onClick={() => void savePages('')}>
            {t('common.clear')}
          </Button>
        </div>
      </SettingRow>
      {divider}
      <SettingRow>
        <SettingRowTitle>
          {t('settings.tool.file_processing.processors.mineru.fields.formats')}
          <HelpTooltip content={t('settings.tool.file_processing.processors.mineru.fields.retained')} />
        </SettingRowTitle>
        <div className="ml-auto flex flex-wrap gap-3">
          {MINERU_EXTRA_FORMATS.map((format) => (
            <label key={format} className="flex items-center gap-1 text-sm">
              <Checkbox
                checked={formats.includes(format)}
                onCheckedChange={(checked) =>
                  void onChange('extraFormats', (previous = []) =>
                    checked ? [...new Set([...previous, format])] : previous.filter((item) => item !== format)
                  )
                }
              />
              {format}
            </label>
          ))}
        </div>
      </SettingRow>
      {divider}
    </>
  )
}
