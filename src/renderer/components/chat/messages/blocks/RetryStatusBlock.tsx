import { RefreshCw } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import type { RetryPartData } from '@shared/data/types/uiParts'

import { PlaceholderShimmerText } from './PlaceholderShimmerText'
import { RetryProgressBar, useRetryCountdown } from './useRetryCountdown'

/**
 * Live status shown while a chat model call is being retried or failed over to
 * a fallback model. Transient: the main process strips the underlying
 * `data-retry` part before persistence, so it only appears during streaming.
 */
const RetryStatusBlock: React.FC<{ data: RetryPartData }> = ({ data }) => {
  const { t } = useTranslation()
  const active = data.state === 'retrying'
  const { remainingSeconds, progress } = useRetryCountdown(
    active ? data.retryFrom : undefined,
    active ? data.retryAt : undefined
  )
  if (!active) return null
  const reason = data.reason.trim()
  const label =
    remainingSeconds !== undefined && remainingSeconds > 0
      ? t('message.retry.status_in', { model: data.modelId, attempt: data.attempt, seconds: remainingSeconds })
      : t('message.retry.status', { model: data.modelId, attempt: data.attempt })

  return (
    <div className="mb-1.5 flex min-w-0 flex-col gap-0.5 text-muted-foreground select-none" data-testid="retry-status">
      <div className="flex min-h-7 flex-row items-center gap-1.5 text-[13px] leading-5" title={data.reason}>
        <RefreshCw aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
        <PlaceholderShimmerText className="truncate tabular-nums">{label}</PlaceholderShimmerText>
      </div>
      {progress !== undefined && <RetryProgressBar progress={progress} label={label} testId="retry-status-progress" />}
      {reason && (
        <div
          data-testid="retry-status-reason"
          title={reason}
          className="truncate pl-5 text-xs leading-5 text-foreground-tertiary">
          {reason}
        </div>
      )}
    </div>
  )
}

export default React.memo(RetryStatusBlock)
