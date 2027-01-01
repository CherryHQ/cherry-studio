import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { CONTENT_LABELS, PRESET_LABELS } from '@renderer/components/interpretation/captionLabels'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { engineName } from '@renderer/components/interpretation/engineName'
import { useCaptionLook } from '@renderer/components/interpretation/useCaptionLook'
import { isMac } from '@renderer/utils/platform'
import type { PluginTopicValuesProps } from '@renderer/utils/pluginUi'
import type { InterpretationEngineInfo, SpokenTranslationProblem } from '@shared/ai/interpretation'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

import { isActive } from './interpreterSetup'
import { usePairName } from './LanguagePairPicker'
import { useProblemText } from './problemText'
import { SENSITIVITY_LABELS } from './sensitivityLabels'
import { useInterpreterSetup } from './useInterpreterSetup'
import { useKeptTranscripts } from './useKeptTranscripts'
import { useMicrophones, useMicrophoneState } from './useMicrophone'
import { useSoundSource } from './useSoundSource'
import { useSpokenState } from './useSpokenState'

const SOURCE_LABELS = {
  system: 'interpretation.settings.source_system',
  both: 'interpretation.settings.source_both_row'
} as const

const SPOKEN_PROBLEMS = {
  'voice-unavailable': 'interpretation.settings.spoken.attention_voice',
  'voice-failed': 'interpretation.settings.spoken.attention_voice',
  'output-unavailable': 'interpretation.settings.spoken.output_missing',
  'not-played': 'interpretation.settings.spoken.attention_silent',
  'hears-own-sound': 'interpretation.settings.spoken.attention_silent'
} as const satisfies Record<SpokenTranslationProblem['reason'], string>

/** What each topic is currently set to, for its row on the first page. */
export function InterpreterTopicValues({ children }: PluginTopicValuesProps) {
  const { t } = useTranslation()
  const pairName = usePairName()
  const { engine, modelsOf, pair, problem } = useInterpreterSetup()
  const problemText = useProblemText(modelsOf(engine?.id))
  const { look } = useCaptionLook()
  const session = useCaptionSession()
  const keptCount = useKeptTranscripts().items?.length ?? 0
  const [toggle] = usePreference('shortcut.interpretation.toggle')
  const [deviceId] = usePreference('feature.interpretation.microphone.device_id')
  const [sensitivity] = usePreference('feature.interpretation.microphone.sensitivity')
  const permission = useMicrophoneState()?.permission
  const device = useMicrophones(permission)?.devices.find((microphone) => microphone.deviceId === deviceId)

  const { source, system, usesMicrophone, usesSystem } = useSoundSource()
  const microphone = deviceId === null ? t('settings.voice.microphone.system_default') : device?.label
  const soundProblem = () => {
    if (usesMicrophone && (permission === 'denied' || permission === 'restricted'))
      return t('interpretation.error.microphone_permission')
    if (usesSystem && !system?.supported) return t('interpretation.error.system_sound_unsupported')
    if (usesSystem && system?.permission === 'denied') return t('interpretation.error.system_sound_permission')
    return undefined
  }
  const [spoken] = usePreference('feature.interpretation.spoken.enabled')
  const spokenProblem = useSpokenState()?.problem?.reason

  const installing = problem === 'model_installing'
  const place = (info: InterpretationEngineInfo) => {
    if (info.demo) return engineName(info, t)
    return info.kind === 'cloud' ? info.service : t('interpretation.settings.on_this_computer')
  }

  return children({
    recognition: {
      label: [engine && place(engine), pairName(pair), installing && problemText(problem)].filter(Boolean).join(' · '),
      // An installation needs nobody.
      ...(problem && !installing && { attention: problemText(problem) })
    },
    sound: {
      label: [source === 'microphone' ? microphone : t(SOURCE_LABELS[source]), t(SENSITIVITY_LABELS[sensitivity])]
        .filter(Boolean)
        .join(' · '),
      attention: soundProblem()
    },
    captions: {
      label: [t(PRESET_LABELS[look.preset]), t(CONTENT_LABELS[look.content]), look.size].join(' · ')
    },
    spoken: {
      label: t(spoken ? 'common.enabled' : 'common.disabled'),
      ...(spoken && spokenProblem && { attention: t(SPOKEN_PROBLEMS[spokenProblem]) })
    },
    transcript: {
      label:
        session && session.segments.length > 0 && (isActive(session.state) || !keptCount)
          ? [
              isActive(session.state) && t('interpretation.settings.transcript.live'),
              t('interpretation.settings.transcript.sentences', { count: session.segments.length })
            ]
              .filter(Boolean)
              .join(' · ')
          : keptCount
            ? t('interpretation.settings.transcript.kept_count', { count: keptCount })
            : t('interpretation.settings.transcript.none')
    },
    general: {
      ...(toggle.enabled && toggle.binding.length > 0 && { label: formatShortcutDisplay(toggle.binding, isMac) })
    }
  })
}
