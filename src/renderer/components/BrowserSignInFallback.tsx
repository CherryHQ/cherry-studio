import { Check, ChevronDown, Copy, ExternalLink, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { toast } from '@renderer/services/toast'

const COPIED_FEEDBACK_MS = 2000

interface BrowserSignInFallbackProps {
  /** The app could not open the system browser; the sign-in is still waiting. */
  openFailed: boolean
  onCopyLink: () => Promise<'copied' | 'inactive'>
  onReopenBrowser: () => Promise<'opened' | 'failed' | 'inactive'>
  className?: string
}

/**
 * Shown for as long as a browser sign-in is waiting: the app cannot always tell whether the browser
 * opened, so the way to copy the link or open it again stays reachable.
 */
export function BrowserSignInFallback({
  openFailed,
  onCopyLink,
  onReopenBrowser,
  className
}: BrowserSignInFallbackProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const [reopening, setReopening] = useState(false)
  const copiedTimer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
    },
    []
  )

  const copyLink = async () => {
    try {
      if ((await onCopyLink()) === 'inactive') {
        toast.error(t('auth.browser_fallback.link_unavailable'))
        return
      }
    } catch {
      toast.error(t('common.copy_failed'))
      return
    }
    setCopied(true)
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
    copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS)
  }

  const reopenBrowser = async () => {
    setReopening(true)
    try {
      if ((await onReopenBrowser()) === 'inactive') toast.error(t('auth.browser_fallback.link_unavailable'))
    } catch {
      toast.error(t('auth.browser_fallback.open_failed_title'))
    } finally {
      setReopening(false)
    }
  }

  const actions = (
    <div className="mt-2.5 flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" onClick={() => void copyLink()}>
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        <span aria-live="polite">{copied ? t('common.copied') : t('auth.browser_fallback.copy_link')}</span>
      </Button>
      <Button type="button" variant="outline" size="sm" loading={reopening} onClick={() => void reopenBrowser()}>
        {!reopening && <ExternalLink aria-hidden />}
        {t('auth.browser_fallback.reopen_browser')}
      </Button>
    </div>
  )

  if (openFailed) {
    return (
      <div role="alert" className={cn('flex gap-2 text-left', className)}>
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{t('auth.browser_fallback.open_failed_title')}</p>
          <p className="mt-0.5 text-xs leading-[18px] text-muted-foreground">
            {t('auth.browser_fallback.open_failed_description')}
          </p>
          {actions}
        </div>
      </div>
    )
  }

  return (
    <div className={cn('text-left', className)}>
      <button
        type="button"
        aria-expanded={expanded}
        className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground focus-visible:underline"
        onClick={() => setExpanded((value) => !value)}>
        {t('auth.browser_fallback.toggle')}
        <ChevronDown
          className={cn('size-3.5 transition-transform motion-reduce:transition-none', expanded && 'rotate-180')}
          aria-hidden
        />
      </button>
      {expanded && (
        <>
          <p className="mt-2 text-xs leading-[18px] text-muted-foreground">{t('auth.browser_fallback.hint')}</p>
          {actions}
        </>
      )}
    </div>
  )
}
