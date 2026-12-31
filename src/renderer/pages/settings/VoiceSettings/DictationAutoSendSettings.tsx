import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { HelpTooltip, InputNumber, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { AUTO_SEND_SILENCE_MS, clampAutoSendSilence } from '@renderer/services/voice'
import { cn } from '@renderer/utils/style'

export function DictationAutoSendSettings({ disabled = false }: { disabled?: boolean }) {
  const { t } = useTranslation()
  const [enabled, setEnabled] = usePreference('feature.voice.dictation.auto_send_enabled')
  const [silenceMs, setSilenceMs] = usePreference('feature.voice.dictation.auto_send_silence_ms')
  const [saveFailed, setSaveFailed] = useState(false)
  const silenceDisabled = disabled || !enabled
  const save = (write: () => Promise<void>) => {
    setSaveFailed(false)
    return write().catch(() => setSaveFailed(true))
  }

  return (
    <>
      <SettingRow id="setting-voice-dictation-auto-send" className="scroll-mt-6">
        <div>
          <SettingRowTitle className={cn('gap-1', disabled && 'text-muted-foreground')}>
            <span>{t('settings.voice.auto_send.label')}</span>
            <HelpTooltip content={t('settings.voice.auto_send.description')} placement="right" />
          </SettingRowTitle>
          {saveFailed && (
            <span role="alert" className="text-error">
              {t('common.save_failed')}
            </span>
          )}
        </div>
        <Switch
          disabled={disabled}
          aria-label={t('settings.voice.auto_send.label')}
          checked={enabled}
          onCheckedChange={(value) => void save(() => setEnabled(value))}
        />
      </SettingRow>
      <div className="mt-2 mb-1 rounded-lg border border-border">
        <SettingRow id="setting-voice-dictation-auto-send-silence" className="scroll-mt-6 px-4 py-2.5">
          <SettingRowTitle className={cn(silenceDisabled && 'text-muted-foreground')}>
            {t('settings.voice.auto_send.silence')}
          </SettingRowTitle>
          <InputNumber
            disabled={silenceDisabled}
            className={cn(settingsControlClasses.compact, 'ml-auto h-8 text-right')}
            aria-label={t('settings.voice.auto_send.silence')}
            min={AUTO_SEND_SILENCE_MS.min / 1000}
            max={AUTO_SEND_SILENCE_MS.max / 1000}
            step={AUTO_SEND_SILENCE_MS.step / 1000}
            value={clampAutoSendSilence(silenceMs) / 1000}
            onBlur={async (value) => {
              if (value !== null) await save(() => setSilenceMs(clampAutoSendSilence(Math.round(value * 1000))))
            }}
          />
        </SettingRow>
      </div>
    </>
  )
}
