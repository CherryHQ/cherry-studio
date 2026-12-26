import { TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, CircularProgress, Spinner } from '@cherrystudio/ui'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { formatFileSize } from '@renderer/utils/file'
import type { ClaudeCodeBinaryStatus } from '@shared/ai/claudeCodeBinary'

const errorKeys = {
  network: 'agent.runtime_download.errors.network',
  integrity: 'agent.runtime_download.errors.integrity',
  storage: 'agent.runtime_download.errors.storage',
  unsupported: 'agent.runtime_download.errors.unsupported',
  installation: 'agent.runtime_download.errors.installation',
  cancelled: 'agent.runtime_download.errors.cancelled'
} as const

/** An installed runtime answers within one IPC round trip; only a slower check is worth showing. */
const CHECKING_DELAY_MS = 200

export function ClaudeCodeDownloadStatus({
  status,
  onRetry,
  onCancel
}: {
  status?: ClaudeCodeBinaryStatus
  onRetry: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const runtime = t('library.config.agent.field.runtime.option.claude_code')
  const { railGutterPx, sidePaddingPx } = useChatLayoutMode()
  const [narrowMode] = usePreference('chat.narrow_mode')
  const checking = status === undefined
  const [checkingVisible, setCheckingVisible] = useState(false)

  useEffect(() => {
    if (!checking) return
    const timer = window.setTimeout(() => setCheckingVisible(true), CHECKING_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [checking])

  if (checking && !checkingVisible) return null
  const percent = status?.totalBytes
    ? Math.min(100, Math.floor((status.receivedBytes / status.totalBytes) * 100))
    : undefined
  const phase = status?.phase ?? 'missing'
  return (
    <NarrowLayout
      narrowMode={narrowMode}
      withSidePadding
      style={{ paddingLeft: sidePaddingPx + railGutterPx, paddingRight: sidePaddingPx + railGutterPx }}>
      <div
        className="pointer-events-auto mb-1.5 flex items-center gap-2.5 rounded-2xl border-[0.5px] border-border px-3 py-2 text-xs text-foreground shadow-xs backdrop-blur"
        style={{ backgroundColor: 'color-mix(in srgb, var(--background) 88%, transparent)' }}
        role="status"
        aria-live="polite">
        {phase === 'error' ? (
          <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
        ) : phase === 'downloading' && percent !== undefined ? (
          <div
            role="progressbar"
            aria-label={t('agent.runtime_download.downloading')}
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}>
            <CircularProgress value={percent} size={24} strokeWidth={2} />
          </div>
        ) : (
          <Spinner text={null} />
        )}
        <div className="min-w-0 flex-1">
          <div className="leading-snug font-medium text-foreground">
            {t('agent.runtime_download.title', { runtime })}
          </div>
          <div className="leading-snug text-muted-foreground">
            {phase === 'error'
              ? t(errorKeys[status?.error ?? 'installation'], { runtime })
              : phase === 'installing'
                ? t('agent.runtime_download.installing')
                : phase === 'downloading'
                  ? t('agent.runtime_download.downloading')
                  : t('agent.runtime_download.preparing')}
            {phase === 'downloading' && (
              <span>
                {' '}
                {percent !== undefined ? `${percent}% · ` : ''}
                {formatFileSize(status?.receivedBytes ?? 0)}
              </span>
            )}
          </div>
        </div>
        {phase === 'error' && status?.error !== 'unsupported' && (
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('common.retry')}
          </Button>
        )}
        {(phase === 'downloading' || phase === 'installing') && (
          <Button variant="outline" size="sm" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        )}
      </div>
    </NarrowLayout>
  )
}
