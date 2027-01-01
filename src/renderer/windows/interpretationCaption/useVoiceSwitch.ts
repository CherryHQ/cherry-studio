import { Hourglass, type LucideIcon, TriangleAlert, Volume2, VolumeX } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { SPOKEN_PROBLEMS, useSpokenState } from '@renderer/components/interpretation/spoken/useSpokenState'

const logger = loggerService.withContext('InterpretationCaption')

interface VoiceSwitch {
  readonly enabled: boolean
  readonly icon: LucideIcon
  /** Whether translations are read aloud, what the voice waits for, or why it reads nothing although it should. */
  readonly status: string
  readonly toggle: () => void
}

/** Reading translations aloud, as a switch that stays on for the sessions to come. */
export function useVoiceSwitch(): VoiceSwitch {
  const { t } = useTranslation()
  const [enabled, saveEnabled] = usePreference('feature.interpretation.spoken.enabled')
  const { problem, waitingForPause } = useSpokenState() ?? {}
  const toggle = () =>
    void saveEnabled(!enabled).catch((error: unknown) => logger.error('Failed to switch the voice', error as Error))

  if (!enabled) return { enabled, icon: VolumeX, status: t('interpretation.caption.action.voice_off'), toggle }
  if (problem) return { enabled, icon: TriangleAlert, status: t(SPOKEN_PROBLEMS[problem.reason]), toggle }
  if (waitingForPause)
    return { enabled, icon: Hourglass, status: t('interpretation.caption.action.voice_waiting'), toggle }
  return { enabled, icon: Volume2, status: t('interpretation.caption.action.voice_on'), toggle }
}
