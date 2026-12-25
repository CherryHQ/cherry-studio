import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, ChevronDown, GitBranch, Search } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { SWRConfig } from 'swr'
import useSWRInfinite from 'swr/infinite'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ScrollArea
} from '@cherrystudio/ui'

import type { BranchPage, BranchRow, GitRefItem, VcsRpcContract } from '../server/rpcContract'
import { REF_PAGE_SIZE as PAGE_SIZE } from '../shared/refList'
import type { PickerReadMode } from './useWorkspaceBranch'

const OPEN_HEAD_POLL_MS = 2_500

export interface GitRefPickerPopoverProps {
  readonly parentPath: string
  readonly activeRef?: string
  readonly pinActiveRef?: boolean
  readonly triggerText: string
  readonly triggerTestId: string
  readonly triggerClassName?: string
  readonly side?: 'top' | 'bottom'
  readonly disabled?: boolean
  readonly loadInitialBranch?: boolean
  readonly renderFooter?: (item: GitRefItem) => ReactNode
  readonly compare?: boolean
  readonly onSelect: (item: GitRefItem) => void
  readonly onCurrentBranchChange?: (branch: string | null, mode?: PickerReadMode) => void
}

export function GitRefPickerPopover({
  parentPath,
  activeRef,
  pinActiveRef = true,
  triggerText,
  triggerTestId,
  side,
  triggerClassName = 'h-6.5 max-w-64 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-background/70 hover:text-foreground',
  disabled,
  loadInitialBranch = true,
  renderFooter,
  compare,
  onSelect,
  onCurrentBranchChange
}: GitRefPickerPopoverProps) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [footerItem, setFooterItem] = useState<GitRefItem>()

  useEffect(() => {
    setFooterItem(undefined)
    if (!loadInitialBranch) return
    const controller = new AbortController()
    rpc.worktree
      .getCurrentBranch({ workspacePath: parentPath }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) onCurrentBranchChange?.(res.branch)
      })
      .catch(() => {
        if (!controller.signal.aborted) onCurrentBranchChange?.(null)
      })
    return () => controller.abort()
  }, [loadInitialBranch, onCurrentBranchChange, parentPath, rpc])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          setQuery('')
          setFooterItem(undefined)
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

      <PopoverContent
        side={side}
        align="end"
        className="flex max-h-(--radix-popover-content-available-height) w-96 max-w-[calc(100vw-1rem)] flex-col p-0">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('worktree.options.search_refs')}
            aria-label={t('worktree.options.search_refs')}
            className="h-7 rounded-none border-0 bg-transparent p-0 text-xs shadow-none outline-none md:text-xs dark:bg-transparent"
          />
        </div>
        <SWRConfig key={JSON.stringify([parentPath, query.trim()])} value={{ provider: () => new Map() }}>
          <BranchList
            parentPath={parentPath}
            query={query.trim()}
            activeRef={activeRef}
            pinActiveRef={pinActiveRef}
            compare={compare}
            onInitialSelection={renderFooter ? setFooterItem : undefined}
            onCurrentBranchChange={onCurrentBranchChange}
            onSelect={(item) => {
              onSelect(item)
              if (renderFooter && item.upstream) {
                setFooterItem(item)
                return
              }
              setFooterItem(undefined)
              setOpen(false)
              setQuery('')
            }}
          />
        </SWRConfig>
        {footerItem && footerItem.ref === activeRef && renderFooter?.(footerItem)}
      </PopoverContent>
    </Popover>
  )
}

