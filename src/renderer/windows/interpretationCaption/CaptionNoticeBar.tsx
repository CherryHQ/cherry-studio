import { LoaderCircle, Mic, MicOff, Pause, TriangleAlert } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { type CaptionNotice, captionNotice } from './captionNotice'
import type { CaptionSession } from './captionSession'

const VIEWS = {
  starting: { icon: LoaderCircle, textKey: 'interpretation.caption.notice.starting' },
  switching: { icon: LoaderCircle, textKey: 'interpretation.caption.notice.switching' },
  reconnecting: { icon: LoaderCircle, textKey: 'interpretation.caption.notice.reconnecting' },
  stopping: { icon: LoaderCircle, textKey: 'interpretation.caption.notice.stopping' },
  listening: { icon: Mic, textKey: 'interpretation.caption.notice.listening' }
} as const
const QUIET_VIEWS = {
  silence: { icon: Mic, textKey: 'interpretation.caption.notice.silence' },
  noise: { icon: Mic, textKey: 'interpretation.caption.notice.noise' },
  'no-signal': { icon: MicOff, textKey: 'interpretation.caption.notice.no_signal' }
} as const
const PAUSED_VIEWS = {
  user: { icon: Pause, textKey: 'interpretation.caption.notice.paused' },
  'screen-locked': { icon: Pause, textKey: 'interpretation.caption.notice.paused_screen_locked' },
  'system-sleep': { icon: Pause, textKey: 'interpretation.caption.notice.paused_system_sleep' }
} as const
const GAP_VIEWS = {
  'connection-lost': { icon: TriangleAlert, textKey: 'interpretation.caption.notice.gap_connection_lost' },
  'direction-change': { icon: TriangleAlert, textKey: 'interpretation.caption.notice.gap_direction_change' }
} as const

function viewOf(notice: CaptionNotice) {
  switch (notice.type) {
    case 'quiet':
      return QUIET_VIEWS[notice.heard]
    case 'paused':
      return PAUSED_VIEWS[notice.reason]
    case 'gap':
      return GAP_VIEWS[notice.gap.reason]
    default:
      return VIEWS[notice.type]
  }
}

interface CaptionNoticeBarProps {
  readonly session: CaptionSession
  readonly onResume: () => void
}

export const CaptionNoticeBar: FC<CaptionNoticeBarProps> = ({ session, onResume }) => {
  const { t } = useTranslation()
  const notice = useCaptionNotice(session)
  const view = notice && viewOf(notice)
  const Icon = view?.icon
  const seconds = notice?.type === 'gap' ? Math.round((notice.gap.toMs - notice.gap.fromMs) / 1000) : 0

  return (
    // The status region stays mounted, so screen readers announce what appears in it.
    <div role="status" className="flex min-w-0 justify-center text-xs">
      {view && Icon && (
        <div className="flex h-8 min-w-0 items-center gap-2 rounded-full border border-border bg-popover px-3 text-foreground shadow-md">
          <Icon
            aria-hidden="true"
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground',
              Icon === LoaderCircle && 'animate-spin motion-reduce:animate-none'
            )}
          />
          <span className="truncate">{t(view.textKey, { seconds })}</span>
          {notice?.type === 'paused' && (
            <Button size="sm" className="-mr-2 min-h-6 rounded-full" onClick={onResume}>
              {t('interpretation.caption.action.resume')}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function useCaptionNotice(session: CaptionSession): CaptionNotice | undefined {
  const [now, setNow] = useState(() => performance.now())
  const { notice, changesAt } = captionNotice(session, now)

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
