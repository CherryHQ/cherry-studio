import type { WebviewTag } from 'electron'
import { ArrowLeft, ArrowRight, ExternalLink, Globe, RotateCw } from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Button,
  Input,
  Popover,
  PopoverAnchor,
  PopoverContent,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { useWebviewNavigation } from '@renderer/hooks/useWebviewNavigation'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { normalizeWebviewAddress } from '@renderer/utils/normalizeWebviewAddress'
import type { WebviewAnnotationTarget } from '@shared/types/webviewAnnotation'
import { isHttpUrl } from '@shared/utils/url'

import { WebviewAnnotationControls, type WebviewAnnotationSavedPayload } from './WebviewAnnotationControls'
import { WebviewDownloads } from './WebviewDownloads'
import { WebviewExtensions } from './WebviewExtensions'
import { WebviewPasswordPrompt } from './WebviewPasswordPrompt'
import { WebviewPermissionPrompt } from './WebviewPermissionPrompt'
import { WebviewSiteInfo } from './WebviewSiteInfo'

const logger = loggerService.withContext('WebviewNavigation')

interface Props {
  webviewRef: RefObject<WebviewTag | null>
  webviewRevision: number
  initialUrl: string
  currentUrl?: string | null
  pageTitle?: string
  historyEnabled?: boolean
  permissionsEnabled?: boolean
  isWebviewReady: boolean
  isHostActive: boolean
  target: WebviewAnnotationTarget
  autoFocusAddress?: boolean
  onReload?: () => void
  onNavigate?: (url: string) => void
  onAnnotationSaved?: (payload: WebviewAnnotationSavedPayload) => void
  toolbarActions?: ReactNode
}

function compactAddress(value: string): string {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : value
  } catch {
    return value
  }
}

