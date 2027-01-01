import { CircleCheck, TriangleAlert } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import type { InterpretationSnapshot } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import { ERROR_KEYS } from './captionErrors'
import { formatDuration } from './formatDuration'

interface CaptionEndCardProps {
  readonly session: InterpretationSnapshot
  /** Why the session failed, or why another one could not start. */
  readonly problem?: InterpretationErrorReason
  readonly transcriptOpen: boolean
  readonly onTranscript: () => void
  readonly onRestart: () => void
  readonly onClose: () => void
}

/** Takes the place of the captions once the session has ended. */
export const CaptionEndCard: FC<CaptionEndCardProps> = ({
  session,
  problem,
  transcriptOpen,
  onTranscript,
  onRestart,
  onClose
}) => {
  const { t } = useTranslation()
  const Icon = problem ? TriangleAlert : CircleCheck
  const failed = session.state.phase === 'failed'
  const duration = formatDuration(session.clock.elapsedMs)
  const sentences = session.segments.length

  return (
    <div className="flex items-center gap-3 rounded-xl border border-border bg-popover p-3 text-foreground">
      <Icon aria-hidden="true" className={problem ? 'size-5 shrink-0 text-error' : 'size-5 shrink-0 text-success'} />
      <div className="min-w-0 flex-1" role={problem ? 'alert' : 'status'}>
        <p className="text-sm font-medium">
          {failed ? t('interpretation.caption.end.failed') : t('interpretation.caption.end.stopped')}
        </p>
        <p className="text-xs text-muted-foreground">
          {/* The text may have been cleared, so a count of 0 could be untrue. */}
          {problem
            ? t(ERROR_KEYS[problem])
            : sentences > 0
              ? t('interpretation.caption.end.summary', { duration, sentences })
              : duration}
        </p>
      </div>
      {(sentences > 0 || session.gaps.length > 0) && (
        <Button size="sm" variant="outline" aria-expanded={transcriptOpen} onClick={onTranscript}>
          {t('interpretation.caption.transcript.title')}
        </Button>
      )}
      <Button size="sm" onClick={onRestart}>
        {t('interpretation.caption.action.restart')}
      </Button>
      <Button size="sm" variant="outline" onClick={onClose}>
        {t('common.close')}
      </Button>
    </div>
  )
}
