import { CircleCheck, TriangleAlert } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ERROR_KEYS, PROVIDER_REASONS } from '@renderer/components/interpretation/captionErrors'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import { KEEPING_TEXTS, type TranscriptKeeping } from '@renderer/components/interpretation/useTranscriptKeeping'
import type { InterpretationSnapshot } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

type PermissionProblem = Extract<InterpretationErrorReason, 'microphone_permission' | 'system_sound_permission'>

interface CaptionEndCardProps {
  readonly session: InterpretationSnapshot
  /** Why the session failed, or why another one could not start. */
  readonly problem?: InterpretationErrorReason
  /** Absent when nothing was said. */
  readonly keeping?: TranscriptKeeping
  readonly transcriptOpen: boolean
  readonly onTranscript: () => void
  readonly onRestart: () => void
  /** Opens the system's page for the permission that is missing. */
  readonly onOpenPermission?: (missing: PermissionProblem) => void
  /** Absent for an engine without a provider. */
  readonly onOpenProviderSettings?: () => void
  readonly onClose: () => void
}

/** Takes the place of the captions once the session has ended. */
export const CaptionEndCard: FC<CaptionEndCardProps> = ({
  session,
  problem,
  keeping,
  transcriptOpen,
  onTranscript,
  onRestart,
  onOpenPermission,
  onOpenProviderSettings,
  onClose
}) => {
  const { t } = useTranslation()
  const Icon = problem ? TriangleAlert : CircleCheck
  const failed = session.state.phase === 'failed'
  const duration = formatDuration(session.clock.elapsedMs)
  const sentences = session.segments.length
  const missing = problem === 'microphone_permission' || problem === 'system_sound_permission' ? problem : undefined
  const needsPermission = missing !== undefined && onOpenPermission !== undefined
  const needsProvider = problem !== undefined && PROVIDER_REASONS.has(problem) && onOpenProviderSettings !== undefined
  const status = keeping?.status
  const asks = status === 'ask'
  const canRetry = status !== undefined && !asks && status !== 'kept' && status !== 'not-kept'

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-popover p-3 text-foreground">
      {/* With long labels, the buttons move below the text. */}
      <div className="flex min-w-52 flex-1 items-center gap-3">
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
          {status && !asks && <p className="text-xs text-muted-foreground">{t(KEEPING_TEXTS[status])}</p>}
        </div>
      </div>
      <div className="ml-auto flex flex-wrap justify-end gap-3">
        {(sentences > 0 || session.gaps.length > 0) && (
          <Button size="sm" variant="outline" aria-expanded={transcriptOpen} onClick={onTranscript}>
            {t('interpretation.caption.transcript.title')}
          </Button>
        )}
        {canRetry && (
          <Button size="sm" variant="outline" loading={keeping?.retrying} onClick={() => void keeping?.retry()}>
            {t('common.retry')}
          </Button>
        )}
        {needsPermission && (
          <Button size="sm" onClick={() => onOpenPermission(missing)}>
            {t('interpretation.caption.action.open_microphone_settings')}
          </Button>
        )}
        {needsProvider && (
          <Button size="sm" onClick={onOpenProviderSettings}>
            {t('interpretation.caption.action.open_provider_settings')}
          </Button>
        )}
        {/* Until the question has an answer, starting again loses the text, so the card does not suggest it. */}
        <Button
          size="sm"
          variant={needsPermission || needsProvider || asks ? 'outline' : 'default'}
          onClick={onRestart}>
          {t('interpretation.caption.action.restart')}
        </Button>
        <Button size="sm" variant="outline" onClick={onClose}>
          {t('common.close')}
        </Button>
      </div>
      {asks && (
        <div
          role="group"
          aria-label={t('interpretation.transcript.keep_question')}
          className="flex w-full flex-wrap items-center gap-3 border-t border-border-subtle pt-3">
          <div className="min-w-52 flex-1">
            <p className="text-sm font-medium">{t('interpretation.transcript.keep_question')}</p>
            <p className="text-xs text-muted-foreground">{t('interpretation.transcript.keep_explanation')}</p>
          </div>
          <div className="ml-auto flex gap-3">
            <Button size="sm" variant="outline" onClick={() => keeping?.choose(false)}>
              {t('interpretation.transcript.dont_keep')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => keeping?.choose(true)}>
              {t('interpretation.transcript.keep')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