export function WebviewNavigation({
  webviewRef,
  webviewRevision,
  initialUrl,
  currentUrl,
  pageTitle,
  historyEnabled = false,
  permissionsEnabled = false,
  isWebviewReady,
  isHostActive,
  target,
  autoFocusAddress = false,
  onReload,
  onNavigate,
  onAnnotationSaved,
  toolbarActions
}: Props) {
  const { t } = useTranslation()
  const {
    canGoBack,
    canGoForward,
    currentPageUrl,
    addressValue,
    setAddressValue,
    isAddressEditingRef,
    restoreCurrentPageUrl,
    goBack: handleGoBack,
    goForward: handleGoForward
  } = useWebviewNavigation({
    webview: webviewRef.current,
    revision: webviewRevision,
    targetId: target.id,
    url: currentUrl || initialUrl
  })
  const addressInputRef = useRef<HTMLInputElement | null>(null)
  const autoFocusingRef = useRef(false)
  const userEditedRef = useRef(false)
  useEffect(() => {
    if (!autoFocusAddress || !isWebviewReady || !isHostActive) return
    if (document.activeElement === addressInputRef.current) return
    autoFocusingRef.current = true
    addressInputRef.current?.focus()
    autoFocusingRef.current = false
  }, [autoFocusAddress, isWebviewReady, isHostActive])
  const [isAddressFocused, setIsAddressFocused] = useState(false)
  const [siteInfoOpen, setSiteInfoOpen] = useState(false)
  const historyListId = useId()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [search, setSearchState] = useState('')
  const setSearch = useCallback((value: string) => setSearchState(value.trim().slice(0, 500)), [])
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [activeSuggestion, setActiveSuggestion] = useState(-1)
  const showHistory = historyEnabled && historyOpen && isHostActive && isWebviewReady
  const showSiteInfo = isWebviewReady && isHttpUrl(currentPageUrl)
  useEffect(() => {
    setSiteInfoOpen(false)
  }, [currentPageUrl, isHostActive])
  useEffect(() => {
    if (!historyEnabled || !isWebviewReady || !isHostActive) return
    const webview = webviewRef.current
    if (!webview || typeof webview.getWebContentsId !== 'function') return
    let webviewId: number
    try {
      webviewId = webview.getWebContentsId()
    } catch {
      return
    }
    if (webviewId <= 0) return
    void ipcApi.request('browser.extensions.tab_active', { webviewId }).catch((error) => {
      logger.debug('Failed to update active extension tab', { error })
    })
  }, [historyEnabled, isHostActive, isWebviewReady, webviewRef, webviewRevision])
  const handleSiteInfoOpenChange = useCallback((nextOpen: boolean) => {
    setSiteInfoOpen(nextOpen)
    if (nextOpen) setHistoryOpen(false)
  }, [])
  const previousCommittedUrlRef = useRef(currentPageUrl)
  useEffect(() => {
    if (previousCommittedUrlRef.current === currentPageUrl) return
    previousCommittedUrlRef.current = currentPageUrl
    if (userEditedRef.current || currentPageUrl === 'about:blank') return
    isAddressEditingRef.current = false
    setHistoryOpen(false)
    if (document.activeElement === addressInputRef.current) {
      addressInputRef.current?.blur()
    }
  }, [currentPageUrl, isAddressEditingRef])
  useEffect(() => {
    if (!showHistory) return
    const timer = setTimeout(() => setDebouncedSearch(search), 200)
    return () => clearTimeout(timer)
  }, [search, showHistory])
  const {
    data: history,
    isLoading: historyLoading,
    error: historyError
  } = useQuery('/browser-visits', {
    query: { search: debouncedSearch, offset: 0, limit: 20 },
    enabled: showHistory && search === debouncedSearch,
    // Hold the last list while the closing popover animates out; while open, never show another search's results.
    swrOptions: { keepPreviousData: !showHistory }
  })
  const suggestions =
    search === debouncedSearch
      ? (history?.items ?? [])
          .filter((visit, index, visits) => visits.findIndex((item) => item.url === visit.url) === index)
          .slice(0, 8)
      : []
  const selectedSuggestion = showHistory ? suggestions[activeSuggestion] : undefined

  useEffect(() => {
    if (showHistory && activeSuggestion >= 0)
      document.getElementById(`${historyListId}-${activeSuggestion}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeSuggestion, historyListId, showHistory])

  const handleReload = useCallback(() => {
    if (onReload) {
      onReload()
      return
    }
    try {
      webviewRef.current?.reload()
    } catch {
      logger.debug('WebView is not ready to reload', { targetId: target.id })
    }
  }, [onReload, target.id, webviewRef])

  const handleOpenExternal = useCallback(() => {
    void ipcApi.request('system.shell.open_external_website', currentPageUrl)
  }, [currentPageUrl])

  const navigateToAddress = useCallback(
    (address: string) => {
      const normalizedAddress = normalizeWebviewAddress(address)
      if (!normalizedAddress) {
        toast.error(t('webview.navigation.invalid_address'))
        restoreCurrentPageUrl()
        return
      }

      const webview = webviewRef.current
      if (!webview) {
        toast.error(t('webview.navigation.load_failed'))
        restoreCurrentPageUrl()
        return
      }

      isAddressEditingRef.current = false
      userEditedRef.current = false
      setHistoryOpen(false)
      setAddressValue(normalizedAddress)
      addressInputRef.current?.blur()

      try {
        if (onNavigate) {
          onNavigate(normalizedAddress)
          return
        }
        void webview.loadURL(normalizedAddress).catch((error) => {
          logger.error('Failed to navigate WebView from address bar', error as Error, { targetId: target.id })
          restoreCurrentPageUrl()
          toast.error(t('webview.navigation.load_failed'))
        })
      } catch (error) {
        logger.error('Failed to navigate WebView from address bar', error as Error, { targetId: target.id })
        restoreCurrentPageUrl()
        toast.error(t('webview.navigation.load_failed'))
      }
    },
    [isAddressEditingRef, onNavigate, restoreCurrentPageUrl, setAddressValue, t, target.id, webviewRef]
  )

  useLayoutEffect(() => {
    if (isAddressFocused) addressInputRef.current?.select()
  }, [isAddressFocused])

  const handleAddressFocus = useCallback(() => {
    const programmatic = autoFocusingRef.current
    isAddressEditingRef.current = !programmatic
    userEditedRef.current = false
    setIsAddressFocused(true)
    setSiteInfoOpen(false)
    setHistoryOpen(!programmatic)
    setSearch('')
    setActiveSuggestion(-1)
  }, [isAddressEditingRef, setSearch])

  const handleAddressBlur = useCallback(() => {
    setIsAddressFocused(false)
    setHistoryOpen(false)
    userEditedRef.current = false
    if (!isAddressEditingRef.current) return
    isAddressEditingRef.current = false
    restoreCurrentPageUrl()
  }, [isAddressEditingRef, restoreCurrentPageUrl])

  const handleAddressKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing) {
        if (event.key === 'Enter') event.preventDefault()
        return
      }
      if (showHistory && suggestions.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault()
        setActiveSuggestion((current) =>
          event.key === 'ArrowDown'
            ? (current + 1) % suggestions.length
            : current < 0
              ? suggestions.length - 1
              : (current - 1 + suggestions.length) % suggestions.length
        )
        return
      }
      if (event.key === 'Enter' && selectedSuggestion) {
        event.preventDefault()
        navigateToAddress(selectedSuggestion.url)
        return
      }
      if (event.key !== 'Escape') return
      setHistoryOpen(false)
      event.preventDefault()
      isAddressEditingRef.current = false
      userEditedRef.current = false
      restoreCurrentPageUrl()
      event.currentTarget.blur()
    },
    [isAddressEditingRef, navigateToAddress, restoreCurrentPageUrl, selectedSuggestion, showHistory, suggestions.length]
  )

  const canOpenExternal = isHttpUrl(currentPageUrl)
  const addressHost = compactAddress(addressValue)
  const addressTitle =
    addressValue === currentPageUrl && pageTitle !== addressValue && pageTitle !== addressHost ? pageTitle : undefined
  const addressDisplay = addressTitle ? `${addressHost} / ${addressTitle}` : addressHost

  return (
    <div className="flex h-8.75 shrink-0 items-center gap-2 border-border border-b-[0.5px] bg-background px-2 dark:[[data-workbench-group]_&]:bg-transparent">
      <div className="flex shrink-0 items-center gap-0.5">
        <Tooltip content={t('webview.navigation.back')} placement="bottom">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={!isWebviewReady || !canGoBack}
            onClick={handleGoBack}
            className={navigationButtonClassName}
            aria-label={t('webview.navigation.back')}>
            <ArrowLeft size={14} />
          </Button>
        </Tooltip>
        <Tooltip content={t('webview.navigation.forward')} placement="bottom">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={!isWebviewReady || !canGoForward}
            onClick={handleGoForward}
            className={navigationButtonClassName}
            aria-label={t('webview.navigation.forward')}>
            <ArrowRight size={14} />
          </Button>
        </Tooltip>
        <Tooltip content={t('webview.navigation.reload')} placement="bottom">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={!isWebviewReady}
            onClick={handleReload}
            className={navigationButtonClassName}
            aria-label={t('webview.navigation.reload')}>
            <RotateCw size={14} />
          </Button>
        </Tooltip>
      </div>

      <Popover open={showHistory} onOpenChange={setHistoryOpen}>
        <PopoverAnchor asChild>
          <form
            className="@container/address relative mx-1 min-w-0 flex-1"
            onSubmit={(event) => {
              event.preventDefault()
              navigateToAddress(addressValue)
            }}>
            {showSiteInfo && (
              <WebviewSiteInfo
                webviewRef={webviewRef}
                webviewRevision={webviewRevision}
                currentUrl={currentPageUrl}
                isWebviewReady={isWebviewReady}
                isHostActive={isHostActive}
                permissionsEnabled={permissionsEnabled}
                open={siteInfoOpen && isHostActive}
                onOpenChange={handleSiteInfoOpenChange}
              />
            )}
            {permissionsEnabled && (
              <>
                <WebviewPermissionPrompt
                  webviewRef={webviewRef}
                  webviewRevision={webviewRevision}
                  isWebviewReady={isWebviewReady}
                  isHostActive={isHostActive}
                  suppressed={siteInfoOpen}
                />
                <WebviewPasswordPrompt
                  webviewRef={webviewRef}
                  isWebviewReady={isWebviewReady}
                  isHostActive={isHostActive}
                  suppressed={siteInfoOpen}
                />
              </>
            )}
            <Input
              ref={addressInputRef}
              type="text"
              inputMode="url"
              value={isAddressFocused ? addressValue : addressDisplay}
              onChange={(event) => {
                isAddressEditingRef.current = true
                userEditedRef.current = true
                setAddressValue(event.target.value)
                setSearch(event.target.value)
                setActiveSuggestion(-1)
                setHistoryOpen(true)
              }}
              onMouseDown={(event) => {
                if (event.button !== 0) return
                if (document.activeElement === event.currentTarget) {
                  if (historyEnabled && !historyOpen) setHistoryOpen(true)
                  return
                }
                // Without this, pointer drift during the focusing click extends the select-all into a partial range.
                event.preventDefault()
                event.currentTarget.focus()
              }}
              onFocus={handleAddressFocus}
              onBlur={handleAddressBlur}
              onKeyDown={handleAddressKeyDown}
              disabled={!isWebviewReady}
              aria-label={t('webview.navigation.address')}
              role={historyEnabled ? 'combobox' : undefined}
              aria-autocomplete={historyEnabled ? 'list' : undefined}
              aria-expanded={historyEnabled ? showHistory : undefined}
              aria-controls={showHistory ? historyListId : undefined}
              aria-activedescendant={selectedSuggestion ? `${historyListId}-${activeSuggestion}` : undefined}
              title={currentPageUrl}
              placeholder={t(
                historyEnabled ? 'webview.navigation.history_placeholder' : 'webview.navigation.address_placeholder'
              )}
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className={cn(
                'h-7 truncate rounded-md border-input bg-background text-xs shadow-none dark:[[data-workbench-group]_&]:bg-input/30',
                showSiteInfo ? 'ps-7.5 pe-2.5' : 'px-2.5',
                isAddressFocused ? 'text-foreground' : 'text-transparent'
              )}
            />
            {!isAddressFocused && (
              <span
                aria-hidden
                className={cn(
                  'pointer-events-none absolute inset-0 flex items-center gap-1.5 overflow-hidden text-xs md:text-sm',
                  showSiteInfo ? 'ps-7.5 pe-2.5' : 'px-2.5'
                )}>
                <span className="truncate text-muted-foreground @sm/address:shrink-0">{addressHost}</span>
                {addressTitle && (
                  <span className="hidden min-w-0 items-center gap-1.5 @sm/address:flex">
                    <span className="shrink-0 text-foreground-tertiary">/</span>
                    <span className="min-w-0 truncate text-foreground">{addressTitle}</span>
                  </span>
                )}
              </span>
            )}
          </form>
        </PopoverAnchor>
        <PopoverContent
          align="start"
          className="w-[var(--radix-popover-trigger-width)] p-0"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            if (event.target === addressInputRef.current) event.preventDefault()
          }}>
          {/* The padding sits inside the scroller so the active option's forced-colors outline isn't clipped. */}
          <div
            id={historyListId}
            role="listbox"
            aria-label={t('settings.browser.history')}
            className="max-h-82 overflow-y-auto p-1">
            {suggestions.map((visit, index) => (
              <Button
                key={visit.url}
                id={`${historyListId}-${index}`}
                role="option"
                aria-selected={index === activeSuggestion}
                tabIndex={-1}
                type="button"
                variant="ghost"
                className={cn(
                  'h-auto w-full justify-start gap-2 px-2 py-2 text-start',
                  // Focus stays in the address input; forced colors drop the fill, so outline the active option.
                  index === activeSuggestion && 'bg-accent forced-colors:outline-2'
                )}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => navigateToAddress(visit.url)}>
                <Avatar className="size-4 shrink-0 rounded-none">
                  <AvatarImage src={visit.favicon} alt="" />
                  <AvatarFallback className="rounded-none bg-transparent text-muted-foreground">
                    <Globe aria-hidden="true" className="size-4" />
                  </AvatarFallback>
                </Avatar>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{visit.title || visit.url}</span>
                  <span className="block truncate text-muted-foreground text-xs">{visit.url}</span>
                </span>
              </Button>
            ))}
          </div>
          {!suggestions.length && (
            <p role="status" className="px-3 py-4 text-muted-foreground text-sm">
              {t(
                historyError
                  ? 'settings.browser.error'
                  : historyLoading || search !== debouncedSearch
                    ? 'common.loading'
                    : search
                      ? 'settings.browser.noResults'
                      : 'settings.browser.empty'
              )}
            </p>
          )}
        </PopoverContent>
      </Popover>

      <div className="flex shrink-0 items-center gap-0.5">
        {onAnnotationSaved && (
          <WebviewAnnotationControls
            webviewRef={webviewRef}
            webviewRevision={webviewRevision}
            isWebviewReady={isWebviewReady}
            isHostActive={isHostActive}
            target={target}
            onAnnotationSaved={onAnnotationSaved}
          />
        )}
        <WebviewDownloads visible={historyEnabled} isHostActive={isHostActive} />
        <WebviewExtensions
          visible={historyEnabled}
          webviewRef={webviewRef}
          isWebviewReady={isWebviewReady}
          isHostActive={isHostActive}
        />
        {canOpenExternal ? (
          <Tooltip content={t('webview.navigation.open_external')} placement="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={handleOpenExternal}
              className={navigationButtonClassName}
              aria-label={t('webview.navigation.open_external')}>
              <ExternalLink size={14} />
            </Button>
          </Tooltip>
        ) : null}
        {toolbarActions}
      </div>
    </div>
  )
}

const navigationButtonClassName = cn(
  'rounded text-muted-foreground shadow-none active:scale-95',
  'hover:text-foreground disabled:cursor-default disabled:active:scale-100 disabled:hover:bg-transparent'
)
