import type { WebviewTag } from 'electron'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import type { Dispatch, FC, RefObject, SetStateAction } from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { toast } from '@renderer/services/toast'

type FoundInPageResult = Electron.FoundInPageResult

interface WebviewSearchProps {
  webviewRef: React.RefObject<WebviewTag | null>
  isWebviewReady: boolean
  targetId: string
  /**
   * Whether this instance answers the host window's Find shortcut. In split
   * view every pane mounts one of these, and the host `keydown` listener is
   * global — without a gate, one Ctrl/Cmd+F opens every pane's search at once.
   * Keys replayed from a guest route by target instead, so they ignore this.
   */
  hostShortcutEnabled?: boolean
}

const logger = loggerService.withContext('WebviewSearch')

const OVERLAY_SELECTOR = '[data-webview-search-overlay]'

interface WebviewSearchActionDeps {
  attachedWebviewRef: RefObject<WebviewTag | null>
  focusFrameRef: RefObject<number | null>
  inputRef: RefObject<HTMLInputElement | null>
  isWebviewReady: boolean
  query: string
  setActiveIndex: Dispatch<SetStateAction<number>>
  setIsVisible: Dispatch<SetStateAction<boolean>>
  setMatchCount: Dispatch<SetStateAction<number>>
  setQuery: Dispatch<SetStateAction<string>>
  t: (key: string) => string
  targetId: string
  webviewRef: RefObject<WebviewTag | null>
}

function createWebviewSearchActions(depsRef: { current: WebviewSearchActionDeps }) {
  const focusInput = () => {
    const { focusFrameRef, inputRef } = depsRef.current
    if (focusFrameRef.current !== null) {
      window.cancelAnimationFrame(focusFrameRef.current)
      focusFrameRef.current = null
    }
    focusFrameRef.current = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  }

  const resetSearchState = (options?: { keepQuery?: boolean }) => {
    const { setActiveIndex, setMatchCount, setQuery } = depsRef.current
    if (!options?.keepQuery) {
      setQuery('')
    }
    setMatchCount(0)
    setActiveIndex(0)
  }

  const ensureWebviewReady = (candidate: WebviewTag | null) => {
    const { targetId } = depsRef.current
    if (!candidate) return null
    try {
      const webContentsId = candidate.getWebContentsId?.()
      if (!webContentsId) {
        logger.debug('WebviewSearch: missing webContentsId before action', { targetId })
        return null
      }
    } catch (error) {
      logger.debug('WebviewSearch: getWebContentsId failed before action', { targetId, error })
      return null
    }

    return candidate
  }

  const stopFindOnWebview = (webview: WebviewTag | null) => {
    const { targetId } = depsRef.current
    const usable = ensureWebviewReady(webview)
    if (!usable) return false
    try {
      usable.stopFindInPage('clearSelection')
      return true
    } catch (error) {
      logger.debug('stopFindInPage failed', { targetId, error })
      return false
    }
  }

  const getUsableWebview = () => {
    const { attachedWebviewRef, webviewRef } = depsRef.current
    const candidates = [webviewRef.current, attachedWebviewRef.current]

    for (const candidate of candidates) {
      const usable = ensureWebviewReady(candidate)
      if (usable) {
        return usable
      }
    }

    return null
  }

  const stopSearch = () => {
    const target = getUsableWebview()
    if (!target) return
    stopFindOnWebview(target)
  }

  const closeSearch = () => {
    depsRef.current.setIsVisible(false)
    stopSearch()
    resetSearchState({ keepQuery: true })
  }

  const performSearch = (text: string, options?: Electron.FindInPageOptions) => {
    const { t } = depsRef.current
    const target = getUsableWebview()
    if (!target) {
      logger.debug('Skip performSearch: webview not attached')
      return
    }
    if (!text) {
      stopSearch()
      resetSearchState({ keepQuery: true })
      return
    }
    try {
      target.findInPage(text, options)
    } catch (error) {
      logger.error('findInPage failed', { error })
      toast.error(t('common.error'))
    }
  }

  const handleFoundInPage = (event: Event & { result?: FoundInPageResult }) => {
    if (!event.result) return

    const { setActiveIndex, setMatchCount } = depsRef.current
    const { activeMatchOrdinal, matches } = event.result

    if (matches !== undefined) {
      setMatchCount(matches)
    }

    if (activeMatchOrdinal !== undefined) {
      setActiveIndex(activeMatchOrdinal)
    }
  }

  const openSearch = () => {
    const { isWebviewReady, setIsVisible } = depsRef.current
    if (!isWebviewReady) {
      logger.debug('Skip openSearch: webview not ready')
      return
    }
    setIsVisible(true)
    focusInput()
  }

  const goToNext = () => {
    const { query } = depsRef.current
    if (!query) return
    performSearch(query, { forward: true, findNext: true })
  }

  const goToPrevious = () => {
    const { query } = depsRef.current
    if (!query) return
    performSearch(query, { forward: false, findNext: true })
  }

  return {
    closeSearch,
    focusInput,
    goToNext,
    goToPrevious,
    handleFoundInPage,
    openSearch,
    performSearch,
    resetSearchState,
    stopFindOnWebview,
    stopSearch
  }
}

