import { Headphones, Info, TriangleAlert, Volume2 } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { useSpokenState } from '@renderer/components/interpretation/spoken/useSpokenState'
import { UNKNOWN_DEFAULT_OUTPUT } from '@renderer/services/voice'
import { directionsOf } from '@shared/utils/interpretationSetup'

import { DeviceOption } from './DeviceOption'
import { useLanguageName } from './LanguagePairPicker'
import { Setting, SettingPanel, SettingSlider } from './Setting'
import { SpokenVoice } from './SpokenVoice'
import { useInterpreterSession, useInterpreterSetup } from './useInterpreterSetup'
import { type SpokenOutputs, useSpokenOutputs } from './useSpokenOutput'
import { useSpokenSample } from './useSpokenSample'

const logger = loggerService.withContext('LiveInterpreterSettings')

const SPEED = { min: 0.75, max: 1.5, step: 0.05, usual: 1 }
const USUAL_VOLUME = 80

const save = (saving: Promise<void>) =>
  void saving.catch((error: unknown) => logger.error('Failed to save a setting of the voice', error as Error))

/** Whether translations are read aloud, by which voice, and where the sound comes out. */
export function SpokenTopic() {
  const { t } = useTranslation()
  const setup = useInterpreterSetup()
  const { pair } = useInterpreterSession(setup)
  const [enabled, saveEnabled] = usePreference('feature.interpretation.spoken.enabled')
  const [voices, saveVoices] = usePreference('feature.interpretation.spoken.voices')
  const [speed, saveSpeed] = usePreference('feature.interpretation.spoken.speed')
  const [volume, saveVolume] = usePreference('feature.interpretation.spoken.volume')
  const [chosenOutput, saveChosenOutput] = usePreference('feature.interpretation.spoken.device_id')
  const [headphones, saveHeadphones] = usePreference('feature.interpretation.spoken.headphones')
  const [catchUp, saveCatchUp] = usePreference('feature.interpretation.spoken.catch_up')
  const [speedDraft, setSpeedDraft] = useState<number>()
  const [volumeDraft, setVolumeDraft] = useState<number>()
  const outputs = useSpokenOutputs(chosenOutput)
  const sample = useSpokenSample(outputs?.current, volumeDraft ?? volume)

  const output = outputs?.current
  const markable = Boolean(output) && output !== UNKNOWN_DEFAULT_OUTPUT
  const worn = Boolean(output && headphones.includes(output))
  const languages = [...new Set(directionsOf(pair).map(({ target }) => target))]

  return (
    <div className="space-y-3">
      <section
        aria-label={t('interpretation.settings.spoken.enabled')}
        className="min-w-0 space-y-2 rounded-xl border border-border-subtle px-4 py-3">
        <Setting
          label={t('interpretation.settings.spoken.enabled')}
          hint={t('interpretation.settings.spoken.enabled_hint')}>
          <Switch
            size="sm"
            aria-label={t('interpretation.settings.spoken.enabled')}
            checked={enabled}
            onCheckedChange={(on) => save(saveEnabled(on))}
          />
        </Setting>
        {enabled && outputs && <Notices outputMissing={output === null} worn={worn} />}
      </section>

      <SettingPanel
        title={t('interpretation.settings.spoken.voices')}
        hint={t('interpretation.settings.spoken.voices_hint')}>
        {languages.map((language) => (
          <SpokenVoice
            key={language}
            language={language}
            choice={voices[language]}
            sample={output ? sample : undefined}
            onChoose={(choice) => {
              const { [language]: _, ...others } = voices
              save(saveVoices(choice === undefined ? others : { ...others, [language]: choice }))
            }}
          />
        ))}
        {sample.problem && (
          <Notice urgent>
            {t(
              sample.problem === 'busy'
                ? 'interpretation.settings.spoken.sample_busy'
                : 'interpretation.settings.spoken.sample_failed'
            )}
          </Notice>
        )}
        <Setting
          label={t('settings.voice.speech.speed')}
          onReset={speed === SPEED.usual ? undefined : () => save(saveSpeed(SPEED.usual))}>
          <SettingSlider
            label={t('settings.voice.speech.speed')}
            unit="×"
            min={SPEED.min}
            max={SPEED.max}
            step={SPEED.step}
            value={speedDraft ?? speed}
            onPreview={setSpeedDraft}
            onSave={(next) => {
              setSpeedDraft(undefined)
              save(saveSpeed(next))
            }}
          />
        </Setting>
        <Setting
          label={t('interpretation.settings.spoken.volume')}
          onReset={volume === USUAL_VOLUME ? undefined : () => save(saveVolume(USUAL_VOLUME))}>
          <SettingSlider
            label={t('interpretation.settings.spoken.volume')}
            unit="%"
            min={0}
            max={100}
            value={volumeDraft ?? volume}
            onPreview={setVolumeDraft}
            onSave={(next) => {
              setVolumeDraft(undefined)
              save(saveVolume(next))
            }}
          />
        </Setting>
      </SettingPanel>

      <SettingPanel title={t('interpretation.settings.spoken.output')}>
        <OutputList outputs={outputs} chosen={chosenOutput} onChoose={(deviceId) => save(saveChosenOutput(deviceId))} />
        <Setting
          label={t('interpretation.settings.spoken.headphones')}
          hint={t('interpretation.settings.spoken.headphones_hint')}>
          <Switch
            size="sm"
            aria-label={t('interpretation.settings.spoken.headphones')}
            disabled={!markable}
            checked={worn}
            onCheckedChange={(on) => {
              if (!output) return
              const others = headphones.filter((deviceId) => deviceId !== output)
              save(saveHeadphones(on ? [...others, output] : others))
            }}
          />
        </Setting>
        {output === UNKNOWN_DEFAULT_OUTPUT && (
          <p className="text-xs text-muted-foreground">{t('interpretation.settings.spoken.headphones_unknown')}</p>
        )}
      </SettingPanel>

      <SettingPanel title={t('interpretation.settings.spoken.behind')}>
        <Setting
          label={t('interpretation.settings.spoken.catch_up')}
          hint={t('interpretation.settings.spoken.catch_up_hint')}>
          <Switch
            size="sm"
            aria-label={t('interpretation.settings.spoken.catch_up')}
            checked={catchUp}
            onCheckedChange={(on) => save(saveCatchUp(on))}
          />
        </Setting>
      </SettingPanel>
    </div>
  )
}

