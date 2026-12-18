import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SegmentedControl } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

import { settingsFlatDividerClassName, settingsFlatGroupClassName } from './settingsStyles'

export function InterfaceModeControl({ labelledBy, size }: { labelledBy: string; size?: 'sm' | 'default' }) {
  const { t } = useTranslation()
  const [mode, setMode] = usePreference('ui.mode', { optimistic: false })
  const [isSaving, setIsSaving] = useState(false)

  return (
    <SegmentedControl<'efficiency' | 'minimal'>
      aria-labelledby={labelledBy}
      size={size}
      className="shrink-0"
      disabled={isSaving}
      value={mode}
      options={[
        { value: 'efficiency', label: t('settings.labs.efficiency') },
        { value: 'minimal', label: t('settings.labs.minimal') }
      ]}
      onValueChange={async (value) => {
        setIsSaving(true)
        try {
          await setMode(value)
        } catch {
          toast.error(t('settings.labs.save_error'))
        } finally {
          setIsSaving(false)
        }
      }}
    />
  )
}

export function LabsSettings() {
  const { t } = useTranslation()
  const [isTabStyleConnected, setIsTabStyleConnected] = usePreference('ui.tabs.connected')

  return (
    <SettingsContentColumn>
      <SettingsPageHeader title={t('settings.labs.title')} className="mb-3" />
      <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-labs-interface-mode">
          <div>
            <SettingRowTitle id="interface-mode-label">{t('settings.labs.mode')}</SettingRowTitle>
            <SettingDescription className="mt-1">{t('settings.labs.description')}</SettingDescription>
          </div>
          <div className="ml-auto shrink-0">
            <InterfaceModeControl labelledBy="interface-mode-label" size="sm" />
          </div>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-labs-tab-style">
          <SettingRowTitle id="tab-style-label">{t('settings.labs.tab_style')}</SettingRowTitle>
          <SegmentedControl<'floating' | 'connected'>
            aria-labelledby="tab-style-label"
            size="sm"
            className="ml-auto shrink-0"
            value={isTabStyleConnected ? 'connected' : 'floating'}
            options={[
              { value: 'floating', label: t('settings.labs.tab_style.floating') },
              { value: 'connected', label: t('settings.labs.tab_style.connected') }
            ]}
            onValueChange={(value) =>
              void setIsTabStyleConnected(value === 'connected').catch(() => toast.error(t('common.save_failed')))
            }
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </SettingsContentColumn>
  )
}
