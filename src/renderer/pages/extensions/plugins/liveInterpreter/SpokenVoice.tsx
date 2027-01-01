import { ArrowUpRight, Play, Square, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Button,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useLanguageName } from '@renderer/components/interpretation/languageNames'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { voiceService } from '@renderer/services/voice'
import { isMac, isWin } from '@renderer/utils/platform'
import type { SpokenVoiceOption } from '@shared/ai/interpretation'
import {
  APPLE_TTS_MODEL_ID,
  KOKORO_TTS_MODEL_ID,
  type LocalSpeechModelId,
  QWEN3_TTS_MODEL_ID,
  WINDOWS_TTS_MODEL_ID
} from '@shared/ai/localVoice'
import type { InterpretationVoice } from '@shared/data/preference/preferenceTypes'

import { Setting } from './Setting'
import type { useSpokenSample } from './useSpokenSample'

const logger = loggerService.withContext('LiveInterpreterSettings')
const LIST_VOICES = 'ai.interpretation.spoken.list_voices'
const STANDARD = 'standard'
const UNREAD = 'unread'

const MODEL_LABELS: Record<LocalSpeechModelId, string> = {
  [APPLE_TTS_MODEL_ID]: 'settings.voice.model.apple_tts',
  [WINDOWS_TTS_MODEL_ID]: 'settings.voice.model.windows_tts',
  [QWEN3_TTS_MODEL_ID]: 'settings.voice.model.qwen3_tts',
  [KOKORO_TTS_MODEL_ID]: 'settings.voice.model.kokoro_tts'
}

const INSTALL_TEXTS = {
  mac: 'interpretation.settings.spoken.install_mac',
  windows: 'interpretation.settings.spoken.install_windows',
  other: 'interpretation.settings.spoken.install_models'
} as const

const valueOf = ({ modelId, voice }: InterpretationVoice) => JSON.stringify([modelId, voice])

/** Voices of one language can come from several regions. Only then the region matters. */
function useVoiceName(voices: readonly SpokenVoiceOption[]) {
  const { i18n } = useTranslation()
  const mixed = new Set(voices.map(({ locale }) => locale)).size > 1
  return ({ name, locale }: SpokenVoiceOption) => {
    const { region } = new Intl.Locale(locale)
    return mixed && region ? `${name} · ${new Intl.DisplayNames([i18n.language], { type: 'region' }).of(region)}` : name
  }
}

interface Props {
  readonly language: string
  /** Null leaves the language unread. Undefined takes the voice of the system. */
  readonly choice: InterpretationVoice | null | undefined
  /** Absent while there is no output to play it on. */
  readonly sample?: ReturnType<typeof useSpokenSample>
  readonly onChoose: (choice: InterpretationVoice | null | undefined) => void
}

/** The voice of one language, with a sample of it. */
export function SpokenVoice({ language, choice, sample, onChoose }: Props) {
  const { t } = useTranslation()
  const name = useLanguageName()(language)
  // A voice may have been installed when people come back from the system settings.
  const { data: list } = useSWR([LIST_VOICES, language], () => ipcApi.request(LIST_VOICES, { language }), {
    onError: (error: Error) => logger.error('Failed to list the voices of a language', error)
  })
  const voices = list?.voices ?? []
  const nameOf = useVoiceName(voices)
  const models = [...new Set(voices.map(({ modelId }) => modelId))]
  const value = choice === null ? UNREAD : choice ? valueOf(choice) : STANDARD
  const gone = Boolean(list && choice && !voices.some((voice) => valueOf(voice) === value))
  const missing = gone || Boolean(list && choice === undefined && !list.standard)
  const playing = sample?.language === language

  return (
    <div className="mb-1">
      <Setting label={name} onReset={choice === undefined ? undefined : () => onChoose(undefined)}>
        <div className="flex items-center gap-1">
          <Select
            value={value}
            onValueChange={(next) => {
              if (next === STANDARD) onChoose(undefined)
              else if (next === UNREAD) onChoose(null)
              else {
                const [modelId, voice] = JSON.parse(next) as [string, string]
                onChoose({ modelId, voice })
              }
            }}>
            <SelectTrigger
              size="sm"
              className="w-56 [&_[data-slot=select-value]]:block! [&_[data-slot=select-value]]:truncate"
              aria-label={t('interpretation.settings.spoken.voice_of', { language: name })}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={STANDARD}>
                {list?.standard
                  ? t('interpretation.settings.spoken.voice_standard_named', { name: list.standard.name })
                  : t('interpretation.settings.spoken.voice_standard')}
              </SelectItem>
              <SelectItem value={UNREAD}>{t('interpretation.settings.spoken.voice_unread')}</SelectItem>
              {gone && (
                <SelectItem value={value} disabled>
                  {t('interpretation.settings.spoken.voice_gone')}
                </SelectItem>
              )}
              {models.map((modelId) => (
                <SelectGroup key={modelId}>
                  <SelectSeparator />
                  <SelectLabel>{t(MODEL_LABELS[modelId as LocalSpeechModelId])}</SelectLabel>
                  {voices
                    .filter((voice) => voice.modelId === modelId)
                    .map((voice) => (
                      <SelectItem key={voice.voice} value={valueOf(voice)}>
                        {nameOf(voice)}
                      </SelectItem>
                    ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={!sample || choice === null || missing}
            aria-label={t(playing ? 'common.stop' : 'interpretation.settings.spoken.sample', { language: name })}
            title={t(playing ? 'common.stop' : 'interpretation.settings.spoken.sample', { language: name })}
            onClick={() => (playing ? sample?.stop() : void sample?.play(language))}>
            {playing ? <Square className="size-3 fill-current" /> : <Play className="size-3.5" />}
          </Button>
        </div>
      </Setting>
      {missing && <MissingVoice language={name} gone={gone} />}
    </div>
  )
}

/** Why a language stays unread, and how to change that on this system. */
function MissingVoice({ language, gone }: { readonly language: string; readonly gone: boolean }) {
  const { t } = useTranslation()
  const system = isMac ? 'mac' : isWin ? 'windows' : 'other'
  return (
    <div className="mt-1 mb-2 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-muted px-3 py-2">
      <p role="alert" className="flex min-w-0 flex-1 basis-72 items-start gap-2 text-sm">
        <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <span>
          {t(
            gone
              ? 'interpretation.settings.spoken.voice_gone_notice'
              : 'interpretation.settings.spoken.voice_missing_notice',
            { language }
          )}{' '}
          {t(INSTALL_TEXTS[system], { language })}
        </span>
      </p>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          if (system !== 'other')
            voiceService
              .openSystemVoiceSettings()
              .catch((error: unknown) => logger.error('Failed to open the voice settings', error as Error))
          else openSettingsTab('/settings/local-models')
        }}>
        {t(system === 'other' ? 'settings.dependencies.localModels.title' : 'settings.voice.resources.open_settings')}
        <ArrowUpRight aria-hidden className="size-3.5" />
      </Button>
    </div>
  )
}