function BranchList({
  parentPath,
  query,
  activeRef,
  pinActiveRef,
  compare,
  onInitialSelection,
  onSelect,
  onCurrentBranchChange
}: Pick<
  GitRefPickerPopoverProps,
  'parentPath' | 'activeRef' | 'pinActiveRef' | 'compare' | 'onSelect' | 'onCurrentBranchChange'
> & {
  query: string
  onInitialSelection?: (item: GitRefItem | undefined) => void
}) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  // Keep the pinned order stable if the selected base changes between pages.
  const [pinnedRef] = useState(pinActiveRef ? activeRef : undefined)
  const checkedCache = useRef(false)
  const [cached, setCached] = useState<BranchPage>()
  const [ready, setReady] = useState(!query)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => {
    const timer = query ? window.setTimeout(() => setReady(true), 120) : undefined
    return () => {
      window.clearTimeout(timer)
      pending.current?.abort()
    }
  }, [query])

  const { data, error, isValidating, size, setSize, mutate } = useSWRInfinite(
    (index, previous) =>
      ready && (!previous || index * PAGE_SIZE < previous.totalCount)
        ? (['vcs.branches', parentPath, query, pinnedRef, index * PAGE_SIZE] as const)
        : null,
    async ([, path, search, active, offset]: readonly [string, string, string, string | undefined, number]) => {
      const controller = new AbortController()
      pending.current = controller
      if (!offset && !search && !checkedCache.current) {
        checkedCache.current = true
        const page = await rpc.worktree.getCachedRefs(
          { parentPath: path, activeRef: active, limit: PAGE_SIZE },
          { signal: controller.signal }
        )
        controller.signal.throwIfAborted()
        if (page) {
          setCached(page)
          if (!page.shouldRevalidate) return page
        }
      }
      return rpc.worktree.listRefs(
        { parentPath: path, query: search || undefined, activeRef: active, offset, limit: PAGE_SIZE },
        { signal: controller.signal }
      )
    },
    { revalidateFirstPage: false, revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false }
  )
  const first = data?.[0] ?? cached
  useEffect(() => {
    if (!first || query) return
    onCurrentBranchChange?.(first.currentBranch, first === cached ? 'prefer-cache' : 'refresh')
    onInitialSelection?.(
      first.items.find(({ local }) => (pinnedRef ? local?.ref === pinnedRef : local?.isCurrent))?.local
    )
  }, [first, cached, query, pinnedRef, onCurrentBranchChange, onInitialSelection])

  const currentBranch = first?.currentBranch
  useEffect(() => {
    if (query || currentBranch === undefined || isValidating) return
    const controller = new AbortController()
    const { signal } = controller
    let checking = false
    const checkHead = async () => {
      if (checking) return
      checking = true
      try {
        const { branch } = await rpc.worktree.getCurrentBranch(
          { workspacePath: parentPath, readMode: 'refresh' },
          { signal }
        )
        if (signal.aborted || branch === currentBranch) return
        onCurrentBranchChange?.(branch, 'refresh')
        // A new HEAD can move from a later page to the first row.
        await mutate()
      } catch {
        // Keep the visible rows on transient failures and retry on the next tick.
      } finally {
        checking = false
      }
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void checkHead()
    }
    const timer = window.setInterval(checkHead, OPEN_HEAD_POLL_MS)
    window.addEventListener('focus', checkHead)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', checkHead)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [query, currentBranch, isValidating, rpc, parentPath, onCurrentBranchChange, mutate])

  const rows = useMemo(() => {
    const unique = new Map<string, BranchRow>()
    for (const page of data ?? (cached ? [cached] : [])) {
      for (const row of page.items) unique.set(row.name, row)
    }
    return [...unique.values()]
  }, [data, cached])
  const viewport = useRef<HTMLDivElement>(null)
  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => 32,
    overscan: 8
  })
  const visible = list.getVirtualItems()
  const atEnd = visible.at(-1)?.index === rows.length - 1
  const hasMore = size * PAGE_SIZE < (data?.at(-1)?.totalCount ?? 0)
  useEffect(() => {
    if (atEnd && hasMore && !error && !isValidating && data?.length === size) {
      void setSize(size + 1)
    }
  }, [atEnd, hasMore, error, isValidating, data, size, setSize])

  return (
    <ScrollArea className="max-h-72" viewportProps={{ ref: viewport }}>
      <div className="p-1">
        <div className="relative" style={{ height: list.getTotalSize() }}>
          {visible.map(({ index, start, size: height }) => {
            const { name, local, remotes } = rows[index]
            const item = local ?? remotes[0]
            const selected = activeRef === undefined ? item.isCurrent : item.ref === activeRef
            const tag = item.isCurrent
              ? t('worktree.ref.current')
              : item.isDefault
                ? t('worktree.ref.default')
                : item.isWorktree
                  ? t('worktree.ref.worktree')
                  : null
            const alternatives = local ? (compare ? remotes : []) : remotes.slice(1)
            const selectedRemote = alternatives.find((remote) => remote.ref === activeRef)
            return (
              <div
                key={name}
                style={{ height, transform: `translateY(${start}px)` }}
                className={`absolute top-0 left-0 w-full flex items-center gap-1 rounded-md pr-3 text-xs hover:bg-accent ${selected ? 'bg-accent text-accent-foreground' : ''}`}>
                <button
                  type="button"
                  title={item.name}
                  aria-pressed={selected}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left"
                  onClick={() => onSelect(item)}>
                  <Check className={`size-3.5 shrink-0 ${selected ? '' : 'invisible'}`} />
                  <span className="flex-1 truncate">{name}</span>
                  {tag && <span className="shrink-0 text-[11px] text-muted-foreground">{tag}</span>}
                  {!local && (
                    <span className="max-w-24 truncate text-[11px] text-muted-foreground">
                      {item.name.split('/')[0]}
                    </span>
                  )}
                </button>
                {alternatives.length > 0 && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-6 px-1 text-xs text-muted-foreground">
                        {selectedRemote && <Check className="size-3" />}
                        <span className="max-w-28 truncate">{selectedRemote?.name ?? t('worktree.ref.remote')}</span>
                        <ChevronDown className="size-3" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {alternatives.map((remote) => (
                        <DropdownMenuItem key={remote.ref} onSelect={() => onSelect(remote)}>
                          {remote.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            )
          })}
        </div>
        {error ? (
          <Button variant="ghost" className="w-full" onClick={() => void mutate()}>
            {t('changes.refresh')}
          </Button>
        ) : (
          (!ready || !rows.length || (size > 1 && isValidating && data?.length !== size)) && (
            <div role="status" className="px-3 py-3 text-center text-xs text-muted-foreground">
              {t(!ready || isValidating ? 'common.loading' : 'worktree.options.no_refs')}
            </div>
          )
        )}
      </div>
    </ScrollArea>
  )
}
