import { ChevronDown, ChevronRight, GitBranch, LoaderCircle, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { Button, Input, Popover, PopoverContent, PopoverTrigger, ScrollArea } from '@cherrystudio/ui'

import type { GitRefItem, VcsRpcContract } from '../server/rpcContract'
import { REF_LIST_LIMIT } from '../shared/refList'
import { groupGitRefs, isActiveGitRef, isCurrentGitRef } from './groupGitRefs'
import { type PickerReadMode, readPickerSnapshot } from './useWorkspaceBranch'

interface RefListState {
  readonly items: readonly GitRefItem[]
  readonly totalCount: number
}

interface UnfilteredRefState extends RefListState {
  readonly workspacePath: string
}

interface SearchRefState extends RefListState {
  readonly workspacePath: string
  readonly query: string
  readonly status: 'loading' | 'loaded' | 'error'
}

const EMPTY_REF_LIST: RefListState = { items: [], totalCount: 0 }

type PickerPhase = 'checking' | 'loading' | 'refreshing' | 'ready' | 'failed'

function sameRows(previous: RefListState, next: RefListState): boolean {
  return (
    previous.totalCount === next.totalCount &&
    previous.items.length === next.items.length &&
    previous.items.every((item, i) => {
      const row = next.items[i]
      return (
        item.ref === row.ref &&
        item.isCurrent === row.isCurrent &&
        item.isDefault === row.isDefault &&
        item.isWorktree === row.isWorktree
      )
    })
  )
}

export interface GitRefPickerPopoverProps {
  readonly parentPath: string
  readonly activeRef?: string
  readonly currentBranch?: string | null
  readonly triggerText: string
  readonly triggerTestId: string
  readonly triggerClassName?: string
  readonly disabled?: boolean
  readonly onSelect: (item: GitRefItem) => void
  readonly onCurrentBranchChange?: (branch: string | null, mode: PickerReadMode) => void
}

/**
 * Shared collapsible Git ref picker popover supporting pinned refs,
 * Local/Remote prefix folders, and instant flat search results.
 */
export function GitRefPickerPopover({
  parentPath,
  activeRef,
  currentBranch,
  triggerText,
  triggerTestId,
  triggerClassName = 'h-7 max-w-64 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground',
  disabled,
  onSelect,
  onCurrentBranchChange
}: GitRefPickerPopoverProps) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [isRequested, setIsRequested] = useState(false)
  const [phase, setPhase] = useState<PickerPhase>('checking')
  const [query, setQuery] = useState('')
  const [retryCount, retry] = useReducer((count: number) => count + 1, 0)
  const inputRef = useRef<HTMLInputElement>(null)
  const [unfilteredState, setUnfilteredState] = useState<UnfilteredRefState | null>(null)
  const [searchState, setSearchState] = useState<SearchRefState | null>(null)
  const [expandedSections, setExpandedSections] = useState<{ local: boolean; remote: boolean }>({
    local: true,
    remote: false
  })
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())

  // Measure the popover with its first result. A tiny pending panel would jump when IPC completes.
  const isOpening = phase === 'checking' || phase === 'loading'
  const shouldShowLoader = isRequested && phase === 'loading'

  // Keep the outgoing menu intact until Radix detaches it. Its delayed focus
  // restoration callback may run after the next menu has already opened.
  const contentRef = useRef<HTMLDivElement | null>(null)
  const bindContent = useCallback(
    (content: HTMLDivElement | null) => {
      contentRef.current = content
      if (content || isRequested) return
      setSearchState(null)
      setUnfilteredState(null)
    },
    [isRequested]
  )

  const trimmedQuery = query.trim()
  const unfilteredResult = unfilteredState?.workspacePath === parentPath ? unfilteredState : EMPTY_REF_LIST
  const isFullyLoaded =
    unfilteredState?.workspacePath === parentPath && unfilteredState.totalCount <= unfilteredState.items.length
  const isServerSearch = Boolean(trimmedQuery) && ((phase === 'ready' && !isFullyLoaded) || phase === 'failed')

  // A live search can invalidate the full snapshot. Rejoin the server's list when the query is cleared.
  useEffect(() => {
    if (!isRequested || isServerSearch) return
    const controller = new AbortController()
    const { signal } = controller
    const input = { parentPath, limit: REF_LIST_LIMIT }
    const waitForRows = () => setPhase((previous) => (previous === 'checking' ? 'loading' : 'refreshing'))
    void readPickerSnapshot(
      signal,
      (mode) =>
        mode === 'prefer-cache'
          ? rpc.worktree.getCachedRefs(input, { signal }).catch(() => null)
          : rpc.worktree.listRefs(input, { signal }),
      (res, mode) => {
        if (res.shouldRevalidate && !res.items.length) {
          waitForRows()
          return
        }
        if (!res.shouldRevalidate) onCurrentBranchChange?.(res.currentBranch, mode)
        setUnfilteredState((prev) =>
          prev?.workspacePath === parentPath && sameRows(prev, res)
            ? prev
            : { workspacePath: parentPath, items: res.items, totalCount: res.totalCount }
        )
        setPhase(res.shouldRevalidate ? 'refreshing' : 'ready')
      },
      waitForRows
    ).catch(() => {
      // Even a previously complete snapshot can miss new refs after a failed refresh.
      if (!signal.aborted) setPhase('failed')
    })
    return () => controller.abort()
  }, [isRequested, isServerSearch, onCurrentBranchChange, parentPath, retryCount, rpc])

  useEffect(() => {
    if (!isRequested || !isServerSearch) return
    const controller = new AbortController()
    setSearchState({ workspacePath: parentPath, query: trimmedQuery, status: 'loading', items: [], totalCount: 0 })
    const timer = window.setTimeout(() => {
      rpc.worktree
        .listRefs({ parentPath, query: trimmedQuery, limit: REF_LIST_LIMIT }, { signal: controller.signal })
        .then((res) => {
          if (!controller.signal.aborted) {
            onCurrentBranchChange?.(res.currentBranch, 'refresh')
            setSearchState({
              workspacePath: parentPath,
              query: trimmedQuery,
              status: 'loaded',
              items: res.items,
              totalCount: res.totalCount
            })
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearchState({
              workspacePath: parentPath,
              query: trimmedQuery,
              status: 'error',
              items: [],
              totalCount: 0
            })
          }
        })
    }, 120)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [isRequested, isServerSearch, onCurrentBranchChange, parentPath, retryCount, rpc, trimmedQuery])

  const localSearchResult = useMemo<RefListState>(() => {
    if (!trimmedQuery) return EMPTY_REF_LIST
    const needle = trimmedQuery.toLowerCase()
    const matched = unfilteredResult.items.filter((item) => item.name.toLowerCase().includes(needle))
    return { items: matched, totalCount: matched.length }
  }, [trimmedQuery, unfilteredResult.items])

  const grouped = useMemo(
    () => (trimmedQuery ? null : groupGitRefs(unfilteredResult.items, activeRef, currentBranch)),
    [activeRef, currentBranch, trimmedQuery, unfilteredResult.items]
  )

  const matchedSearch =
    isServerSearch &&
    searchState &&
    searchState.workspacePath === parentPath &&
    searchState.query === trimmedQuery &&
    searchState.status === 'loaded'
      ? searchState
      : localSearchResult

  const displayResult = trimmedQuery ? matchedSearch : unfilteredResult
  const isSearching =
    !displayResult.items.length &&
    (phase === 'refreshing' ||
      (isServerSearch && (searchState?.query !== trimmedQuery || searchState.status === 'loading')))
  const hasReadError = isServerSearch ? searchState?.status === 'error' : phase === 'failed'

  const searchSections = useMemo(() => {
    if (!trimmedQuery) return null
    const local = displayResult.items.filter((item) => item.kind === 'local')
    const remote = displayResult.items.filter((item) => item.kind === 'remote')
    return { local, remote }
  }, [displayResult.items, trimmedQuery])

  const getTag = (item: GitRefItem, includeRemote: boolean): string | null => {
    if (isCurrentGitRef(item, currentBranch)) return t('worktree.ref.current')
    if (item.isDefault) return t('worktree.ref.default')
    if (item.isWorktree) return t('worktree.ref.worktree')
    if (includeRemote && item.kind === 'remote') return t('worktree.ref.remote')
    return null
  }

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const renderRefRow = (
    item: GitRefItem,
    label: string,
    opts: { readonly includeRemoteTag: boolean; readonly className?: string }
  ) => {
    const tag = getTag(item, opts.includeRemoteTag)
    const isSelected = isActiveGitRef(item, activeRef)
    return (
      <button
        key={`${item.kind}:${item.ref}`}
        type="button"
        title={item.name}
        aria-current={isSelected || undefined}
        className={`flex w-full items-center justify-between gap-2 rounded-sm py-1.5 text-left text-xs transition-colors hover:bg-accent hover:text-accent-foreground ${
          opts.className ?? 'px-2.5'
        } ${isSelected ? 'bg-accent text-accent-foreground' : 'text-foreground'}`}
        onClick={() => {
          onSelect(item)
          setIsRequested(false)
        }}>
        <span className="truncate">{label}</span>
        {tag && <span className="shrink-0 text-[11px] text-muted-foreground">{tag}</span>}
      </button>
    )
  }

  return (
    <Popover
      open={isRequested}
      onOpenChange={(shouldOpen) => {
        if (shouldOpen) {
          setQuery('')
          setExpandedSections({ local: true, remote: false })
          setExpandedGroups(new Set())
          setPhase('checking')
        }
        setIsRequested(shouldOpen)
      }}>
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-busy={shouldShowLoader || undefined}
          onBlur={() => {
            if (isOpening) setIsRequested(false)
          }}
          data-testid={triggerTestId}
          className={triggerClassName}>
          <GitBranch className="size-3.5 shrink-0" />
          <span className="truncate">{triggerText}</span>
          {shouldShowLoader ? (
            <LoaderCircle className="size-3 shrink-0 motion-safe:animate-spin" />
          ) : (
            <ChevronDown className="size-3 shrink-0" />
          )}
        </Button>
      </PopoverTrigger>
      {/* Register the Radix layer immediately so Escape cannot dismiss a parent
          dialog. Mount a fresh focus scope with the first visible results. */}
      <PopoverContent
        key={isOpening ? 'pending' : 'menu'}
        hidden={isOpening}
        onOpenAutoFocus={isOpening ? (event) => event.preventDefault() : undefined}
        onCloseAutoFocus={(event) => {
          if (isOpening || contentRef.current) event.preventDefault()
        }}
        ref={bindContent}
        side="top"
        align="end"
        className="w-80 p-0">
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('worktree.options.search_refs')}
            aria-label={t('worktree.options.search_refs')}
            className="h-7 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:outline-hidden"
          />
        </div>
        <ScrollArea className="max-h-72" aria-busy={isSearching || undefined}>
          {isOpening ? null : isSearching ? (
            <div
              role="progressbar"
              aria-label={t('worktree.options.search_refs')}
              className="flex justify-center py-4 text-muted-foreground">
              <LoaderCircle className="size-4 motion-safe:animate-spin" />
            </div>
          ) : hasReadError && !displayResult.items.length ? (
            <div className="flex justify-center py-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  inputRef.current?.focus()
                  retry()
                }}>
                {t('common.retry')}
              </Button>
            </div>
          ) : displayResult.items.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">{t('worktree.options.no_refs')}</div>
          ) : searchSections ? (
            <div className="p-1">
              {searchSections.local.length > 0 && (
                <div>
                  <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                    <span>{t('worktree.ref.local')}</span>
                    <span className="tabular-nums">{searchSections.local.length}</span>
                  </div>
                  {searchSections.local.map((item) => renderRefRow(item, item.name, { includeRemoteTag: false }))}
                </div>
              )}
              {searchSections.remote.length > 0 && (
                <div className={searchSections.local.length > 0 ? 'mt-1 border-t border-border/60 pt-1' : undefined}>
                  <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                    <span>{t('worktree.ref.remote')}</span>
                    <span className="tabular-nums">{searchSections.remote.length}</span>
                  </div>
                  {searchSections.remote.map((item) => renderRefRow(item, item.name, { includeRemoteTag: false }))}
                </div>
              )}
            </div>
          ) : (
            grouped && (
              <div className="p-1">
                {grouped.pinned.map((item) => renderRefRow(item, item.name, { includeRemoteTag: true }))}
                {grouped.pinned.length > 0 && grouped.sections.length > 0 && (
                  <div className="my-1 border-b border-border/60" />
                )}
                {grouped.sections.map((section) => {
                  const sectionExpanded = expandedSections[section.kind]
                  const sectionLabel = section.kind === 'local' ? t('worktree.ref.local') : t('worktree.ref.remote')
                  return (
                    <div key={section.kind}>
                      <button
                        type="button"
                        aria-expanded={sectionExpanded}
                        data-testid={`worktree-ref-section-${section.kind}`}
                        className="flex w-full items-center justify-between rounded-sm px-2 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                        onClick={() =>
                          setExpandedSections((prev) => ({ ...prev, [section.kind]: !prev[section.kind] }))
                        }>
                        <span className="flex items-center gap-1.5">
                          {sectionExpanded ? (
                            <ChevronDown className="size-3.5 shrink-0" />
                          ) : (
                            <ChevronRight className="size-3.5 shrink-0" />
                          )}
                          <span>{sectionLabel}</span>
                        </span>
                        <span className="tabular-nums">{section.totalCount}</span>
                      </button>
                      {sectionExpanded && (
                        <div>
                          {section.direct.map((entry) =>
                            renderRefRow(entry.item, entry.displayName, {
                              includeRemoteTag: false,
                              className: 'pl-5 pr-2.5'
                            })
                          )}
                          {section.groups.map((group) => {
                            const groupExpanded = expandedGroups.has(group.key)
                            const groupLabel = group.isOther ? t('worktree.ref.other') : group.label
                            return (
                              <div key={group.key}>
                                <button
                                  type="button"
                                  aria-expanded={groupExpanded}
                                  data-testid={`worktree-ref-group-${group.key}`}
                                  className="flex w-full items-center justify-between gap-2 rounded-sm py-1 pl-4 pr-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                                  onClick={() => toggleGroup(group.key)}>
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    {groupExpanded ? (
                                      <ChevronDown className="size-3 shrink-0" />
                                    ) : (
                                      <ChevronRight className="size-3 shrink-0" />
                                    )}
                                    <span className="truncate font-medium">{groupLabel}</span>
                                  </span>
                                  <span className="shrink-0 text-[11px] tabular-nums">{group.items.length}</span>
                                </button>
                                {groupExpanded &&
                                  group.items.map((entry) =>
                                    renderRefRow(entry.item, entry.displayName, {
                                      includeRemoteTag: false,
                                      className: 'pl-8 pr-2.5'
                                    })
                                  )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          )}
        </ScrollArea>
        {displayResult.totalCount > displayResult.items.length && (
          <div className="border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
            {t('worktree.options.showing_refs', {
              shown: displayResult.items.length,
              total: displayResult.totalCount
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