const WebviewSearch: FC<WebviewSearchProps> = ({
  webviewRef,
  isWebviewReady,
  targetId,
  hostShortcutEnabled = true
}) => {
  const { t } = useTranslation()
  const [isVisible, setIsVisible] = useState(false)
  const [query, setQuery] = useState('')
  const [matchCount, setMatchCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const focusFrameRef = useRef<number | null>(null)
  const lastTargetIdRef = useRef<string>(targetId)
  const attachedWebviewRef = useRef<WebviewTag | null>(null)
  const activeWebview = webviewRef.current ?? null

  const [depsRef] = useState<{ current: WebviewSearchActionDeps }>(() => ({
    current: {
      attachedWebviewRef,
      focusFrameRef,
      inputRef,
      isWebviewReady,
      query,
      setActiveIndex,
      setIsVisible,
      setMatchCount,
      setQuery,
      t,
      targetId,
      webviewRef
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      attachedWebviewRef,
      focusFrameRef,
      inputRef,
      isWebviewReady,
      query,
      setActiveIndex,
      setIsVisible,
      setMatchCount,
      setQuery,
      t,
      targetId,
      webviewRef
    }
  }, [depsRef, isWebviewReady, query, t, targetId, webviewRef])
  const [actions] = useState(() => createWebviewSearchActions(depsRef))
  const {
    closeSearch,
    focusInput,
    goToNext,
    goToPrevious,
    handleFoundInPage,
    openSearch,
    performSearch,
    resetSearchState,
    stopFindOnWebview,
    stopSearch
  } = actions

  useEffect(() => {
    attachedWebviewRef.current = activeWebview
    if (!activeWebview) {
      return
    }

    const handle = handleFoundInPage
    activeWebview.addEventListener('found-in-page', handle)

    return () => {
      activeWebview.removeEventListener('found-in-page', handle)
      if (attachedWebviewRef.current === activeWebview) {
        stopFindOnWebview(activeWebview)
        attachedWebviewRef.current = null
      }
    }
  }, [activeWebview, handleFoundInPage, stopFindOnWebview])

  useEffect(() => {
    if (!isVisible) return
    focusInput()
  }, [focusInput, isVisible])

  useEffect(() => {
    if (!isVisible) return
    if (!query) {
      performSearch('')
      return
    }
    performSearch(query)
  }, [activeWebview, isVisible, performSearch, query])

  useEffect(() => {
    const handleKeydown = (event: KeyboardEvent) => {
      // A key replayed from a MiniApp guest carries its `<webview>` as target, which
      // names the pane it belongs to. Host keys have no such owner and fall through
      // to the ownership rules below.
      const guestTarget = event.target instanceof Element && event.target.tagName === 'WEBVIEW' ? event.target : null
      if (guestTarget && guestTarget !== webviewRef.current) return

      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        // Only the pane that owns the shortcut opens; the others must not, or
        // one keypress opens every mounted pane's search overlay.
        if (!guestTarget && !hostShortcutEnabled) return
        event.preventDefault()
        openSearch()
        return
      }

      if (!isVisible) return

      // Escape can fall back to the lone overlay or owning pane; with rivals,
      // a focused overlay takes precedence over pane ownership.
      const active = document.activeElement
      const ownsFocus = overlayRef.current?.contains(active) ?? false
      const overlayFocused = active instanceof Element && active.closest(OVERLAY_SELECTOR) !== null
      const hasRival = document.querySelectorAll(OVERLAY_SELECTOR).length > 1
      if (!guestTarget && hasRival && (overlayFocused ? !ownsFocus : !hostShortcutEnabled)) return

      if (event.key === 'Escape') {
        event.preventDefault()
        closeSearch()
        return
      }

      if (event.key === 'Enter') {
        if (!guestTarget && !ownsFocus) return
        event.preventDefault()
        if (event.shiftKey) {
          goToPrevious()
        } else {
          goToNext()
        }
      }
    }

    window.addEventListener('keydown', handleKeydown, true)
    return () => {
      window.removeEventListener('keydown', handleKeydown, true)
    }
  }, [closeSearch, goToNext, goToPrevious, hostShortcutEnabled, isVisible, openSearch, webviewRef])

  useEffect(() => {
    if (!isWebviewReady) {
      setIsVisible(false)
      resetSearchState()
      stopSearch()
      return
    }
  }, [isWebviewReady, resetSearchState, stopSearch])

  useEffect(() => {
    if (!targetId) return
    if (lastTargetIdRef.current === targetId) return
    lastTargetIdRef.current = targetId
    setIsVisible(false)
    resetSearchState()
    stopSearch()
  }, [targetId, resetSearchState, stopSearch])

  useEffect(() => {
    return () => {
      stopSearch()
      if (focusFrameRef.current !== null) {
        window.cancelAnimationFrame(focusFrameRef.current)
        focusFrameRef.current = null
      }
    }
  }, [stopSearch])

  if (!isVisible) {
    return null
  }

  const matchLabel = `${matchCount > 0 ? Math.max(activeIndex, 1) : 0}/${matchCount}`
  const noResultTitle = matchCount === 0 && query ? t('common.no_results') : undefined
  const disableNavigation = !query || matchCount === 0

  return (
    <div
      ref={overlayRef}
      data-webview-search-overlay=""
      className="pointer-events-auto absolute top-3 right-3 z-50 flex items-center gap-2 rounded-xl border border-border bg-card px-2 py-1 shadow-lg">
      <Input
        ref={inputRef}
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        spellCheck={false}
        placeholder={t('common.search')}
        className="h-8 w-60 border-0 bg-transparent px-2 py-0 shadow-none focus-visible:border-transparent focus-visible:ring-0 focus-visible:outline-none"
      />
      <span
        className="min-w-11 text-center text-sm text-muted-foreground tabular-nums"
        title={noResultTitle}
        role="status"
        aria-live="polite"
        aria-atomic="true">
        {matchLabel}
      </span>
      <div className="h-4 w-px bg-border" />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        onClick={goToPrevious}
        disabled={disableNavigation}
        aria-label={t('common.previous_match')}
        className="text-muted-foreground shadow-none hover:text-foreground">
        <ChevronUp size={16} />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        onClick={goToNext}
        disabled={disableNavigation}
        aria-label={t('common.next_match')}
        className="text-muted-foreground shadow-none hover:text-foreground">
        <ChevronDown size={16} />
      </Button>
      <div className="h-4 w-px bg-border" />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        onClick={closeSearch}
        aria-label={t('common.close')}
        className="text-muted-foreground shadow-none hover:text-foreground">
        <X size={16} />
      </Button>
    </div>
  )
}

export default WebviewSearch
