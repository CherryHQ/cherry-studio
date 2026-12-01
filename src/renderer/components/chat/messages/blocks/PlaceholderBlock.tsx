import React from 'react'
import { useTranslation } from 'react-i18next'
import { BeatLoader } from 'react-spinners'

interface PlaceholderBlockProps {
  isProcessing: boolean
  createdAt: string
  status?: PlaceholderStatus
}

export type PlaceholderStatus = 'generating' | 'preparing' | 'thinking' | 'usingTools'

const PLACEHOLDER_LABEL_KEYS: Record<PlaceholderStatus, string> = {
  generating: 'message.tools.placeholder.generating',
  preparing: 'message.tools.placeholder.preparing',
  thinking: 'message.tools.placeholder.thinking',
  usingTools: 'message.tools.placeholder.usingTools'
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

const PlaceholderBlock: React.FC<PlaceholderBlockProps> = ({ isProcessing, status = 'preparing' }) => {
  const { t } = useTranslation()

  if (isProcessing) {
    return (
      <div
        role="status"
        className="flex min-h-7 flex-row items-center gap-1.5 py-0.5 text-[13px] leading-5 text-foreground-tertiary select-none"
        data-testid="message-status-placeholder">
        <span data-testid="message-status-text">{t(PLACEHOLDER_LABEL_KEYS[status])}</span>
        <BeatLoader
          aria-hidden="true"
          className="motion-reduce:[&>span]:animate-none!"
          color="currentColor"
          size={4}
          speedMultiplier={0.8}
        />
      </div>
    )
  }
  return null
}
export default React.memo(PlaceholderBlock)
