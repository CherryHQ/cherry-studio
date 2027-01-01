import { type LucideIcon, TriangleAlert, Volume2, VolumeX } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { SPOKEN_PROBLEMS, useSpokenState } from '@renderer/components/interpretation/spoken/useSpokenState'

const logger = loggerService.withContext('InterpretationCaption')

interface VoiceSwitch {
  readonly enabled: boolean
  readonly icon: LucideIcon
  /** Whether translations are read aloud, or why they are not although they should be. */
  readonly status: string
  readonly toggle: () => void
}

/** Reading translations aloud, as a switch that stays on for the sessions to come. */
export function useVoiceSwitch(): VoiceSwitch {
  const { t } = useTranslation()
  const [enabled, saveEnabled] = usePreference('feature.interpretation.spoken.enabled')
  const problem = useSpokenState()?.problem
  const toggle = () =>
    void saveEnabled(!enabled).catch((error: unknown) => logger.error('Failed to switch the voice', error as Error))

  if (!enabled) return { enabled, icon: VolumeX, status: t('interpretation.caption.action.voice_off'), toggle }
  if (problem) return { enabled, icon: TriangleAlert, status: t(SPOKEN_PROBLEMS[problem.reason]), toggle }
  return { enabled, icon: Volume2, status: t('interpretation.caption.action.voice_on'), toggle }
}
