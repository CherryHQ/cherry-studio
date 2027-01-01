import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { CONTENT_LABELS, PRESET_LABELS } from '@renderer/components/interpretation/captionLabels'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { engineName } from '@renderer/components/interpretation/engineName'
import { useCaptionLook } from '@renderer/components/interpretation/useCaptionLook'
import { isMac } from '@renderer/utils/platform'
import type { PluginTopicValuesProps } from '@renderer/utils/pluginUi'
import type { InterpretationEngineInfo, SpokenTranslationProblem } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

import { useLanguageName } from './LanguagePairPicker'
import { useProblemText } from './problemText'
import { SENSITIVITY_LABELS } from './sensitivityLabels'
import { isActive, useInterpreterSetup } from './useInterpreterSetup'
import { useMicrophones, useMicrophoneState } from './useMicrophone'
import { useSpokenState } from './useSpokenState'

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
  const nameOf = useLanguageName()
  const { engine, models, pair, problem } = useInterpreterSetup()
  const problemText = useProblemText(models)
  const { look } = useCaptionLook()
  const session = useCaptionSession()
  const [toggle] = usePreference('shortcut.interpretation.toggle')
  const [deviceId] = usePreference('feature.interpretation.microphone.device_id')
  const [sensitivity] = usePreference('feature.interpretation.microphone.sensitivity')
  const permission = useMicrophoneState()?.permission
  const device = useMicrophones(permission)?.devices.find((microphone) => microphone.deviceId === deviceId)

  const [spoken] = usePreference('feature.interpretation.spoken.enabled')
  const spokenProblem = useSpokenState()?.problem?.reason

  const installing = problem === 'model_installing'
  const place = (info: InterpretationEngineInfo) => {
    if (info.demo) return engineName(info, t)
    return info.kind === 'cloud' ? info.service : t('interpretation.settings.on_this_computer')
  }
  const languages = ({ first, second, twoWay }: InterpretationLanguagePair) =>
    `${nameOf(first)} ${twoWay ? '⇄' : '→'} ${nameOf(second)}`

  return children({
    recognition: {
      label: [engine && place(engine), languages(pair), installing && problemText(problem)].filter(Boolean).join(' · '),
      // An installation needs nobody.
      ...(problem && !installing && { attention: problemText(problem) })
    },
    sound: {
      label: [
        deviceId === null ? t('settings.voice.microphone.system_default') : device?.label,
        t(SENSITIVITY_LABELS[sensitivity])
      ]
        .filter(Boolean)
        .join(' · '),
      ...((permission === 'denied' || permission === 'restricted') && {
        attention: t('interpretation.error.microphone_permission')
      })
    },
    captions: {
      label: [t(PRESET_LABELS[look.preset]), t(CONTENT_LABELS[look.content]), look.size].join(' · ')
    },
    spoken: {
      label: t(spoken ? 'common.enabled' : 'common.disabled'),
      ...(spoken && spokenProblem && { attention: t(SPOKEN_PROBLEMS[spokenProblem]) })
    },
    transcript: {
      label: session?.segments.length
        ? [
            isActive(session.state) && t('interpretation.settings.transcript.live'),
            t('interpretation.settings.transcript.sentences', { count: session.segments.length })
          ]
            .filter(Boolean)
            .join(' · ')
        : t('interpretation.settings.transcript.none')
    },
    general: {
      ...(toggle.enabled && toggle.binding.length > 0 && { label: formatShortcutDisplay(toggle.binding, isMac) })
    }
  })
}
