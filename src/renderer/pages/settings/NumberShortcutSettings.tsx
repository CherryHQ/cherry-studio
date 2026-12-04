import { useTranslation } from 'react-i18next'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { SettingRow } from '@renderer/components/SettingsPrimitives'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import type { NumberShortcutMode } from '@renderer/utils/numberShortcuts'
import { isMac } from '@renderer/utils/platform'

export function NumberShortcutSettings({
  mode,
  saving,
  onChange
}: {
  mode: NumberShortcutMode | 'custom'
  saving: boolean
  onChange: (mode: NumberShortcutMode) => void
}) {
  const { t } = useTranslation()
  const primary = isMac ? '⌘' : 'Ctrl+'
  const secondary = isMac ? '⌃' : 'Alt+'
  const conversationLabel = `${primary} 1–9 ${t('settings.shortcuts.number_keys.conversations')}`
  const tabLabel = `${primary} 1–9 ${t('settings.shortcuts.number_keys.tabs')}`
  return (
    <SettingRow id="setting-shortcut-number-keys" className="scroll-mt-6">
      <div className="min-w-0">
        <div className="text-[14px] text-foreground">{t('settings.shortcuts.number_keys.title')}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {mode === 'custom'
            ? t('settings.shortcuts.number_keys.custom_description')
            : mode === 'off'
              ? t('settings.shortcuts.number_keys.off_description')
              : t('settings.shortcuts.number_keys.description', {
                  conversations: `${mode === 'conversation' ? primary : secondary} 1–9`,
                  tabs: `${mode === 'tab' ? primary : secondary} 1–9`
                })}
        </div>
      </div>
      <Select
        value={mode}
        disabled={saving}
        onValueChange={(value) => {
          if (value === 'conversation' || value === 'tab' || value === 'off') onChange(value)
        }}>
        <SelectTrigger
          variant="ghost"
          size="sm"
          className={settingsControlClasses.select}
          aria-label={t('settings.shortcuts.number_keys.title')}>
          <SelectValue>
            {mode === 'conversation'
              ? conversationLabel
              : mode === 'tab'
                ? tabLabel
                : mode === 'off'
                  ? t('settings.shortcuts.number_keys.off')
                  : t('settings.shortcuts.number_keys.custom')}
          </SelectValue>
        </SelectTrigger>
        <SelectContent align="end" position="popper">
          <SelectItem value="tab">{tabLabel}</SelectItem>
          <SelectItem value="conversation">{conversationLabel}</SelectItem>
          <SelectItem value="off">{t('settings.shortcuts.number_keys.off')}</SelectItem>
        </SelectContent>
      </Select>
    </SettingRow>
  )
}
