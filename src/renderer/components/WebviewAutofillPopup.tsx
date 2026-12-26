import type { WebviewTag } from 'electron'
import { KeyRound } from 'lucide-react'
import type { RefObject } from 'react'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverAnchor, PopoverContent, ScrollArea } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { BrowserAutofillSuggestionRequest } from '@shared/ipc/schemas/browser'

import { getSafeWebviewId } from './WebviewSiteInfo'

const logger = loggerService.withContext('WebviewAutofillPopup')

interface Props {
  webviewRef: RefObject<WebviewTag | null>
  isWebviewReady: boolean
  isHostActive: boolean
}

export function WebviewAutofillPopup({ webviewRef, isWebviewReady, isHostActive }: Props) {
  const { t } = useTranslation()
  const [request, setRequest] = useState<BrowserAutofillSuggestionRequest | null>(null)
  const [busy, setBusy] = useState(false)

  useIpcOn('browser.passwords.autofill_suggestions', (payload) => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId || payload.webviewId !== webviewId) return
    setRequest(payload.items.length > 0 ? payload : null)
  })

  useIpcOn('browser.passwords.autofill_suggestions_cleared', (payload) => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (webviewId && payload.webviewId !== webviewId) return
    setRequest((current) => (current?.requestId === payload.requestId ? null : current))
  })

  const respond = useCallback(
    async (action: 'select' | 'dismiss', itemId?: string) => {
      if (!request || busy) return
      const requestId = request.requestId
      setBusy(true)
      try {
        await ipcApi.request('browser.passwords.autofill.respond', {
          requestId,
          action,
          ...(itemId ? { itemId } : {})
        })
        setRequest((current) => (current?.requestId === requestId ? null : current))
      } catch (error) {
        logger.debug('Failed to respond to autofill suggestions', { error, requestId, action })
      } finally {
        setBusy(false)
      }
    },
    [busy, request]
  )

  if (!request || !isWebviewReady || !isHostActive || request.items.length === 0) {
    return null
  }

  const maxWidth = typeof window !== 'undefined' ? window.innerWidth : 1200
  const maxHeight = typeof window !== 'undefined' ? window.innerHeight : 800
  const left = Math.max(8, Math.min(Math.round(request.bounds.x), Math.max(8, maxWidth - 260)))
  const top = Math.max(8, Math.min(Math.round(request.bounds.y), Math.max(8, maxHeight - 80)))
  const width = Math.max(120, Math.min(Math.round(request.bounds.width), 320))
  const height = Math.max(20, Math.min(Math.round(request.bounds.height), 60))

  return (
    <Popover open onOpenChange={(open) => !open && void respond('dismiss')}>
      <PopoverAnchor asChild>
        <span
          aria-hidden
          className="pointer-events-none fixed"
          style={{ left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={4}
        className="w-64 overflow-hidden p-1"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          event.preventDefault()
          void respond('dismiss')
        }}>
        <p className="px-2 py-1 font-medium text-[11px] text-muted-foreground">
          {t('webview.passwords.autofill_header')}
        </p>
        <ScrollArea className="max-h-52">
          <div role="listbox" aria-label={t('webview.passwords.autofill_header')}>
            {request.items.map((item) => (
              <Button
                key={item.id}
                type="button"
                role="option"
                variant="ghost"
                disabled={busy}
                className="h-auto w-full justify-start gap-2.5 rounded-md px-2 py-1.5 text-start shadow-none"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void respond('select', item.id)}>
                <KeyRound size={14} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-foreground text-xs" dir="ltr">
                    {item.label}
                  </span>
                  {item.sublabel && (
                    <span className="block truncate text-[11px] text-muted-foreground" dir="ltr">
                      {item.sublabel}
                    </span>
                  )}
                </span>
              </Button>
            ))}
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}
