import { LoaderCircle, type LucideIcon, Mic, MicOff, Pause, TriangleAlert, Volume2 } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ERROR_KEYS } from '@renderer/components/interpretation/captionErrors'
import { gapText } from '@renderer/components/interpretation/captionLabels'
import type { CaptionSession } from '@renderer/components/interpretation/captionSession'
import { useSpokenState } from '@renderer/components/interpretation/spoken/useSpokenState'
import { cn } from '@renderer/utils/style'
import type { InterpretationSoundSource, SpokenReading } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import { type CaptionNotice, captionNotice } from './captionNotice'

export interface CaptionMessage {
  readonly icon: LucideIcon
  readonly text: string
  /** Comes with every sentence, so a screen reader would talk over the voice that the message is about. */
  readonly unannounced?: boolean
}

const PHASE_KEYS = {
  starting: 'interpretation.caption.notice.starting',
  switching: 'interpretation.caption.notice.switching',
  reconnecting: 'interpretation.caption.notice.reconnecting',
  stopping: 'interpretation.caption.notice.stopping'
} as const
const QUIET_KEYS = {
  silence: 'interpretation.caption.notice.silence',
  noise: 'interpretation.caption.notice.noise',
  'no-signal': 'interpretation.caption.notice.no_signal'
} as const
const PAUSED_KEYS = {
  user: 'interpretation.caption.notice.paused',
  'screen-locked': 'interpretation.caption.notice.paused_screen_locked',
  'system-sleep': 'interpretation.caption.notice.paused_system_sleep',
  'microphone-unavailable': 'interpretation.caption.notice.paused_microphone_unavailable',
  'system-sound-unavailable': 'interpretation.caption.notice.paused_system_sound_unavailable',
  'sound-unavailable': 'interpretation.caption.notice.paused_sound_unavailable'
} as const

const LOST_KEYS = {
  microphone: 'interpretation.caption.notice.lost_microphone',
  system: 'interpretation.caption.notice.lost_system_sound'
} as const

/** What the session is doing, in words. A refused command comes first: someone is waiting for its result. */
export function useCaptionMessage(
  session: CaptionSession,
  hasCaptions: boolean,
  refusal: InterpretationErrorReason | undefined,
  lost?: InterpretationSoundSource
): CaptionMessage | undefined {
  const { t } = useTranslation()
  const notice = useCaptionNotice(session, hasCaptions, lost, useSpokenState()?.reading)
  if (refusal) return { icon: TriangleAlert, text: t(ERROR_KEYS[refusal]) }
  if (!notice) return undefined
  switch (notice.type) {
    case 'listening':
      return { icon: Mic, text: t('interpretation.caption.notice.listening') }
    case 'quiet':
      return { icon: notice.heard === 'no-signal' ? MicOff : Mic, text: t(QUIET_KEYS[notice.heard]) }
    case 'paused':
      return { icon: Pause, text: t(PAUSED_KEYS[notice.reason]) }
    case 'reading':
      return { icon: Volume2, text: t('interpretation.caption.notice.reading'), unannounced: true }
    case 'gap':
      return { icon: TriangleAlert, text: gapText(t, notice.gap) }
    case 'lost':
      return { icon: TriangleAlert, text: t(LOST_KEYS[notice.source]) }
    default:
      return { icon: LoaderCircle, text: t(PHASE_KEYS[notice.type]) }
  }
}

export const CaptionMessageIcon: FC<{ icon: LucideIcon }> = ({ icon: Icon }) => (
  <Icon
    aria-hidden="true"
    className={cn(
      'size-3.5 shrink-0 text-muted-foreground',
      Icon === LoaderCircle && 'animate-spin motion-reduce:animate-none'
    )}
  />
)

/** The message on its own, while the toolbar is hidden. */
export const CaptionNoticeBar: FC<{ message: CaptionMessage }> = ({ message }) => (
  <div className="flex h-8 min-w-0 items-center gap-2 rounded-full border border-border bg-popover px-3 text-xs text-foreground shadow-md">
    <CaptionMessageIcon icon={message.icon} />
    <span className="truncate">{message.text}</span>
  </div>
)

function useCaptionNotice(
  session: CaptionSession,
  hasCaptions: boolean,
  lost: InterpretationSoundSource | undefined,
  reading: SpokenReading | undefined
): CaptionNotice | undefined {
  const [now, setNow] = useState(() => performance.now())
  const { notice, changesAt } = captionNotice(session, hasCaptions, now, lost, reading)

  useEffect(() => {
    if (changesAt === undefined) return
    const timer = setTimeout(
      () => setNow(Math.max(changesAt, performance.now())),
      Math.max(0, changesAt - performance.now())
    )
    return () => clearTimeout(timer)
  }, [changesAt])

  return notice
}
