import type { WebviewTag } from 'electron'
import { X } from 'lucide-react'
import type { RefObject } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverAnchor, PopoverContent } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { BrowserPermissionPrompt, BrowserSitePermissionKey } from '@shared/ipc/schemas/browser'

import { extractHost, getSafeWebviewId, PERMISSION_ICONS } from './WebviewSiteInfo'

const logger = loggerService.withContext('WebviewPermissionPrompt')

const PERMISSION_REQUEST_KEYS: Record<BrowserSitePermissionKey, string> = {
  clipboard: 'webview.permission_prompt.request_clipboard',
  notifications: 'webview.permission_prompt.request_notifications',
  geolocation: 'webview.permission_prompt.request_geolocation',
  camera: 'webview.permission_prompt.request_camera',
  microphone: 'webview.permission_prompt.request_microphone'
}

interface Props {
  webviewRef: RefObject<WebviewTag | null>
  webviewRevision?: number
  isWebviewReady: boolean
  isHostActive: boolean
  suppressed?: boolean
}

export function WebviewPermissionPrompt({
  webviewRef,
  webviewRevision = 0,
  isWebviewReady,
  isHostActive,
  suppressed = false
}: Props) {
  const { t } = useTranslation()
  const [prompts, setPrompts] = useState<BrowserPermissionPrompt[]>([])
  const [responding, setResponding] = useState(false)
  const revisionRef = useRef(webviewRevision)
  const respondOpSeqRef = useRef(0)
  revisionRef.current = webviewRevision

  useEffect(() => {
    respondOpSeqRef.current += 1
    setResponding(false)
    setPrompts([])
    if (!isWebviewReady) return
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId) return
    let cancelled = false
    void ipcApi
      .request('browser.permissions.pending', { webviewId })
      .then((pending) => {
        if (cancelled || !Array.isArray(pending) || pending.length === 0) return
        setPrompts((current) => {
          const seen = new Set(current.map((item) => item.requestId))
          const additions = pending.filter((item) => item.webviewId === webviewId && !seen.has(item.requestId))
          return additions.length > 0 ? [...current, ...additions] : current
        })
      })
      .catch((error) => {
        logger.debug('Failed to query pending site permission prompts', { error, webviewId })
      })
    return () => {
      cancelled = true
    }
  }, [isWebviewReady, webviewRef, webviewRevision])

  useIpcOn('browser.permissions.prompt', (payload) => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId || payload.webviewId !== webviewId) return
    setPrompts((current) =>
      current.some((item) => item.requestId === payload.requestId) ? current : [...current, payload]
    )
  })

  useIpcOn('browser.permissions.prompt_cleared', (payload) => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (webviewId && payload.webviewId !== webviewId) return
    setPrompts((current) => current.filter((item) => item.requestId !== payload.requestId))
  })

  const activePrompt = prompts[0]
  const open = Boolean(activePrompt) && isWebviewReady && isHostActive && !suppressed

  const handleRespond = useCallback(
    async (decision: 'allow' | 'block' | 'dismiss') => {
      if (!activePrompt || responding) return
      const requestId = activePrompt.requestId
      const requestRevision = revisionRef.current
      const opSeq = ++respondOpSeqRef.current
      setResponding(true)
      try {
        await ipcApi.request('browser.permissions.respond', { requestId, decision })
        if (revisionRef.current !== requestRevision) return
        setPrompts((current) => current.filter((item) => item.requestId !== requestId))
      } catch (error) {
        logger.debug('Failed to respond to site permission prompt', { error, requestId, decision })
      } finally {
        if (respondOpSeqRef.current === opSeq) setResponding(false)
      }
    },
    [activePrompt, responding]
  )

  if (!activePrompt) return null

  const host = extractHost(activePrompt.origin)

  return (
    <Popover open={open}>
      <PopoverAnchor asChild>
        <span aria-hidden className="pointer-events-none absolute top-1/2 left-1 size-5.5 -translate-y-1/2" />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={8}
        className="w-[316px] overflow-hidden p-0"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          event.preventDefault()
          void handleRespond('dismiss')
        }}>
        <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
          <p className="min-w-0 break-words font-semibold text-[14px] text-foreground leading-snug" dir="ltr">
            {t('webview.permission_prompt.title', { host })}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={responding}
            className="size-6.5 shrink-0 rounded-full text-muted-foreground shadow-none hover:text-foreground"
            aria-label={t('common.close')}
            onClick={() => void handleRespond('dismiss')}>
            <X size={15} />
          </Button>
        </div>

        <div className="space-y-2 px-4 pb-3.5">
          {activePrompt.permissions.map((permission) => {
            const Icon = PERMISSION_ICONS[permission]
            return (
              <div key={permission} className="flex items-center gap-2.5 text-[13px] text-foreground">
                <Icon size={15} className="shrink-0 text-muted-foreground" />
                <span>{t(PERMISSION_REQUEST_KEYS[permission])}</span>
              </div>
            )
          })}
        </div>

        <div className="grid grid-cols-2 gap-2 border-border-subtle border-t px-3 py-2.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={responding}
            className="h-8 rounded-lg font-medium text-xs shadow-none"
            onClick={() => void handleRespond('block')}>
            {t('webview.permission_prompt.block')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={responding}
            className="h-8 rounded-lg font-medium text-xs shadow-none"
            onClick={() => void handleRespond('allow')}>
            {t('webview.permission_prompt.allow')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
