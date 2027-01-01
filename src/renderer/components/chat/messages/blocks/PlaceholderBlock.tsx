import { Lightbulb, Loader2 } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import type { RuntimeStatusPartData, RuntimeStatusPhase } from '@shared/data/types/uiParts'

import { PlaceholderShimmerText } from './PlaceholderShimmerText'

const WAIT_SHOW_DELAY_MS = 300
const RUNTIME_STATUS_SHOW_DELAY_MS = 100

interface PlaceholderBlockProps {
  isProcessing: boolean
  createdAt: string
  status?: PlaceholderStatus
  progress?: { percent: number; etaMs: number }
  runtimeStatus?: NonNullable<RuntimeStatusPartData>
}

export type PlaceholderStatus = 'generating' | 'preparing' | 'thinking' | 'usingTools'

const PLACEHOLDER_LABEL_KEYS: Record<PlaceholderStatus, string> = {
  generating: 'message.tools.placeholder.generating',
  preparing: 'message.tools.placeholder.preparing',
  thinking: 'message.tools.placeholder.thinking',
  usingTools: 'message.tools.placeholder.usingTools'
}

const RUNTIME_STATUS_LABEL_KEYS: Record<RuntimeStatusPhase, string> = {
  launching: 'message.tools.placeholder.runtime.launching',
  handshaking: 'message.tools.placeholder.runtime.handshaking',
  resuming: 'message.tools.placeholder.runtime.resuming',
  rebuilding: 'message.tools.placeholder.runtime.rebuilding',
  creating: 'message.tools.placeholder.runtime.creating',
  configuring: 'message.tools.placeholder.runtime.configuring'
}

type Translate = (key: string, options?: Record<string, number | string>) => string

function getElapsedMs(createdAt: string): number {
  const createdAtMs = Date.parse(createdAt)
  if (!Number.isFinite(createdAtMs)) return 0
  return Math.max(0, Date.now() - createdAtMs)
}

export function usePlaceholderElapsedMs(createdAt: string): number {
  const [elapsedSeconds, setElapsedSeconds] = React.useState(() => Math.floor(getElapsedMs(createdAt) / 1000))

  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      const elapsedMs = getElapsedMs(createdAt)
      setElapsedSeconds(Math.floor(elapsedMs / 1000))
      timer = setTimeout(tick, 1000 - (elapsedMs % 1000))
    }
    tick()

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      clearTimeout(timer)
      tick()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [createdAt])

  return elapsedSeconds * 1000
}

export function formatPlaceholderElapsed(elapsedMs: number, t: Translate): string {
  const safeElapsedMs = Math.max(0, Math.floor(elapsedMs))
  const totalSeconds = Math.round(safeElapsedMs / 1000)
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = String(totalSeconds % 60)

  if (days > 0) return t('message.tools.placeholder.elapsed.days', { days, hours, minutes, seconds })
  if (hours > 0) return t('message.tools.placeholder.elapsed.hours', { hours, minutes, seconds })
  if (minutes > 0) return t('message.tools.placeholder.elapsed.minutes', { minutes, seconds })
  return t('message.tools.placeholder.elapsed.seconds', { seconds })
}

const PlaceholderBlock: React.FC<PlaceholderBlockProps> = ({
  isProcessing,
  status = 'preparing',
  progress,
  runtimeStatus
}) => {
  const { t, i18n } = useTranslation()
  const [visible, setVisible] = React.useState(false)
  const delayMs = runtimeStatus ? RUNTIME_STATUS_SHOW_DELAY_MS : WAIT_SHOW_DELAY_MS

  React.useEffect(() => {
    if (!isProcessing) {
      setVisible(false)
      return
    }
    const timer = setTimeout(() => setVisible(true), delayMs)
    return () => clearTimeout(timer)
  }, [delayMs, isProcessing])

  if (!isProcessing || !visible) return null

  const label = runtimeStatus
    ? t(RUNTIME_STATUS_LABEL_KEYS[runtimeStatus.phase], {
        agent: runtimeStatus.agentName ?? ''
      })
    : progress
      ? t('message.tools.placeholder.prompt_progress', {
          percent: new Intl.NumberFormat(i18n?.resolvedLanguage, {
            style: 'percent',
            maximumFractionDigits: 0
          }).format(progress.percent / 100),
          eta: formatPlaceholderElapsed(progress.etaMs, t)
        })
      : status === 'usingTools'
        ? t(PLACEHOLDER_LABEL_KEYS[status])
        : t('stream.thinking')

  return (
    <div
      role="status"
      data-testid="message-status-placeholder"
      data-runtime-phase={runtimeStatus?.phase}
      className="flex min-h-7 w-fit max-w-full items-center gap-1.5 py-0.5 text-[13px] leading-5 font-normal text-muted-foreground select-none">
      {runtimeStatus ? (
        <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
      ) : (
        <Lightbulb aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <PlaceholderShimmerText data-testid="message-status-text" className="truncate">
        {label}
      </PlaceholderShimmerText>
    </div>
  )
}
export default React.memo(PlaceholderBlock)
