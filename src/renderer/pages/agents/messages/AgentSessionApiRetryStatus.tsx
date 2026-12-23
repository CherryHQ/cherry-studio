import { RefreshCw } from 'lucide-react'
import { memo, type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'
import { useAgentSessionApiRetry } from '@renderer/hooks/agent/useAgentSessionApiRetry'
import type { AgentSessionApiRetryState } from '@shared/ai/agentSessionApiRetry'

/** Seconds left in the current backoff, ticking down locally from `startedAt + retryDelayMs`. */
function useRetryRemainingSeconds(retry: AgentSessionApiRetryState): number {
  const active = retry.status === 'retrying'
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [active])

  if (retry.status !== 'retrying') return 0
  const endsAt = Date.parse(retry.startedAt) + retry.retryDelayMs
  return Math.max(0, Math.ceil((endsAt - now) / 1000))
}

const AgentSessionApiRetryStatus = ({ sessionId, fallback = null }: { sessionId: string; fallback?: ReactNode }) => {
  const { t } = useTranslation()
  const retry = useAgentSessionApiRetry(sessionId)
  const remainingSeconds = useRetryRemainingSeconds(retry)

  // Not retrying → yield to the default processing placeholder passed by the renderer.
  if (retry.status !== 'retrying') return <>{fallback}</>

  const label =
    remainingSeconds > 0
      ? t('agent.session.api_retry.retrying_in', {
          attempt: retry.attempt,
          max: retry.maxRetries,
          seconds: remainingSeconds
        })
      : t('agent.session.api_retry.retrying', { attempt: retry.attempt, max: retry.maxRetries })

  const reason = t('agent.session.api_retry.reason', {
    error: retry.errorCategory,
    status: retry.errorStatus ?? '—'
  })

  return (
    <div
      title={reason}
      data-testid="agent-session-api-retry"
      className="flex min-w-0 flex-col gap-0.5 py-0.5 text-muted-foreground select-none">
      <div className="flex min-h-7 flex-row items-center gap-1.5 text-[13px] leading-5">
        <RefreshCw aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
        <PlaceholderShimmerText className="truncate">{label}</PlaceholderShimmerText>
      </div>
      <div
        data-testid="agent-session-api-retry-reason"
        className="truncate pl-5 text-xs leading-5 text-foreground-tertiary">
        {reason}
      </div>
    </div>
  )
}

export default memo(AgentSessionApiRetryStatus)
