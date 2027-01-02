import { AudioLines, Square } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { isLinux } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import type { InterpretationListeningState, MicrophonePermission } from '@shared/ai/interpretation'
import type { InterpretationMicrophoneSensitivity } from '@shared/data/preference/preferenceTypes'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

import { LevelMeter } from './LevelMeter'
import { SENSITIVITY_LABELS } from './sensitivityLabels'
import { Segments, Setting } from './Setting'
import { SoundSourcePanel } from './SoundSourcePanel'
import { SourceProblem, SourceStatus } from './SourceStatus'
import { SystemSettingsButton } from './SystemSettingsButton'
import { SHOWN_LEVELS, type SoundLevel, useMicrophones, useMicrophoneState, useSoundLevels } from './useMicrophone'
import { useSoundSource } from './useSoundSource'

const logger = loggerService.withContext('LiveInterpreterSettings')

const DEFAULT_DEVICE = 'default'

const SENSITIVITIES = Object.keys(SENSITIVITY_LABELS) as InterpretationMicrophoneSensitivity[]

const TEST_ERRORS: Partial<Record<VoiceErrorReason, string>> = {
  busy: 'settings.voice.status.busy',
  microphone_permission: 'settings.voice.status.microphone_permission',
  microphone_unavailable: 'settings.voice.status.microphone_unavailable',
  microphone_unreadable: 'settings.voice.status.microphone_unreadable'
}

const save = (saving: Promise<void>) =>
  void saving.catch((error: unknown) => logger.error('Failed to save a microphone setting', error as Error))

