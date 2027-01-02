import { AudioLines, Square, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, SegmentedControl, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { cn } from '@renderer/utils/style'
import type { InterpretationListeningState, MicrophonePermission } from '@shared/ai/interpretation'
import type { InterpretationMicrophoneSensitivity } from '@shared/data/preference/preferenceTypes'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

import { MicrophoneSettingsButton } from './MicrophoneSettingsButton'
import { RadioDot } from './RadioDot'
import { SENSITIVITY_LABELS } from './sensitivityLabels'
import { Setting, SettingPanel } from './Setting'
import { SpeakerPanel } from './SpeakerPanel'
import { SHOWN_LEVELS, type SoundLevel, useMicrophones, useMicrophoneState, useSoundLevels } from './useMicrophone'

const logger = loggerService.withContext('LiveInterpreterSettings')

const SENSITIVITIES = Object.keys(SENSITIVITY_LABELS) as InterpretationMicrophoneSensitivity[]

const TEST_ERRORS: Partial<Record<VoiceErrorReason, string>> = {
  busy: 'settings.voice.status.busy',
  microphone_permission: 'settings.voice.status.microphone_permission',
  microphone_unavailable: 'settings.voice.status.microphone_unavailable',
  microphone_unreadable: 'settings.voice.status.microphone_unreadable'
}

const save = (saving: Promise<void>) =>
  void saving.catch((error: unknown) => logger.error('Failed to save a microphone setting', error as Error))

/** Which microphone is used, and what counts as speech, next to a picture of what it hears. */
export function SoundTopic() {
  const { t } = useTranslation()
  const [deviceId, saveDeviceId] = usePreference('feature.interpretation.microphone.device_id')
  const [autoGain, saveAutoGain] = usePreference('feature.interpretation.microphone.auto_gain')
  const [sensitivity, saveSensitivity] = usePreference('feature.interpretation.microphone.sensitivity')
  const state = useMicrophoneState()
  const { levels, testing, error, start, stop } = useSoundLevels(deviceId)
  const microphones = useMicrophones(`${state?.permission} ${testing}`)
  const inUse = testing === 'running' || state?.capture === 'on'
  const sensitivityLabel = t('interpretation.settings.sensitivity')

  return (
    <div className="space-y-3">
      <SettingPanel
        title={t('settings.voice.microphone.label')}
        action={
          // During a session the microphone is in use anyway, and its level is on this page.
          (testing || state?.capture === 'off') && (
            <Button variant="outline" size="sm" onClick={() => (testing ? stop() : void start())}>
              {testing ? <Square className="size-3 fill-current" /> : <AudioLines className="size-3.5" />}
              {t(testing ? 'settings.voice.microphone.stop_test' : 'settings.voice.microphone.test')}
            </Button>
          )
        }>
        {state && <Permission permission={state.permission} />}
        {error && (
          <p role="alert" className="mb-2 flex items-center gap-2 text-sm">
            <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
            {t(TEST_ERRORS[error] ?? 'settings.voice.status.operation_failed')}
          </p>
        )}
        <div role="radiogroup" aria-label={t('settings.voice.microphone.label')} className="-mx-1 mb-2">
          <Device
            name={
              microphones?.systemDefault?.label
                ? t('interpretation.settings.microphone_system', { name: microphones.systemDefault.label })
                : t('settings.voice.microphone.system_default')
            }
            checked={deviceId === null}
            level={inUse ? levels.at(-1)?.level : undefined}
            onChoose={() => save(saveDeviceId(null))}
          />
          {microphones?.devices.map((device, index) => (
            <Device
              key={device.deviceId}
              name={device.label || t('settings.voice.microphone.unnamed', { number: index + 1 })}
              checked={deviceId === device.deviceId}
              level={inUse ? levels.at(-1)?.level : undefined}
              onChoose={() => save(saveDeviceId(device.deviceId))}
            />
          ))}
          {deviceId !== null && microphones?.devices.every((device) => device.deviceId !== deviceId) && (
            <Device name={t('interpretation.settings.microphone_missing')} checked />
          )}
        </div>
        <Setting label={t('interpretation.settings.auto_gain')} hint={t('interpretation.settings.auto_gain_hint')}>
          <Switch
            size="sm"
            aria-label={t('interpretation.settings.auto_gain')}
            checked={autoGain}
            onCheckedChange={(on) => save(saveAutoGain(on))}
          />
        </Setting>
      </SettingPanel>
      <SettingPanel title={t('interpretation.settings.speech_detection')}>
        <SoundPicture levels={levels} />
        <Setting
          label={sensitivityLabel}
          hint={t('interpretation.settings.sensitivity_hint')}
          onReset={sensitivity === 'sensitive' ? undefined : () => save(saveSensitivity('sensitive'))}>
          <SegmentedControl<InterpretationMicrophoneSensitivity>
            size="sm"
            aria-label={sensitivityLabel}
            value={sensitivity}
            options={SENSITIVITIES.map((value) => ({ value, label: t(SENSITIVITY_LABELS[value]) }))}
            onValueChange={(next) => save(saveSensitivity(next))}
          />
        </Setting>
      </SettingPanel>
      <SpeakerPanel />
    </div>
  )
}

/** Nothing where the system does not tell. */
function Permission({ permission }: { readonly permission: MicrophonePermission }) {
  const { t } = useTranslation()
  if (permission === 'unknown') return null
  if (permission === 'denied' || permission === 'restricted')
    return (
      <div role="alert" className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <span className="flex items-center gap-2">
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
          {t('interpretation.error.microphone_permission')}
        </span>
        <MicrophoneSettingsButton />
      </div>
    )
  const granted = permission === 'granted'
  return (
    <p className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
      <span aria-hidden className={cn('size-1.5 rounded-full', granted ? 'bg-success' : 'bg-muted-foreground')} />
      {t(granted ? 'interpretation.settings.microphone_allowed' : 'interpretation.settings.microphone_will_ask')}
    </p>
  )
}

interface DeviceProps {
  readonly name: string
  readonly checked: boolean
  /** Absent while the microphone is closed. Only the chosen one is ever open. */
  readonly level?: number
  /** Absent for a microphone that is not there. */
  readonly onChoose?: () => void
}

function Device({ name, checked, level, onChoose }: DeviceProps) {
  return (
    <label className="group relative flex min-h-9 cursor-pointer items-center gap-3 rounded-lg px-2 has-checked:bg-accent has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50">
      <input
        type="radio"
        name="interpreter-microphone"
        className="sr-only"
        aria-label={name}
        checked={checked}
        onChange={() => onChoose?.()}
      />
      <RadioDot />
      <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
      {checked && level !== undefined && <LevelMeter level={level} />}
    </label>
  )
}

const METER_STEPS = 14

function LevelMeter({ level }: { readonly level: number }) {
  const { t } = useTranslation()
  return (
    <span
      role="meter"
      aria-label={t('settings.voice.microphone.level')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(level * 100)}
      className="flex shrink-0 gap-0.5">
      {Array.from({ length: METER_STEPS }, (_, step) => (
        <span
          key={step}
          className={cn('h-2 w-1.5 rounded-[1px]', level * METER_STEPS > step ? 'bg-success' : 'bg-border')}
        />
      ))}
    </span>
  )
}

/** A test has no detector, so its levels say nothing about speech. */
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
    <div className="mb-2">
      <div className="flex h-24 items-end justify-end gap-0.5 overflow-hidden rounded-lg bg-muted px-2 pt-2">
        {levels.length ? (
          levels.map(({ id, level, heard }) => (
            <span
              key={id}
              aria-hidden
              className={cn('shrink-0 rounded-t-[2px]', heard ? HEARD_COLORS[heard] : 'bg-foreground/50')}
              style={{ width: `calc(${100 / SHOWN_LEVELS}% - 2px)`, height: `${Math.max(3, level * 100)}%` }}
            />
          ))
        ) : (
          <p className="m-auto pb-2 text-center text-xs text-muted-foreground">
            {t('interpretation.settings.sound_empty')}
          </p>
        )}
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
