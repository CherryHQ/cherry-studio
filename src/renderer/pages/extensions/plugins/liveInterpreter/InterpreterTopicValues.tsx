import { useTranslation } from 'react-i18next'

import { useCaptionLook } from '@renderer/components/interpretation/useCaptionLook'
import type { PluginTopicValuesProps } from '@renderer/utils/pluginUi'
import type { InterpretationEngineInfo } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'

import { engineName } from './engineName'
import { useLanguageName } from './LanguagePairPicker'
import { problemKey } from './problemText'
import { useInterpreterSetup } from './useInterpreterSetup'

/** What each topic is currently set to, for its row on the first page. */
export function InterpreterTopicValues({ children }: PluginTopicValuesProps) {
  const { t } = useTranslation()
  const nameOf = useLanguageName()
  const { engine, pair, problem } = useInterpreterSetup()
  const { look } = useCaptionLook()

  const place = (info: InterpretationEngineInfo) => {
    if (info.demo) return engineName(info, t)
    return info.kind === 'cloud' ? info.service : t('interpretation.settings.on_this_computer')
  }
  const languages = ({ first, second, twoWay }: InterpretationLanguagePair) =>
    `${nameOf(first)} ${twoWay ? '⇄' : '→'} ${nameOf(second)}`

  return children({
    recognition: {
      label: [engine && place(engine), languages(pair)].filter(Boolean).join(' · '),
      ...(problem && { attention: t(problemKey(problem)) })
    },
    captions: {
      label: [
        t(`interpretation.caption.style.preset_${look.preset}`),
        t(`interpretation.caption.content.${look.content}`),
        look.size
      ].join(' · ')
    }
  })
}
