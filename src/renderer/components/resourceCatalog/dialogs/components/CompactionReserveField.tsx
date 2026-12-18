import { useTranslation } from 'react-i18next'

import { InputNumber } from '@cherrystudio/ui'
import { useModelById } from '@renderer/hooks/useModel'
import type { UniqueModelId } from '@shared/data/types/model'

import { SettingsRow } from './EditDialogPages'

export function CompactionReserveField({
  modelId,
  value,
  onChange
}: {
  modelId: UniqueModelId | null
  value: number | null
  onChange: (value: number | null) => void
}) {
  const { t } = useTranslation()
  const { model } = useModelById(modelId)
  const label = t('library.config.agent.field.compaction_reserve_tokens.label')
  const warn = value !== null && model?.contextWindow != null && value >= model.contextWindow

  return (
    <SettingsRow
      label={label}
      hint={t('library.config.agent.field.compaction_reserve_tokens.help')}
      below={
        warn && (
          <div role="alert" className="text-warning text-xs">
            {t('library.config.agent.field.compaction_reserve_tokens.warning')}
          </div>
        )
      }>
      <InputNumber
        aria-label={label}
        className="w-36"
        min={0}
        clampOnBlur={false}
        value={value}
        placeholder={t('library.config.agent.field.compaction_reserve_tokens.placeholder')}
        onBlur={(next) => {
          if (next === null || (Number.isSafeInteger(next) && next >= 0)) onChange(next)
        }}
      />
    </SettingsRow>
  )
}
