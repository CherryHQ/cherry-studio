import { useTranslation } from 'react-i18next'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import {
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

const PADDLEOCR_OCR_MODEL_OPTIONS = [
  'PP-OCRv6',
  'PP-OCRv5',
  'PaddleOCR-VL-1.5',
  'PaddleOCR-VL-1.6',
  'PaddleOCR-VL-1.8',
  'PaddleOCR-VL'
] as const
const PADDLEOCR_DOCUMENT_MODEL_OPTIONS = [
  'PaddleOCR-VL-1.5',
  'PaddleOCR-VL-1.6',
  'PaddleOCR-VL-1.8',
  'PaddleOCR-VL',
  'PP-StructureV3'
] as const

type PaddleOcrModelSettingsProps = {
  feature: 'image_to_text' | 'document_to_markdown'
  value: string
  onChange: (value: string) => void
}

export function PaddleOcrModelSettings({ feature, value, onChange }: PaddleOcrModelSettingsProps) {
  const { t } = useTranslation()

  const modelOptions = feature === 'image_to_text' ? PADDLEOCR_OCR_MODEL_OPTIONS : PADDLEOCR_DOCUMENT_MODEL_OPTIONS
  const trimmedValue = value.trim()
  const selectedValue = trimmedValue || modelOptions[0]

  return (
    <>
      <SettingRow>
        <SettingRowTitle>{t('settings.tool.file_processing.processors.paddleocr.fields.parse_model')}</SettingRowTitle>
        <Select value={selectedValue} onValueChange={onChange}>
          <SelectTrigger
            size="sm"
            aria-label={t('settings.tool.file_processing.processors.paddleocr.fields.parse_model')}
            className={cn(settingsFlatFieldClassName, 'ml-auto')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" className={settingsSelectContentClassName}>
            {modelOptions.map((model) => (
              <SelectItem key={model} value={model} className="text-sm">
                {model}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}
