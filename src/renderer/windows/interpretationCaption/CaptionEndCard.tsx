import { CircleCheck, TriangleAlert } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import type { InterpretationSnapshot } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import { ERROR_KEYS } from './captionErrors'
import { formatDuration } from './formatDuration'

type PermissionProblem = Extract<InterpretationErrorReason, 'microphone_permission' | 'system_sound_permission'>

interface CaptionEndCardProps {
  readonly session: InterpretationSnapshot
  /** Why the session failed, or why another one could not start. */
  readonly problem?: InterpretationErrorReason
  readonly onRestart: () => void
  /** Opens the system's page for the permission that is missing. */
  readonly onOpenPermission?: (missing: PermissionProblem) => void
  readonly onClose: () => void
}

/** Takes the place of the captions once the session has ended. */
export const CaptionEndCard: FC<CaptionEndCardProps> = ({ session, problem, onRestart, onOpenPermission, onClose }) => {
  const { t } = useTranslation()
  const Icon = problem ? TriangleAlert : CircleCheck
  const failed = session.state.phase === 'failed'
  const missing = problem === 'microphone_permission' || problem === 'system_sound_permission' ? problem : undefined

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
      {missing && onOpenPermission && (
        <Button size="sm" onClick={() => onOpenPermission(missing)}>
          {t('interpretation.caption.action.open_microphone_settings')}
        </Button>
      )}
      <Button size="sm" variant={missing && onOpenPermission ? 'outline' : 'default'} onClick={onRestart}>
        {t('interpretation.caption.action.restart')}
      </Button>
      <Button size="sm" variant="outline" onClick={onClose}>
        {t('common.close')}
      </Button>
    </div>
  )
}
