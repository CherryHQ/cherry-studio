import { useTranslation } from 'react-i18next'

import { HelpTooltip, Switch } from '@cherrystudio/ui'
import { SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { TimeOfDayInput } from '@renderer/components/TimeOfDayInput'

import { DataSettingsSelect } from './DataSettingsSelect'

const backupLabels = {
  local: {
    interval: 'settings.data.local.autoSync.label',
    off: 'settings.data.local.autoSync.off',
    minute: 'settings.data.local.minute_interval',
    hour: 'settings.data.local.hour_interval',
    retention: 'settings.data.local.maxBackups.label',
    unlimited: 'settings.data.local.maxBackups.unlimited'
  },
  webdav: {
    interval: 'settings.data.webdav.autoSync.label',
    off: 'settings.data.webdav.autoSync.off',
    minute: 'settings.data.webdav.minute_interval',
    hour: 'settings.data.webdav.hour_interval',
    retention: 'settings.data.webdav.maxBackups',
    unlimited: 'settings.data.local.maxBackups.unlimited'
  },
  s3: {
    interval: 'settings.data.s3.autoSync.label',
    off: 'settings.data.s3.autoSync.off',
    minute: 'settings.data.s3.autoSync.minute',
    hour: 'settings.data.s3.autoSync.hour',
    retention: 'settings.data.s3.maxBackups.label',
    unlimited: 'settings.data.s3.maxBackups.unlimited'
  }
} as const

interface BackupSelectRowProps {
  backend: keyof typeof backupLabels
  id?: string
  value: number
  onChange: (value: number) => void
  disabled?: boolean
}

export function BackupIntervalRow({
  backend,
  id,
  value,
  onChange,
  disabled,
  canEnable = true
}: BackupSelectRowProps & { canEnable?: boolean }) {
  const { t } = useTranslation()
  const strings = backupLabels[backend]
  const label = t(strings.interval)
  const options = [
    { label: t(strings.off), value: 0 },
    ...[1, 5, 15, 30].map((count) => ({ label: t(strings.minute, { count }), value: count, disabled: !canEnable })),
    ...[1, 2, 6, 12, 24].map((count) => ({
      label: t(strings.hour, { count }),
      value: count * 60,
      disabled: !canEnable
    }))
  ]

  return (
    <SettingRow id={id} className="scroll-mt-6">
      <SettingRowTitle className={disabled ? 'text-foreground-disabled' : undefined}>{label}</SettingRowTitle>
      <DataSettingsSelect label={label} value={value} onChange={onChange} disabled={disabled} options={options} />
    </SettingRow>
  )
}

export function BackupSyncStartRow({
  id,
  value,
  onChange,
  disabled
}: {
  id?: string
  value: number | null
  onChange: (value: number | null) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const label = t('settings.data.backup.syncStart.label')
  return (
    <SettingRow id={id} className="scroll-mt-6">
      <SettingRowTitle className={disabled ? 'text-foreground-disabled' : undefined}>
        {label}
        <HelpTooltip content={t('settings.data.backup.syncStart.help')} />
      </SettingRowTitle>
      <TimeOfDayInput aria-label={label} value={value} onChange={onChange} disabled={disabled} />
    </SettingRow>
  )
}

export function BackupRetentionRow({ backend, id, value, onChange, disabled }: BackupSelectRowProps) {
  const { t } = useTranslation()
  const strings = backupLabels[backend]
  const label = t(strings.retention)
  const options = [
    { label: t(strings.unlimited), value: 0 },
    ...[1, 3, 5, 10, 20, 50].map((count) => ({ label: String(count), value: count }))
  ]

  return (
    <SettingRow id={id} className="scroll-mt-6">
      <SettingRowTitle className={disabled ? 'text-foreground-disabled' : undefined}>{label}</SettingRowTitle>
      <DataSettingsSelect label={label} value={value} onChange={onChange} disabled={disabled} options={options} />
    </SettingRow>
  )
}

export function CompactBackupRow({
  checked,
  onChange,
  disabled
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const label = t('settings.data.backup.skip_file_data_title')
  return (
    <SettingRow>
      <SettingRowTitle className={disabled ? 'text-foreground-disabled' : undefined}>
        {label}
        <HelpTooltip content={t('settings.data.backup.skip_file_data_help')} />
      </SettingRowTitle>
      <Switch className="ml-auto" aria-label={label} checked={checked} onCheckedChange={onChange} disabled={disabled} />
    </SettingRow>
  )
}