/** What a session listens to, and what counts as speech, next to a picture of what it hears. */
export function SoundTopic() {
  const { t } = useTranslation()
  const [deviceId, saveDeviceId] = usePreference('feature.interpretation.microphone.device_id')
  const [autoGain, saveAutoGain] = usePreference('feature.interpretation.microphone.auto_gain')
  const [sensitivity, saveSensitivity] = usePreference('feature.interpretation.microphone.sensitivity')
  const state = useMicrophoneState()
  const sound = useSoundSource()
  const { levels, microphone, system, testing, error, start, stop } = useSoundLevels({
    deviceId,
    usesMicrophone: sound.usesMicrophone,
    systemOn: sound.system?.capture === 'on'
  })
  const microphones = useMicrophones(`${state?.permission} ${testing}`, sound.usesMicrophone && !sound.isLoading)
  const inUse = testing === 'running' || state?.capture === 'on'
  const permission = state?.permission
  // Linux retains the result of the last capture and cannot check the current permission.
  const permissionBlocked = permission === 'restricted' || (permission === 'denied' && !isLinux)
  const sensitivityLabel = t('interpretation.settings.sensitivity')
  const microphoneLabel = t('settings.voice.microphone.label')
  const systemDefault = microphones?.systemDefault?.label
  const missingDevice = deviceId !== null && microphones?.devices.every((device) => device.deviceId !== deviceId)
  if (sound.isLoading) return null

  return (
    <div className="space-y-2">
      {sound.system ? (
        <SoundSourcePanel sound={sound} system={sound.system} level={system} endTest={stop} />
      ) : (
        <Setting label={t('interpretation.settings.sound_source')}>
          <span className="text-sm text-muted-foreground">{microphoneLabel}</span>
        </Setting>
      )}
      {sound.usesMicrophone && (
        <>
          <Setting label={microphoneLabel}>
            <Select
              value={deviceId ?? DEFAULT_DEVICE}
              onValueChange={(id) => save(saveDeviceId(id === DEFAULT_DEVICE ? null : id))}>
              <SelectTrigger size="sm" aria-label={microphoneLabel}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_DEVICE}>
                  {systemDefault
                    ? t('interpretation.settings.microphone_system', { name: systemDefault })
                    : t('settings.voice.microphone.system_default')}
                </SelectItem>
                {microphones?.devices.map((device, index) => (
                  <SelectItem key={device.deviceId} value={device.deviceId}>
                    {device.label || t('settings.voice.microphone.unnamed', { number: index + 1 })}
                  </SelectItem>
                ))}
                {missingDevice && (
                  <SelectItem value={deviceId} disabled>
                    {t('interpretation.settings.microphone_missing')}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
            {inUse && <LevelMeter label={t('settings.voice.microphone.level')} level={microphone} />}
            {(testing || (state?.capture === 'off' && !permissionBlocked)) && (
              <Button variant="outline" size="sm" onClick={() => (testing ? void stop() : start())}>
                {testing ? (
                  <Square aria-hidden className="size-3 fill-current" />
                ) : (
                  <AudioLines aria-hidden className="size-3.5" />
                )}
                {t(testing ? 'settings.voice.microphone.stop_test' : 'settings.voice.microphone.test')}
              </Button>
            )}
          </Setting>
          {state && <Permission permission={state.permission} />}
          {error && !permissionBlocked && !(error === 'microphone_permission' && permission === 'denied') && (
            <SourceProblem>{t(TEST_ERRORS[error] ?? 'settings.voice.status.operation_failed')}</SourceProblem>
          )}
        </>
      )}
      <Setting label={t('interpretation.settings.auto_gain')} hint={t('interpretation.settings.auto_gain_hint')}>
        <Switch
          size="sm"
          aria-label={t('interpretation.settings.auto_gain')}
          checked={autoGain}
          onCheckedChange={(on) => save(saveAutoGain(on))}
        />
      </Setting>
      <Setting
        label={sensitivityLabel}
        hint={t('interpretation.settings.sensitivity_hint')}
        onReset={sensitivity === 'sensitive' ? undefined : () => save(saveSensitivity('sensitive'))}>
        <Segments<InterpretationMicrophoneSensitivity>
          aria-label={sensitivityLabel}
          value={sensitivity}
          options={SENSITIVITIES.map((value) => ({ value, label: t(SENSITIVITY_LABELS[value]) }))}
          onValueChange={(next) => save(saveSensitivity(next))}
        />
      </Setting>
      {(inUse || sound.system?.capture === 'on') && levels.length > 0 && <SoundPicture levels={levels} />}
    </div>
  )
}

/** Nothing where the system does not tell. */
function Permission({ permission }: { readonly permission: MicrophonePermission }) {
  const { t } = useTranslation()
  if (permission === 'unknown') return null
  if (permission === 'denied' || permission === 'restricted')
    return (
      <SourceProblem action={isLinux ? undefined : <SystemSettingsButton source="microphone" />}>
        {t('interpretation.error.microphone_permission')}
      </SourceProblem>
    )
  return permission === 'granted' ? null : (
    <SourceStatus>{t('interpretation.settings.microphone_will_ask')}</SourceStatus>
  )
}

const HEARD_COLORS = {
  speech: 'bg-success',
  noise: 'bg-warning',
  silence: 'bg-muted-foreground/40',
  'no-signal': 'bg-muted-foreground/40'
} as const satisfies Record<InterpretationListeningState, string>

function SoundPicture({ levels }: { readonly levels: readonly SoundLevel[] }) {
  const { t } = useTranslation()
  const judged = levels.some(({ heard }) => heard)
  return (
    <div>
      <div className="flex h-16 items-end justify-end gap-0.5 overflow-hidden rounded-lg bg-muted px-2 pt-2">
        {levels.map(({ id, level, heard }) => (
          <span
            key={id}
            aria-hidden
            className={cn('shrink-0 rounded-t-[2px]', heard ? HEARD_COLORS[heard] : 'bg-foreground/50')}
            style={{ width: `calc(${100 / SHOWN_LEVELS}% - 2px)`, height: `${Math.max(3, level * 100)}%` }}
          />
        ))}
      </div>
      {judged && (
        <ul className="mt-1.5 flex gap-4 text-xs text-muted-foreground">
          <Legend className="bg-success" label={t('interpretation.settings.sound_speech')} />
          <Legend className="bg-warning" label={t('interpretation.settings.sound_other')} />
        </ul>
      )}
    </div>
  )
}

function Legend({ className, label }: { readonly className: string; readonly label: string }) {
  return (
    <li className="flex items-center gap-1.5">
      <span aria-hidden className={cn('size-2 rounded-[2px]', className)} />
      {label}
    </li>
  )
}
