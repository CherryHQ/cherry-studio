import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { ShortcutKeycaps } from '@renderer/components/ShortcutKeycaps'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

import { Setting, SettingPanel } from './Setting'

/** Everything that belongs to no other topic: how to reach the interpreter from anywhere. */
export function GeneralTopic() {
  const { t } = useTranslation()
  return (
    <SettingPanel title={t('interpretation.settings.shortcuts')} hint={t('interpretation.settings.shortcuts_hint')}>
      <Shortcut command="interpretation.toggle" label={t('settings.shortcuts.interpretation_toggle')} />
      <Shortcut command="interpretation.pause" label={t('settings.shortcuts.interpretation_pause')} />
      <Shortcut command="interpretation.focus" label={t('settings.shortcuts.interpretation_focus')} />
    </SettingPanel>
  )
}

interface Props {
  readonly command: 'interpretation.toggle' | 'interpretation.pause' | 'interpretation.focus'
  readonly label: string
}

function Shortcut({ command, label }: Props) {
  const { t } = useTranslation()
  const [{ binding, enabled }] = usePreference(`shortcut.${command}`)
  return (
    <Setting label={label}>
      <div className="flex items-center gap-2">
        {binding.length > 0 && (
          <span
            role="img"
            aria-label={formatShortcutDisplay(binding, isMac)}
            className={cn('flex items-center gap-1', !enabled && 'opacity-50')}>
            <ShortcutKeycaps binding={binding} />
          </span>
        )}
        {(!binding.length || !enabled) && (
          <span className="text-xs text-muted-foreground">
            {binding.length ? t('settings.screenshot.shortcut.disabled') : t('settings.screenshot.shortcut.unset')}
          </span>
        )}
        <Button
          variant="outline"
          size="sm"
          aria-label={`${label}: ${t('settings.screenshot.shortcut.link')}`}
          onClick={() => openSettingsTab(`/settings/shortcut?command=${command}`)}>
          {t('settings.screenshot.shortcut.link')}
        </Button>
      </div>
    </Setting>
  )
}
