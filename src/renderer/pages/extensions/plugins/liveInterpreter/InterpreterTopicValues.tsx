import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { CONTENT_LABELS, PRESET_LABELS } from '@renderer/components/interpretation/captionLabels'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { engineName } from '@renderer/components/interpretation/engineName'
import { useCaptionLook } from '@renderer/components/interpretation/useCaptionLook'
import { isMac } from '@renderer/utils/platform'
import type { PluginTopicValuesProps } from '@renderer/utils/pluginUi'
import type { InterpretationEngineInfo } from '@shared/ai/interpretation'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

import { usePairName } from './LanguagePairPicker'
import { useMinutesOptions } from './minutes/MinutesChoices'
import { refusalText } from './minutes/minutesProblems'
import { TEMPLATE_LABELS } from './minutes/minutesText'
import { useMinutesReceiver } from './minutes/useMinutes'
import { useProblemText } from './problemText'
import { SENSITIVITY_LABELS } from './sensitivityLabels'
import { isActive, useInterpreterSetup } from './useInterpreterSetup'
import { useKeptTranscripts } from './useKeptTranscripts'
import { useMicrophones, useMicrophoneState } from './useMicrophone'

/** What each topic is currently set to, for its row on the first page. */
export function InterpreterTopicValues({ children }: PluginTopicValuesProps) {
  const { t } = useTranslation()
  const pairName = usePairName()
  const { engine, models, pair, problem } = useInterpreterSetup()
  const problemText = useProblemText(models)
  const { look } = useCaptionLook()
  const session = useCaptionSession()
  const keptCount = useKeptTranscripts().items?.length ?? 0
  const [toggle] = usePreference('shortcut.interpretation.toggle')
  const [deviceId] = usePreference('feature.interpretation.microphone.device_id')
  const [sensitivity] = usePreference('feature.interpretation.microphone.sensitivity')
  const permission = useMicrophoneState()?.permission
  const device = useMicrophones(permission)?.devices.find((microphone) => microphone.deviceId === deviceId)

  const [{ template }] = useMinutesOptions()
  const [automatic] = usePreference('feature.interpretation.minutes.auto')
  const minutes = useMinutesReceiver()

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
    minutes: {
      label: [t(TEMPLATE_LABELS[template]), minutes?.receiver?.modelName].filter(Boolean).join(' · '),
      // Nobody misses a model before they ask for minutes.
      ...(automatic && minutes?.problem && { attention: refusalText(t, minutes.problem) })
    },
    general: {
      ...(toggle.enabled && toggle.binding.length > 0 && { label: formatShortcutDisplay(toggle.binding, isMac) })
    }
  })
}
