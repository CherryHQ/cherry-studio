import { LoaderCircle, Mic, MonitorSpeaker, UsersRound } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { isLinux, isMac } from '@renderer/utils/platform'
import type { InterpretationSystemSoundState } from '@shared/ai/interpretation'
import type { InterpretationAudioSource } from '@shared/data/preference/preferenceTypes'

import { LevelMeter } from './LevelMeter'
import { Segments, SettingPanel } from './Setting'
import { SourceProblem, SourceStatus } from './SourceStatus'
import { SystemSettingsButton } from './SystemSettingsButton'
import { type SoundSource, useSystemSoundCheck } from './useSoundSource'

const SOURCES = [
  { value: 'microphone', icon: Mic, label: 'settings.voice.microphone.label' },
  { value: 'system', icon: MonitorSpeaker, label: 'interpretation.settings.source_system' },
  { value: 'both', icon: UsersRound, label: 'interpretation.settings.source_both' }
] as const satisfies readonly { value: InterpretationAudioSource; icon: typeof Mic; label: string }[]

interface Props {
  readonly sound: SoundSource
  readonly system: InterpretationSystemSoundState
  readonly level: number
  /** Frees the microphone, because nothing can be checked while a test uses it. */
  readonly endTest: () => Promise<void>
  readonly children?: ReactNode
}

/** The microphone, what the computer plays, or both, and whether the system allows the computer's sound. */
export function SoundSourcePanel({ sound, system, level, endTest, children }: Props) {
  const { t } = useTranslation()
  const check = useSystemSoundCheck(sound, endTest)
  const title = t('interpretation.settings.sound_source')

  return (
    <SettingPanel
      title={title}
      hint={t('interpretation.settings.sound_source_hint')}
      onReset={sound.source === 'microphone' ? undefined : () => check.choose('microphone')}>
      <Segments<InterpretationAudioSource>
        wide
        aria-label={title}
        value={sound.source}
        options={SOURCES.map(({ value, icon: Icon, label }) => ({
          value,
          disabled: value !== 'microphone' && !system.supported,
          label: (
            <>
              <Icon aria-hidden className="size-3.5 shrink-0 @max-md/settings:hidden" />
              {t(label)}
            </>
          )
        }))}
        onValueChange={check.choose}
      />
      <div className="mt-3 space-y-2 empty:hidden">
        <SystemSoundStatus uses={sound.usesSystem} system={system} level={level} check={check} />
        {check.active && <SourceStatus>{t('interpretation.settings.source_next_start')}</SourceStatus>}
      </div>
      {children}
    </SettingPanel>
  )
}

interface StatusProps {
  readonly uses: boolean
  readonly system: InterpretationSystemSoundState
  readonly level: number
  readonly check: ReturnType<typeof useSystemSoundCheck>
}

function SystemSoundStatus({ uses, system, level, check: { active, checking, error, check } }: StatusProps) {
  const { t } = useTranslation()
  if (!system.supported) {
    const reason = isMac
      ? t('interpretation.settings.system_sound_macos')
      : isLinux
        ? t('interpretation.settings.system_sound_linux')
        : t('interpretation.error.system_sound_unsupported')
    return uses ? <SourceProblem>{reason}</SourceProblem> : <SourceStatus>{reason}</SourceStatus>
  }
  if (!uses) return null
  if (checking)
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <LoaderCircle aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />
        {t('interpretation.settings.system_sound_checking')}
      </p>
    )

  // During a session the audio is in use, and a check would be refused.
  const again = !active && (
    <Button variant="outline" size="sm" onClick={() => void check()}>
      {t(isMac ? 'interpretation.settings.system_sound_check' : 'common.retry')}
    </Button>
  )
  if (error)
    return (
      <SourceProblem action={again}>
        {t(error === 'busy' ? 'interpretation.error.busy' : 'settings.voice.status.operation_failed')}
      </SourceProblem>
    )
  if (system.permission === 'denied')
    return (
      <SourceProblem
        action={
          <span className="flex flex-wrap gap-2">
            <SystemSettingsButton source="system" />
            {again}
          </span>
        }>
        {t('interpretation.error.system_sound_permission')}
      </SourceProblem>
    )
  if (system.permission === 'unknown')
    // Only macOS asks for a permission. Elsewhere nothing is unknown until an attempt has failed.
    return isMac ? (
      <SourceStatus action={again}>{t('interpretation.settings.system_sound_unchecked')}</SourceStatus>
    ) : (
      <SourceProblem action={again}>{t('interpretation.settings.system_sound_unopened')}</SourceProblem>
    )
  return (
    <>
      <SourceStatus
        allowed
        action={
          system.capture === 'on' && (
            <span className="ml-auto">
              <LevelMeter label={t('interpretation.settings.source_system')} level={level} />
            </span>
          )
        }>
        {t('interpretation.settings.system_sound_allowed')}
      </SourceStatus>
      {system.ownSound === 'included' && (
        <SourceStatus>{t('interpretation.settings.system_sound_own_included')}</SourceStatus>
      )}
    </>
  )
}
