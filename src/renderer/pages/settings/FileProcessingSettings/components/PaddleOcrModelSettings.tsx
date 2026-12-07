import { useTranslation } from 'react-i18next'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'

const PADDLEOCR_OCR_MODEL_OPTIONS = [
  'PP-OCRv6',
  'PP-OCRv5',
  'PaddleOCR-VL-1.5',
  'PaddleOCR-VL-1.6',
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
    <div className="flex flex-col gap-3 border-t border-border-subtle pt-4">
      <SettingRow className="items-center gap-4 py-0">
        <SettingRowTitle className="w-24 shrink-0">
          {t('settings.tool.file_processing.processors.paddleocr.fields.parse_model')}
        </SettingRowTitle>
        <Select value={selectedValue} onValueChange={onChange}>
          <SelectTrigger
            variant="ghost"
            size="sm"
            aria-label={t('settings.tool.file_processing.processors.paddleocr.fields.parse_model')}
            className={settingsControlClasses.select}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" className="w-56">
            {modelOptions.map((model) => (
              <SelectItem key={model} value={model} className="text-sm">
                {model}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
    </div>
  )
}
