import type { WebviewTag } from 'electron'
import { ExternalLink, FolderPlus, PackagePlus, Puzzle, Trash2, X } from 'lucide-react'
import { type RefObject, useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, ScrollArea, Switch, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { BrowserExtensionSummary } from '@shared/ipc/schemas/browser'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

const logger = loggerService.withContext('WebviewExtensions')
const AGENT_BROWSER_PARTITION = getWebviewPartition(WebviewSecurityProfile.AgentBrowser)

interface Props {
  visible: boolean
  webviewRef: RefObject<WebviewTag | null>
  isWebviewReady: boolean
  isHostActive: boolean
}

interface ActivePopupState {
  extensionId: string
  name: string
  popupUrl: string
}

function getSafeWebviewId(webview: WebviewTag | null, ready: boolean): number | undefined {
  if (!webview || !ready || typeof webview.getWebContentsId !== 'function') return undefined
  try {
    const id = webview.getWebContentsId()
    return typeof id === 'number' && id > 0 ? id : undefined
  } catch {
    return undefined
  }
}

export function WebviewExtensions({ visible, webviewRef, isWebviewReady, isHostActive }: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [supported, setSupported] = useState(false)
  const [cleanMode, setCleanMode] = useState(false)
  const [extensions, setExtensions] = useState<BrowserExtensionSummary[]>([])
  const [activePopup, setActivePopup] = useState<ActivePopupState | null>(null)
  const [popupHeight, setPopupHeight] = useState(320)
  const [busy, setBusy] = useState(false)

  const webviewId = getSafeWebviewId(webviewRef.current, isWebviewReady)

  const refresh = useCallback(async () => {
    try {
      const result = await ipcApi.request('browser.extensions.list', webviewId ? { webviewId } : {})
      setSupported(Boolean(result?.supported))
      if (typeof result?.cleanMode === 'boolean') {
        setCleanMode(result.cleanMode)
      }
      if (Array.isArray(result?.extensions)) {
        setExtensions(result.extensions)
      }
    } catch (error) {
      logger.debug('Failed to list browser extensions', { error })
    }
  }, [webviewId])

  useEffect(() => {
    if (!isHostActive) {
      setOpen(false)
      setActivePopup(null)
      return
    }
    if (!visible && !open) return
    void refresh()
  }, [isHostActive, open, refresh, visible])

  useIpcOn('browser.extensions.updated', (payload) => {
    if (!payload) return
    if (webviewId && payload.webviewId && payload.webviewId !== webviewId) return
    if (typeof payload.cleanMode === 'boolean') {
      setCleanMode(payload.cleanMode)
    }
    if (Array.isArray(payload.extensions)) {
      setExtensions(payload.extensions)
      setSupported(true)
    }
  })

  if (!visible || !supported) return null

  const enabledExtensions = extensions.filter((item) => item.enabled)
  const toolbarExtensions = enabledExtensions.slice(0, 4)

  const handleInstallUnpacked = async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await ipcApi.request('browser.extensions.install_unpacked', {})
      if (res.extension) {
        await refresh()
      }
    } catch (error) {
      logger.debug('Failed to install unpacked extension', { error })
      toast.error(error instanceof Error ? error.message : t('webview.extensions.install_failed'))
    } finally {
      setBusy(false)
    }
  }

  const handleInstallCrx = async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await ipcApi.request('browser.extensions.install_crx', {})
      if (res.extension) {
        await refresh()
      }
    } catch (error) {
      logger.debug('Failed to install CRX extension', { error })
      toast.error(error instanceof Error ? error.message : t('webview.extensions.install_failed'))
    } finally {
      setBusy(false)
    }
  }

  const handleToggleEnabled = async (extensionId: string, enabled: boolean) => {
    try {
      await ipcApi.request('browser.extensions.set_enabled', { extensionId, enabled })
      if (!enabled && activePopup?.extensionId === extensionId) {
        setActivePopup(null)
      }
      await refresh()
    } catch (error) {
      logger.debug('Failed to toggle extension', { error, extensionId })
    }
  }

  const handleSetCleanMode = async (active: boolean) => {
    if (busy) return
    setBusy(true)
    try {
      const result = await ipcApi.request('browser.extensions.set_clean_mode', { active })
      if (typeof result?.cleanMode === 'boolean') {
        setCleanMode(result.cleanMode)
      }
      if (active) {
        setActivePopup(null)
      }
      await refresh()
    } catch (error) {
      logger.debug('Failed to toggle extension clean mode', { error, active })
    } finally {
      setBusy(false)
    }
  }

  const handleRemove = async (extensionId: string) => {
    try {
      await ipcApi.request('browser.extensions.remove', { extensionId })
      if (activePopup?.extensionId === extensionId) {
        setActivePopup(null)
      }
      await refresh()
    } catch (error) {
      logger.debug('Failed to remove extension', { error, extensionId })
    }
  }

  const handleTriggerAction = async (extension: BrowserExtensionSummary) => {
    if (!webviewId) return
    setOpen(false)
    if (activePopup?.extensionId === extension.id) {
      setActivePopup(null)
      return
    }
    try {
      const result = await ipcApi.request('browser.extensions.trigger_action', {
        extensionId: extension.id,
        webviewId
      })
      if (result.popupUrl) {
        setPopupHeight(320)
        setActivePopup({
          extensionId: extension.id,
          name: extension.name,
          popupUrl: result.popupUrl
        })
      }
    } catch (error) {
      logger.debug('Failed to trigger extension action', { error, extensionId: extension.id })
    }
  }

  const isOverflowPopupOpen =
    isHostActive &&
    !open &&
    Boolean(activePopup) &&
    !toolbarExtensions.some((ext) => ext.id === activePopup?.extensionId)

  const renderPopupContent = (popup: ActivePopupState) => (
    <PopoverContent
      align="end"
      sideOffset={8}
      className="w-[360px] overflow-hidden p-0"
      onOpenAutoFocus={(event) => event.preventDefault()}>
      <div className="flex items-center justify-between gap-2 border-border-subtle border-b px-3 py-2">
        <span className="truncate font-semibold text-foreground text-xs">{popup.name}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-6 rounded-full text-muted-foreground shadow-none hover:text-foreground"
          aria-label={t('common.close')}
          onClick={() => setActivePopup(null)}>
          <X size={13} />
        </Button>
      </div>
      <webview
        key={popup.extensionId}
        ref={(node: WebviewTag | null) => {
          if (!node || typeof node.addEventListener !== 'function') return
          const measure = () => {
            node.removeEventListener('did-finish-load', measure)
            if (typeof node.executeJavaScript !== 'function') return
            void node
              .executeJavaScript(
                'Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0)'
              )
              .then((measured: unknown) => {
                if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
                  setPopupHeight(Math.min(480, Math.max(140, Math.ceil(measured))))
                }
              })
              .catch(() => {})
          }
          node.addEventListener('did-finish-load', measure)
          return () => {
            node.removeEventListener('did-finish-load', measure)
          }
        }}
        src={popup.popupUrl}
        partition={AGENT_BROWSER_PARTITION}
        aria-label={popup.name}
        style={{ height: `${popupHeight}px` }}
        className="block w-full bg-background"
      />
    </PopoverContent>
  )

  return (
    <div className="flex items-center gap-0.5">
      {toolbarExtensions.map((ext) => {
        const isPopupOpen = isHostActive && activePopup?.extensionId === ext.id
        return (
          <Popover
            key={ext.id}
            open={isPopupOpen}
            onOpenChange={(nextOpen) => {
              if (!nextOpen && activePopup?.extensionId === ext.id) {
                setActivePopup(null)
              }
            }}>
            <Tooltip content={ext.action.title || ext.name} placement="bottom" asChild isDisabled={isPopupOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={!webviewId}
                  aria-label={ext.action.title || ext.name}
                  className="relative rounded text-muted-foreground shadow-none hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
                  onClick={() => void handleTriggerAction(ext)}>
                  {ext.action.iconDataUrl ? (
                    <img src={ext.action.iconDataUrl} alt="" className="size-4 rounded-[3px] object-contain" />
                  ) : (
                    <Puzzle size={14} />
                  )}
                  {ext.action.badgeText ? (
                    <span
                      className="pointer-events-none absolute right-0.5 bottom-0.5 min-w-[13px] rounded px-0.5 text-center font-semibold text-[9px] leading-[12px]"
                      style={{
                        backgroundColor: ext.action.badgeBgColor || '#2563eb',
                        color: ext.action.badgeTextColor || '#ffffff'
                      }}>
                      {ext.action.badgeText}
                    </span>
                  ) : null}
                </Button>
              </PopoverTrigger>
            </Tooltip>

            {isPopupOpen && activePopup && renderPopupContent(activePopup)}
          </Popover>
        )
      })}

      <Popover
        open={(open || isOverflowPopupOpen) && isHostActive}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            setActivePopup(null)
            setOpen(true)
          } else {
            setOpen(false)
            if (isOverflowPopupOpen) setActivePopup(null)
          }
        }}>
        <Tooltip
          content={t('webview.extensions.title')}
          placement="bottom"
          asChild
          isDisabled={open || isOverflowPopupOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('webview.extensions.title')}
              className="rounded text-muted-foreground shadow-none hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground">
              <Puzzle size={14} />
            </Button>
          </PopoverTrigger>
        </Tooltip>

        {isOverflowPopupOpen && activePopup ? (
          renderPopupContent(activePopup)
        ) : (
          <PopoverContent
            align="end"
            sideOffset={8}
            className="w-[336px] overflow-hidden p-0"
            onOpenAutoFocus={(event) => event.preventDefault()}>
            <div className="flex items-center justify-between gap-2 border-border-subtle border-b px-3.5 py-2.5">
              <span className="font-semibold text-foreground text-sm">{t('webview.extensions.title')}</span>
              <div className="flex items-center gap-2">
                <label className="flex cursor-pointer items-center gap-1.5 text-muted-foreground text-xs">
                  <span>{t('webview.extensions.clean_mode')}</span>
                  <Switch
                    size="sm"
                    checked={cleanMode}
                    disabled={busy}
                    aria-label={t('webview.extensions.clean_mode')}
                    onCheckedChange={(checked) => void handleSetCleanMode(checked)}
                  />
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6.5 rounded-full text-muted-foreground shadow-none hover:text-foreground"
                  aria-label={t('common.close')}
                  onClick={() => setOpen(false)}>
                  <X size={14} />
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1.5 border-border-subtle border-b px-3 py-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                className="h-7 gap-1.5 text-xs shadow-none"
                onClick={() => void handleInstallUnpacked()}>
                <FolderPlus size={13} />
                <span className="truncate">{t('webview.extensions.load_unpacked')}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                className="h-7 gap-1.5 text-xs shadow-none"
                onClick={() => void handleInstallCrx()}>
                <PackagePlus size={13} />
                <span className="truncate">{t('webview.extensions.install_crx')}</span>
              </Button>
            </div>

            <ScrollArea className="max-h-72">
              <div className="space-y-1 px-2 py-2">
                {extensions.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-7 text-center">
                    <Puzzle size={20} className="text-foreground-tertiary" />
                    <p className="font-medium text-foreground text-xs">{t('webview.extensions.empty')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('webview.extensions.empty_hint')}</p>
                  </div>
                ) : (
                  extensions.map((ext) => (
                    <div
                      key={ext.id}
                      className="flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-accent/40">
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted/50">
                        {ext.action.iconDataUrl ? (
                          <img src={ext.action.iconDataUrl} alt="" className="size-4 rounded-[3px] object-contain" />
                        ) : (
                          <Puzzle size={15} className="text-muted-foreground" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-[13px] text-foreground">{ext.name}</span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">v{ext.version}</span>
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                          {ext.enabled
                            ? t('webview.extensions.permissions_summary', {
                                apis: ext.permissions.apis.length,
                                hosts: ext.permissions.hosts.length
                              })
                            : t('webview.extensions.disabled')}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {ext.enabled && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={!webviewId}
                            className="size-6 rounded text-muted-foreground shadow-none hover:text-foreground"
                            aria-label={t('webview.extensions.open_action', { name: ext.name })}
                            onClick={() => void handleTriggerAction(ext)}>
                            <ExternalLink size={13} />
                          </Button>
                        )}
                        <Switch
                          size="sm"
                          checked={ext.enabled}
                          aria-label={t('webview.extensions.toggle', { name: ext.name })}
                          onCheckedChange={(checked) => void handleToggleEnabled(ext.id, checked)}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="size-6 rounded text-muted-foreground shadow-none hover:text-destructive"
                          aria-label={t('webview.extensions.remove', { name: ext.name })}
                          onClick={() => void handleRemove(ext.id)}>
                          <Trash2 size={13} />
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </ScrollArea>
          </PopoverContent>
        )}
      </Popover>
    </div>
  )
}