interface NoticeProps {
  /** Something does not work, unlike a fact that people should know. */
  readonly urgent?: boolean
  readonly children: ReactNode
}

function Notice({ urgent, children }: NoticeProps) {
  const Icon = urgent ? TriangleAlert : Info
  return (
    <p role={urgent ? 'alert' : 'note'} className="flex items-start gap-2 text-sm">
      <Icon aria-hidden className={urgent ? 'mt-0.5 size-4 shrink-0 text-warning' : 'mt-0.5 size-4 shrink-0'} />
      {children}
    </p>
  )
}

interface NoticesProps {
  readonly outputMissing: boolean
  readonly worn: boolean
}

/** What is being read, or why nothing is, and what reading aloud costs. */
function Notices({ outputMissing, worn }: NoticesProps) {
  const { t } = useTranslation()
  const nameOf = useLanguageName()
  const session = useCaptionSession()
  const { reading, problem, hearsRoomAndCall } = useSpokenState() ?? {}
  if (problem?.reason === 'hears-own-sound')
    return <Notice urgent>{t('interpretation.settings.spoken.system_sound')}</Notice>
  if (outputMissing) return <Notice urgent>{t('interpretation.settings.spoken.output_missing_notice')}</Notice>

  // Another session can use the same IDs for its sentences.
  const isCurrent = session && 'sessionId' in session.state && session.state.sessionId === reading?.sessionId
  const isRead = reading && isCurrent && reading.toMs === undefined
  const segment = isRead ? session.segments.find(({ id }) => id === reading.segmentId) : undefined
  return (
    <>
      {problem?.reason === 'voice-failed' && (
        <Notice urgent>
          {t('interpretation.settings.spoken.voice_failed', { language: nameOf(problem.language) })}
        </Notice>
      )}
      {problem?.reason === 'not-played' && <Notice urgent>{t('interpretation.settings.spoken.not_played')}</Notice>}
      {!worn && <Notice>{t('interpretation.settings.spoken.microphone_silent')}</Notice>}
      {!worn && hearsRoomAndCall && (
        <p role="note" className="flex items-start gap-2 text-sm font-medium">
          <Headphones aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          {t('interpretation.settings.spoken.headphones_recommended')}
        </p>
      )}
      {segment && (
        <p role="status" className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
          <Volume2 aria-hidden className="size-4 shrink-0 text-success" />
          <span lang={segment.translation.lang} className="truncate">
            {segment.translation.settled}
          </span>
        </p>
      )}
    </>
  )
}

interface OutputListProps {
  readonly outputs?: SpokenOutputs
  readonly chosen: string | null
  readonly onChoose: (deviceId: string | null) => void
}

function OutputList({ outputs, chosen, onChoose }: OutputListProps) {
  const { t } = useTranslation()
  const group = 'interpreter-output'
  const systemName = outputs?.devices.find(({ deviceId }) => deviceId === outputs.systemDefault)?.label
  return (
    <div role="radiogroup" aria-label={t('interpretation.settings.spoken.output')} className="-mx-1 mb-2">
      <DeviceOption
        group={group}
        name={
          systemName
            ? t('interpretation.settings.microphone_system', { name: systemName })
            : t('settings.voice.microphone.system_default')
        }
        checked={chosen === null}
        onChoose={() => onChoose(null)}
      />
      {outputs?.devices.map(({ deviceId, label }, index) => (
        <DeviceOption
          key={deviceId}
          group={group}
          name={label || t('interpretation.settings.spoken.output_unnamed', { number: index + 1 })}
          checked={chosen === deviceId}
          onChoose={() => onChoose(deviceId)}
        />
      ))}
      {chosen !== null && outputs?.current === null && (
        <DeviceOption group={group} name={t('interpretation.settings.spoken.output_missing')} checked />
      )}
    </div>
  )
}
