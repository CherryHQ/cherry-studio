import { CircleCheck, TriangleAlert } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import type { InterpretationSnapshot } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

const ERROR_KEYS = {
  busy: 'interpretation.error.busy',
  invalid_request: 'interpretation.error.engine_failed',
  engine_not_found: 'interpretation.error.engine_not_found',
  model_required: 'interpretation.error.model_required',
  key_required: 'interpretation.error.key_required',
  unsupported: 'interpretation.error.unsupported',
  language_unsupported: 'interpretation.error.language_unsupported',
  connection_lost: 'interpretation.error.connection_lost',
  engine_failed: 'interpretation.error.engine_failed',
  service_stopped: 'interpretation.error.service_stopped'
} as const satisfies Record<InterpretationErrorReason, string>

interface CaptionEndCardProps {
  readonly session: InterpretationSnapshot
  /** Why the session failed, or why another one could not start. */
  readonly problem?: InterpretationErrorReason
  readonly onRestart: () => void
  readonly onClose: () => void
}

/** Takes the place of the captions once the session has ended. */
export const CaptionEndCard: FC<CaptionEndCardProps> = ({ session, problem, onRestart, onClose }) => {
  const { t } = useTranslation()
  const Icon = problem ? TriangleAlert : CircleCheck
  const failed = session.state.phase === 'failed'

  return (
    <div className="flex items-center gap-3 rounded-xl border border-border bg-popover p-3 text-foreground">
      <Icon aria-hidden="true" className={problem ? 'size-5 shrink-0 text-error' : 'size-5 shrink-0 text-success'} />
      <div className="min-w-0 flex-1" role={problem ? 'alert' : 'status'}>
        <p className="text-sm font-medium">
          {failed ? t('interpretation.caption.end.failed') : t('interpretation.caption.end.stopped')}
        </p>
        <p className="text-xs text-muted-foreground">
          {problem
            ? t(ERROR_KEYS[problem])
            : t('interpretation.caption.end.summary', {
                duration: formatDuration(session.clock.elapsedMs),
                sentences: session.segments.length
              })}
        </p>
      </div>
      <Button size="sm" onClick={onRestart}>
        {t('interpretation.caption.action.restart')}
      </Button>
      <Button size="sm" variant="outline" onClick={onClose}>
        {t('common.close')}
      </Button>
    </div>
  )
}

export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0'))
  const hours = Math.floor(seconds / 3600)
  return hours ? [hours, ...parts].join(':') : parts.join(':')
}
