import { History, Search, Zap } from 'lucide-react'
import { type FocusEvent, type MouseEvent, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, ScrollArea } from '@cherrystudio/ui'

import RecallHistoryList from './RecallHistoryList'
import { useRecallQuery, useRecallResult } from './RecallTestProvider'

const RecallSearchBar = () => {
  const { t } = useTranslation()
  const queryInputRef = useRef<HTMLInputElement>(null)
  const searchGroupRef = useRef<HTMLDivElement>(null)
  const {
    state: { query, historyItems, isHistoryOpen },
    actions: { setQuery, setHistoryOpen, runSearch, selectHistory }
  } = useRecallQuery()
  const {
    state: { isSearching }
  } = useRecallResult()
  const canSearch = query.trim().length > 0 && !isSearching
  const hasHistory = historyItems.length > 0
  const isHistoryVisible = hasHistory && isHistoryOpen

  useEffect(() => {
    const group = searchGroupRef.current
    if (!isHistoryVisible || !group) return
    const { ownerDocument } = group
    const ownerWindow = ownerDocument.defaultView
    if (!ownerWindow) return

    const dismissHistoryOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (!event.composedPath().includes(group)) return
      // Keep the IME default action while preventing the drawer from closing.
      // oxlint-disable-next-line no-deprecated
      if (event.isComposing || event.keyCode === 229) {
        event.stopPropagation()
        return
      }

      event.preventDefault()
      event.stopPropagation()
      const input = queryInputRef.current
      if (input && input !== ownerDocument.activeElement) input.focus()
      setHistoryOpen(false)
    }

    ownerWindow.addEventListener('keydown', dismissHistoryOnEscape, { capture: true })
    return () => ownerWindow.removeEventListener('keydown', dismissHistoryOnEscape, { capture: true })
  }, [isHistoryVisible, setHistoryOpen])

  const closeHistoryOnFocusLeave = (event: FocusEvent<HTMLDivElement>) => {
    const group = event.currentTarget
    if (group.contains(event.relatedTarget)) return

    // Let the next control receive focus before unmounting the focused history button.
    requestAnimationFrame(() => {
      if (!group.contains(group.ownerDocument.activeElement)) setHistoryOpen(false)
    })
  }

  const keepInputFocus = (event: MouseEvent) => {
    event.preventDefault()
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl items-center gap-2">
      {/* Inset focus ring: an outset ring is painted outside the wrapper's box and gets
          clipped by the panel's `overflow-x-hidden` ancestor (and overlapped by the open
          history dropdown), leaving the lower/right edge incomplete. Drawing it inset keeps
          the whole focus border within the wrapper, so it always renders fully. */}
      <div
        ref={searchGroupRef}
        className="relative flex flex-1 items-center gap-1.5 rounded-lg border border-border-subtle bg-transparent px-2.5 py-1.25 transition-all focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/50 focus-within:ring-inset"
        onBlur={closeHistoryOnFocusLeave}>
        <Search className="size-3.5 shrink-0 text-foreground-tertiary" />
        <Input
          ref={queryInputRef}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onFocus={() => setHistoryOpen(hasHistory)}
          onKeyDown={(event) => {
            // Some browsers only identify IME keydowns by key code 229.
            // oxlint-disable-next-line no-deprecated
            if (event.nativeEvent.isComposing || event.keyCode === 229) return

            if (event.key === 'Enter' && canSearch) {
              runSearch()
              setHistoryOpen(false)
            }
          }}
          placeholder={t('knowledge.recall.placeholder')}
          className="h-auto flex-1 border-0 bg-transparent px-0 py-0 text-sm leading-5 text-foreground shadow-none placeholder:text-sm placeholder:text-muted-foreground focus-visible:border-0 focus-visible:ring-0 focus-visible:outline-none"
        />
        {hasHistory ? (
          <Button
            type="button"
            variant="ghost"
            tabIndex={-1}
            className={`min-h-0 shrink-0 rounded-none p-0 shadow-none transition-colors hover:bg-transparent hover:text-foreground ${isHistoryOpen ? 'text-primary' : 'text-muted-foreground'}`}
            onMouseDown={keepInputFocus}
            onClick={(event) => {
              event.stopPropagation()
              setHistoryOpen(!isHistoryOpen)
            }}
            aria-label={t('knowledge.recall.history_title')}>
            <History className="size-3.5" />
          </Button>
        ) : null}

        {isHistoryVisible ? (
          <div
            data-recall-history
            className="absolute top-full right-0 left-0 z-300 mt-1 rounded-lg border border-border bg-popover shadow-lg"
            onMouseDown={keepInputFocus}>
            <ScrollArea type="auto" className="max-h-45" contentProps={{ className: 'p-1' }}>
              <RecallHistoryList
                onSelect={(item) => {
                  // Focusing the input can open history, so restore focus before selecting the item closes it.
                  queryInputRef.current?.focus()
                  selectHistory(item)
                }}
              />
            </ScrollArea>
          </div>
        ) : null}
      </div>

      <Button
        type="button"
        variant="default"
        size="sm"
        disabled={!canSearch}
        onClick={() => {
          runSearch()
          setHistoryOpen(false)
        }}>
        <Zap className="size-3.5" />
        {t('knowledge.recall.submit')}
      </Button>
    </div>
  )
}

export default RecallSearchBar
