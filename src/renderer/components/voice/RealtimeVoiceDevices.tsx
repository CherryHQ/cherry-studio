import { useTranslation } from 'react-i18next'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { getRealtimeCapabilities } from '@cherrystudio/voice-runtime/catalog'
import type { VoiceVendorId } from '@cherrystudio/voice-runtime/contracts'
import { settingsControlClasses } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { appLanguageOptions } from '@renderer/i18n/languages'

const CALL_LANGUAGES = [...new Set(appLanguageOptions.map(({ value }) => new Intl.Locale(value).language))]
const FOLLOW_INTERFACE = '__interface__'

export function RealtimeVoicePreferences({
  vendorId,
  modelId,
  compact = false,
  savePreference
}: {
  vendorId?: VoiceVendorId
  modelId?: string
  compact?: boolean
  savePreference: (write: () => Promise<void>) => void
}) {
  const { t, i18n } = useTranslation()
  const [language, setLanguage] = usePreference('feature.voice.realtime.language')
  const [sensitivity, setSensitivity] = usePreference('feature.voice.realtime.vad_eagerness')
  const [noiseReduction, setNoiseReduction] = usePreference('feature.voice.realtime.noise_reduction')
  const capabilities = vendorId && getRealtimeCapabilities(vendorId, modelId)
  if (
    !capabilities ||
    !(capabilities.supportsLanguage || capabilities.supportsVadEagerness || capabilities.supportsNoiseReduction)
  )
    return null
  const locale = i18n.resolvedLanguage ?? i18n.language
  const names = new Intl.DisplayNames(locale, { type: 'language' })
  const follow = t('settings.voice.language.follow_interface', { language: names.of(new Intl.Locale(locale).language) })
  const languageLabel = t('settings.voice.realtime.language')
  const sensitivityLabel = t('settings.voice.realtime.vad_sensitivity')
  const rowClass = compact ? 'grid min-w-0 gap-1.5 justify-stretch' : 'scroll-mt-6 gap-3'
  const trigger = {
    size: 'sm',
    variant: compact ? 'default' : 'ghost',
    className: compact ? 'w-full min-w-0' : settingsControlClasses.select
  } as const

  return (
    <>
      {capabilities.supportsLanguage && (
        <>
          {!compact && <SettingDivider />}
          <SettingRow className={rowClass}>
            <SettingRowTitle>{languageLabel}</SettingRowTitle>
            <Select
              value={language || FOLLOW_INTERFACE}
              onValueChange={(value) => savePreference(() => setLanguage(value === FOLLOW_INTERFACE ? '' : value))}>
              <SelectTrigger {...trigger} aria-label={languageLabel}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={FOLLOW_INTERFACE}>{follow}</SelectItem>
                <SelectItem value="auto">{t('settings.voice.language.auto_detect')}</SelectItem>
                {language && language !== 'auto' && !CALL_LANGUAGES.includes(language) && (
                  <SelectItem value={language}>{language}</SelectItem>
                )}
                {CALL_LANGUAGES.map((code) => (
                  <SelectItem key={code} value={code}>
                    {names.of(code)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
        </>
      )}
      {capabilities.supportsVadEagerness && (
        <>
          {!compact && <SettingDivider />}
          <SettingRow className={rowClass}>
            <SettingRowTitle>{sensitivityLabel}</SettingRowTitle>
            <Select
              value={sensitivity}
              onValueChange={(value) =>
                savePreference(() => setSensitivity(value === 'low' || value === 'high' ? value : 'auto'))
              }>
              <SelectTrigger {...trigger} aria-label={sensitivityLabel}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="low">{t('settings.voice.realtime.vad_low')}</SelectItem>
                <SelectItem value="auto">{t('settings.voice.automatic')}</SelectItem>
                <SelectItem value="high">{t('settings.voice.realtime.vad_high')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
        </>
      )}
      {capabilities.supportsNoiseReduction && (
        <>
          {!compact && <SettingDivider />}
          <SettingRow className={rowClass}>
            <SettingRowTitle>{t('settings.voice.realtime.noise_reduction')}</SettingRowTitle>
            <Select
              value={noiseReduction}
              onValueChange={(value) =>
                savePreference(() => setNoiseReduction(value === 'far_field' ? 'far_field' : 'near_field'))
              }>
              <SelectTrigger {...trigger} aria-label={t('settings.voice.realtime.noise_reduction')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="near_field">{t('settings.voice.realtime.near_field')}</SelectItem>
                <SelectItem value="far_field">{t('settings.voice.realtime.far_field')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
        </>
      )}
      {compact && <p className="text-xs text-muted-foreground">{t('settings.voice.realtime.next_call')}</p>}
    </>
  )
}
