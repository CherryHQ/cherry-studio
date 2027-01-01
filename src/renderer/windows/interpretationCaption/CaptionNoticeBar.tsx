import type { TFunction } from 'i18next'
import { LoaderCircle, type LucideIcon, Mic, MicOff, Pause, TriangleAlert } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'
import type { InterpretationGap } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import { ERROR_KEYS } from './captionErrors'
import { type CaptionNotice, captionNotice } from './captionNotice'
import type { CaptionSession } from './captionSession'

export interface CaptionMessage {
  readonly icon: LucideIcon
  readonly text: string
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
  'microphone-unavailable': 'interpretation.caption.notice.paused_microphone_unavailable'
} as const
const GAP_KEYS = {
  'connection-lost': 'interpretation.caption.notice.gap_connection_lost',
  'direction-change': 'interpretation.caption.notice.gap_direction_change',
  'audio-lost': 'interpretation.caption.notice.gap_audio_lost',
  'not-recognized': 'interpretation.caption.notice.gap_not_recognized',
  'not-translated': 'interpretation.caption.notice.gap_not_translated'
} as const

/** What the session is doing, in words. A refused command comes first: someone is waiting for its result. */
export function useCaptionMessage(
  session: CaptionSession,
  hasCaptions: boolean,
  refusal: InterpretationErrorReason | undefined
): CaptionMessage | undefined {
  const { t } = useTranslation()
  const notice = useCaptionNotice(session, hasCaptions)
  if (refusal) return { icon: TriangleAlert, text: t(ERROR_KEYS[refusal]) }
  if (!notice) return undefined
  switch (notice.type) {
    case 'listening':
      return { icon: Mic, text: t('interpretation.caption.notice.listening') }
    case 'quiet':
      return { icon: notice.heard === 'no-signal' ? MicOff : Mic, text: t(QUIET_KEYS[notice.heard]) }
    case 'paused':
      return { icon: Pause, text: t(PAUSED_KEYS[notice.reason]) }
    case 'gap':
      return { icon: TriangleAlert, text: gapText(t, notice.gap) }
    default:
      return { icon: LoaderCircle, text: t(PHASE_KEYS[notice.type]) }
  }
}

export function gapText(t: TFunction, { fromMs, toMs, reason }: InterpretationGap): string {
  return t(GAP_KEYS[reason], { seconds: Math.round((toMs - fromMs) / 1000) })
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

function useCaptionNotice(session: CaptionSession, hasCaptions: boolean): CaptionNotice | undefined {
  const [now, setNow] = useState(() => performance.now())
  const { notice, changesAt } = captionNotice(session, hasCaptions, now)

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
