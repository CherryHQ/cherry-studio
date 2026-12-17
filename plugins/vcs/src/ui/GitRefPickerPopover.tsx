import { ChevronDown, ChevronRight, GitBranch, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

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
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [unfilteredState, setUnfilteredState] = useState<UnfilteredRefState | null>(null)
  const [searchState, setSearchState] = useState<SearchRefState | null>(null)
  const [expandedSections, setExpandedSections] = useState<{ local: boolean; remote: boolean }>({
    local: true,
    remote: false
  })
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())

  const trimmedQuery = query.trim()
  const unfilteredResult = unfilteredState?.workspacePath === parentPath ? unfilteredState : EMPTY_REF_LIST
  const allLoaded =
    unfilteredState?.workspacePath === parentPath && unfilteredState.totalCount <= unfilteredState.items.length

  const isServerSearch = Boolean(trimmedQuery) && !allLoaded

  useEffect(() => {
    if (!open || isServerSearch) return
    const controller = new AbortController()
    const { signal } = controller
    const input = { parentPath, limit: REF_LIST_LIMIT }
    void readPickerSnapshot(
      signal,
      (mode) =>
        mode === 'prefer-cache'
          ? rpc.worktree.getCachedRefs(input, { signal }).catch(() => null)
          : rpc.worktree.listRefs(input, { signal }),
      (res, mode) => {
        if (!res.shouldRevalidate) onCurrentBranchChange?.(res.currentBranch, mode)
        setUnfilteredState((prev) =>
          prev?.workspacePath === parentPath && sameRows(prev, res)
            ? prev
            : { workspacePath: parentPath, items: res.items, totalCount: res.totalCount }
        )
      }
    ).catch(() => {
      // A failed refresh must not clear rows already displayed.
    })
    return () => controller.abort()
  }, [isServerSearch, onCurrentBranchChange, open, parentPath, rpc])

  useEffect(() => {
    if (!open || !isServerSearch) return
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
  }, [isServerSearch, onCurrentBranchChange, open, parentPath, rpc, trimmedQuery])

  const localSearchResult = useMemo<RefListState>(() => {
    if (!trimmedQuery || !allLoaded) return EMPTY_REF_LIST
    const needle = trimmedQuery.toLowerCase()
    const matched = unfilteredResult.items.filter((item) => item.name.toLowerCase().includes(needle))
    return { items: matched, totalCount: matched.length }
  }, [allLoaded, trimmedQuery, unfilteredResult.items])

  const grouped = useMemo(
    () => (trimmedQuery ? null : groupGitRefs(unfilteredResult.items, activeRef, currentBranch)),
    [activeRef, currentBranch, trimmedQuery, unfilteredResult.items]
  )

  const matchedSearch =
    searchState &&
    searchState.workspacePath === parentPath &&
    searchState.query === trimmedQuery &&
    searchState.status === 'loaded'
      ? searchState
      : EMPTY_REF_LIST

  const displayResult = trimmedQuery ? (allLoaded ? localSearchResult : matchedSearch) : unfilteredResult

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
        className={`flex w-full items-center justify-between gap-2 rounded-sm py-1.5 text-left text-xs transition-colors hover:bg-accent hover:text-accent-foreground ${
          opts.className ?? 'px-2.5'
        } ${isSelected ? 'bg-accent text-accent-foreground' : 'text-foreground'}`}
        onClick={() => {
          onSelect(item)
          setOpen(false)
        }}>
        <span className="truncate">{label}</span>
        {tag && <span className="shrink-0 text-[11px] text-muted-foreground">{tag}</span>}
      </button>
    )
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (!nextOpen) {
          setQuery('')
          setSearchState(null)
          setUnfilteredState(null)
          setExpandedSections({ local: true, remote: false })
          setExpandedGroups(new Set())
        }
      }}>
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-testid={triggerTestId}
          className={triggerClassName}>
          <GitBranch className="size-3.5 shrink-0" />
          <span className="truncate">{triggerText}</span>
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('worktree.options.search_refs')}
            aria-label={t('worktree.options.search_refs')}
            className="h-7 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0"
          />
        </div>
        <ScrollArea className="max-h-72">
          {displayResult.items.length === 0 ? (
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
