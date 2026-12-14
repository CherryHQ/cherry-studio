import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

import { dataSettingsSelectContentClassName } from './dataSettingsStyles'

interface DataSettingsSelectProps {
  label: string
  value: number
  onChange: (value: number) => void
  options: { label: string; value: number; disabled?: boolean }[]
  disabled?: boolean
}

export function DataSettingsSelect({ label, value, onChange, options, disabled }: DataSettingsSelectProps) {
  return (
    <Select value={String(value)} onValueChange={(value) => onChange(Number(value))} disabled={disabled}>
      <SelectTrigger
        size="sm"
        className={cn('ml-auto', settingsControlClasses.compact)}
        aria-label={label}
        disabled={disabled}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={dataSettingsSelectContentClassName}>
        {options.map(({ label, value, disabled }) => (
          <SelectItem key={value} value={String(value)} disabled={disabled}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
