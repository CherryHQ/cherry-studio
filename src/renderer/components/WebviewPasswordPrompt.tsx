import type { WebviewTag } from 'electron'
import { KeyRound, ShieldCheck, X } from 'lucide-react'
import type { RefObject } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverAnchor, PopoverContent } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { BrowserCredentialApprovalRequest, BrowserPasswordSavePrompt } from '@shared/ipc/schemas/browser'

import { extractHost, getSafeWebviewId } from './WebviewSiteInfo'

const logger = loggerService.withContext('WebviewPasswordPrompt')

interface Props {
  webviewRef: RefObject<WebviewTag | null>
  isWebviewReady: boolean
  isHostActive: boolean
  suppressed?: boolean
}

export function WebviewPasswordPrompt({ webviewRef, isWebviewReady, isHostActive, suppressed = false }: Props) {
  const { t } = useTranslation()
  const [prompts, setPrompts] = useState<BrowserPasswordSavePrompt[]>([])
  const [approvals, setApprovals] = useState<BrowserCredentialApprovalRequest[]>([])
  const [responding, setResponding] = useState(false)

  useEffect(() => {
    if (!isWebviewReady || !isHostActive) return
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId) return
    let cancelled = false
    void ipcApi
      .request('browser.passwords.approvals.list')
      .then((items) => {
        if (!cancelled && Array.isArray(items)) {
          setApprovals(items.filter((item) => item.webviewId === webviewId))
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [isHostActive, isWebviewReady, webviewRef])

  useIpcOn('browser.passwords.approvals_changed', (payload) => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId || !Array.isArray(payload?.approvals)) return
    setApprovals(payload.approvals.filter((item) => item.webviewId === webviewId))
  })

  useIpcOn('browser.passwords.save_prompt', (payload) => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId || payload.webviewId !== webviewId) return
    setPrompts((current) =>
      current.some((item) => item.promptId === payload.promptId) ? current : [...current, payload]
    )
  })

  useIpcOn('browser.passwords.save_prompt_cleared', (payload) => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (webviewId && payload.webviewId !== webviewId) return
    setPrompts((current) => current.filter((item) => item.promptId !== payload.promptId))
  })

  const activeApproval = approvals[0]
  const activePrompt = activeApproval ? undefined : prompts[0]
  const open = Boolean(activeApproval || activePrompt) && isWebviewReady && isHostActive && !suppressed

  const handleRespondApproval = useCallback(
    async (approved: boolean) => {
      if (!activeApproval || responding) return
      const approvalId = activeApproval.approvalId
      setResponding(true)
      try {
        await ipcApi.request('browser.passwords.approvals.respond', { approvalId, approved })
        setApprovals((current) => current.filter((item) => item.approvalId !== approvalId))
      } catch (error) {
        logger.debug('Failed to respond to credential fill approval', { error, approvalId, approved })
      } finally {
        setResponding(false)
      }
    },
    [activeApproval, responding]
  )

  const handleRespond = useCallback(
    async (action: 'accept' | 'reject' | 'never') => {
      if (!activePrompt || responding) return
      const promptId = activePrompt.promptId
      setResponding(true)
      try {
        await ipcApi.request('browser.passwords.save_prompt.respond', { promptId, action })
        setPrompts((current) => current.filter((item) => item.promptId !== promptId))
      } catch (error) {
        logger.debug('Failed to respond to password save prompt', { error, promptId, action })
      } finally {
        setResponding(false)
      }
    },
    [activePrompt, responding]
  )

  if (!activeApproval && !activePrompt) return null

  const origin = activeApproval?.origin ?? activePrompt!.origin
  const username = activeApproval?.username ?? activePrompt?.username
  const host = extractHost(origin)

  return (
    <Popover open={open}>
      <PopoverAnchor asChild>
        <span aria-hidden className="pointer-events-none absolute top-1/2 left-1 size-5.5 -translate-y-1/2" />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={8}
        className="w-[332px] overflow-hidden p-0"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          event.preventDefault()
          if (activeApproval) {
            void handleRespondApproval(false)
          } else {
            void handleRespond('reject')
          }
        }}>
        <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2">
          <div className="flex items-center gap-2">
            {activeApproval ? (
              <ShieldCheck size={15} className="shrink-0 text-warning" />
            ) : (
              <KeyRound size={15} className="shrink-0 text-primary" />
            )}
            <p className="font-semibold text-[14px] text-foreground leading-snug">
              {activeApproval
                ? t('webview.passwords.fill_approval_title')
                : t(activePrompt!.isUpdate ? 'webview.passwords.update_title' : 'webview.passwords.save_title')}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={responding}
            className="size-6.5 shrink-0 rounded-full text-muted-foreground shadow-none hover:text-foreground"
            aria-label={t('common.close')}
            onClick={() => (activeApproval ? void handleRespondApproval(false) : void handleRespond('reject'))}>
            <X size={15} />
          </Button>
        </div>

        <div className="space-y-1.5 px-4 pb-3.5">
          <p className="truncate font-medium text-muted-foreground text-xs" dir="ltr">
            {host}
          </p>
          <div className="space-y-1 rounded-lg bg-muted/50 px-3 py-2 text-xs">
            <div className="flex items-center justify-between gap-3">
              <span className="shrink-0 text-muted-foreground">{t('webview.passwords.username')}</span>
              <span className="min-w-0 truncate font-medium text-foreground" dir="ltr">
                {username || t('webview.passwords.no_username')}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="shrink-0 text-muted-foreground">{t('webview.passwords.password')}</span>
              <span className="font-mono text-muted-foreground tracking-wider" aria-hidden>
                ••••••••
              </span>
            </div>
          </div>
        </div>

        {activeApproval ? (
          <div className="flex items-center justify-end gap-2 border-border-subtle border-t px-3 py-2.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={responding}
              className="h-8 rounded-lg font-medium text-xs shadow-none"
              onClick={() => void handleRespondApproval(false)}>
              {t('webview.passwords.fill_approval_deny')}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={responding}
              className="h-8 rounded-lg font-medium text-xs shadow-none"
              onClick={() => void handleRespondApproval(true)}>
              {t('webview.passwords.fill_approval_approve')}
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 border-border-subtle border-t px-3 py-2.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={responding}
              className="h-8 rounded-lg px-2.5 font-medium text-muted-foreground text-xs shadow-none hover:text-foreground"
              onClick={() => void handleRespond('never')}>
              {t('webview.passwords.never_for_site')}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={responding}
                className="h-8 rounded-lg font-medium text-xs shadow-none"
                onClick={() => void handleRespond('reject')}>
                {t('webview.passwords.not_now')}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={responding}
                className="h-8 rounded-lg font-medium text-xs shadow-none"
                onClick={() => void handleRespond('accept')}>
                {t(activePrompt!.isUpdate ? 'webview.passwords.update' : 'webview.passwords.save')}
              </Button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
