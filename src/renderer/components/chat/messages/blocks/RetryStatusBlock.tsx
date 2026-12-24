import { RefreshCw } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import type { RetryPartData } from '@shared/data/types/uiParts'

import { PlaceholderShimmerText } from './PlaceholderShimmerText'

/**
 * Live status shown while a chat model call is being retried or failed over to
 * a fallback model. Transient: the main process strips the underlying
 * `data-retry` part before persistence, so it only appears during streaming.
 */
const RetryStatusBlock: React.FC<{ data: RetryPartData }> = ({ data }) => {
  const { t } = useTranslation()
  if (data.state === 'settled') return null
  const reason = data.reason.trim()

  return (
    <div className="mb-1.5 flex min-w-0 flex-col gap-0.5 text-muted-foreground select-none" data-testid="retry-status">
      <div className="flex min-h-7 flex-row items-center gap-1.5 text-[13px] leading-5" title={data.reason}>
        <RefreshCw aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
        <PlaceholderShimmerText className="truncate">
          {t('message.retry.status', { model: data.modelId, attempt: data.attempt })}
        </PlaceholderShimmerText>
      </div>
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
