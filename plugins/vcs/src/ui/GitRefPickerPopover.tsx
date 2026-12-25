import { Check, ChevronDown, GitBranch } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { SWRConfig } from 'swr'
import useSWRInfinite from 'swr/infinite'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EntitySelector,
  MenuItem
} from '@cherrystudio/ui'

import type { BranchPage, BranchRow, GitRefItem, VcsRpcContract } from '../server/rpcContract'
import { REF_PAGE_SIZE as PAGE_SIZE } from '../shared/refList'
import type { PickerReadMode } from './useWorkspaceBranch'

export interface GitRefPickerPopoverProps {
  readonly parentPath: string
  readonly activeRef?: string
  readonly triggerText: string
  readonly triggerTestId: string
  readonly triggerClassName?: string
  readonly side?: 'top' | 'bottom'
  readonly disabled?: boolean
  readonly loadInitialBranch?: boolean
  readonly renderFooter?: (item: GitRefItem) => ReactNode
  readonly renderRowHint?: (item: GitRefItem) => ReactNode
  readonly compare?: boolean
  readonly onSelect: (item: GitRefItem) => void
  readonly onCurrentBranchChange?: (branch: string | null, mode?: PickerReadMode) => void
}

interface BranchOption extends BranchRow {
  readonly id: string
  readonly item: GitRefItem
}

export function GitRefPickerPopover(props: GitRefPickerPopoverProps) {
  const swrConfig = useMemo(() => ({ provider: () => new Map() }), [])
  return (
    <SWRConfig value={swrConfig}>
      <GitRefPickerPopoverInner {...props} />
    </SWRConfig>
  )
}

function GitRefPickerPopoverInner({
  parentPath,
  activeRef,
  triggerText,
  triggerTestId,
  side,
  triggerClassName = 'h-6.5 max-w-64 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-background/70 hover:text-foreground',
  disabled,
  loadInitialBranch = true,
  renderFooter,
  renderRowHint,
  compare,
  onSelect,
  onCurrentBranchChange
}: GitRefPickerPopoverProps) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [open, setOpen] = useState(false)
  const [openSeq, setOpenSeq] = useState(0)
  const [query, setQuery] = useState('')
  const [pinnedRef, setPinnedRef] = useState(activeRef)
  const [cached, setCached] = useState<BranchPage>()
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const pending = useRef<AbortController | null>(null)
  const trimmedQuery = query.trim()
  const isDebouncing = trimmedQuery !== '' && trimmedQuery !== debouncedQuery
  const activeQuery = trimmedQuery === '' ? '' : debouncedQuery

  useEffect(() => {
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

  useEffect(() => {
    if (!open) return
    if (!trimmedQuery) {
      setDebouncedQuery('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmedQuery), 120)
    return () => {
      window.clearTimeout(timer)
      pending.current?.abort()
    }
  }, [open, trimmedQuery])

  useEffect(() => {
    setCached(undefined)
  }, [parentPath, trimmedQuery, openSeq])

  const { data, error, isValidating, size, setSize, mutate } = useSWRInfinite(
    (index, previous) =>
      open && !isDebouncing && (!previous || index * PAGE_SIZE < previous.totalCount)
        ? (['vcs.branches', openSeq, parentPath, activeQuery, pinnedRef, index * PAGE_SIZE] as const)
        : null,
    async ([, , path, search, active, offset]: readonly [
      string,
      number,
      string,
      string,
      string | undefined,
      number
    ]) => {
      const controller = new AbortController()
      pending.current = controller
      if (!offset && !search) {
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
    if (!open || !first || trimmedQuery) return
    onCurrentBranchChange?.(first.currentBranch, first === cached ? 'prefer-cache' : 'refresh')
  }, [open, first, cached, trimmedQuery, onCurrentBranchChange])

  const options = useMemo<BranchOption[]>(() => {
    const unique = new Map<string, BranchOption>()
    for (const page of data ?? (cached ? [cached] : [])) {
      for (const row of page.items) {
        const item = row.local ?? row.remotes[0]
        if (!item) continue
        unique.set(row.name, { ...row, id: item.ref, item })
      }
    }
    return [...unique.values()]
  }, [data, cached])

  const selectedValue = useMemo(() => {
    if (activeRef !== undefined) return activeRef
    return options.find((opt) => opt.item.isCurrent)?.id ?? null
  }, [activeRef, options])

  const footerItem = useMemo(() => {
    if (!renderFooter) return undefined
    if (activeRef) {
      for (const opt of options) {
        if (opt.local?.ref === activeRef) return opt.local
        const matchingRemote = opt.remotes.find((remote) => remote.ref === activeRef)
        if (matchingRemote) return matchingRemote
      }
      return undefined
    }
    return options.find((opt) => opt.item.isCurrent)?.item
  }, [activeRef, options, renderFooter])

  const hasMore = size * PAGE_SIZE < (data?.at(-1)?.totalCount ?? 0)
  const handleReachEnd = useCallback(() => {
    if (hasMore && !error && !isValidating && data?.length === size) {
      void setSize(size + 1)
    }
  }, [hasMore, error, isValidating, data, size, setSize])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (disabled && next) return
      setOpen(next)
      if (next) {
        // Keep the pinned row order stable while the popover is open.
        setPinnedRef(activeRef)
        setOpenSeq((seq) => seq + 1)
      } else {
        pending.current?.abort()
        setQuery('')
        setDebouncedQuery('')
        setCached(undefined)
      }
    },
    [activeRef, disabled]
  )

  const optionById = useMemo(() => new Map(options.map((opt) => [opt.id, opt.item])), [options])

  const handleSelectId = useCallback(
    (selectedId: string | string[]) => {
      if (typeof selectedId !== 'string') return
      const item = optionById.get(selectedId)
      if (item) onSelect(item)
    },
    [optionById, onSelect]
  )

  const handleSelectRemote = useCallback(
    (remote: GitRefItem) => {
      onSelect(remote)
      setOpen(false)
      setQuery('')
    },
    [onSelect]
  )

  const isInitialLoading = !error && options.length === 0 && (isDebouncing || isValidating)
  const listFooter = error ? (
    <Button variant="ghost" size="sm" className="w-full text-xs" onClick={() => void mutate()}>
      {t('changes.refresh')}
    </Button>
  ) : options.length > 0 && isValidating ? (
    <div role="status" className="px-3 py-2 text-center text-xs text-muted-foreground">
      {t('common.loading')}
    </div>
  ) : null

  return (
    <EntitySelector<BranchOption>
      open={open}
      onOpenChange={handleOpenChange}
      mode="single"
      value={selectedValue}
      onChange={handleSelectId}
      items={options}
      virtualize
      itemHeight={32}
      overscan={8}
      onReachEnd={handleReachEnd}
      maxListHeight={288}
      width="24rem"
      className="max-w-[calc(100vw-1rem)]"
      listClassName="p-1"
      popoverContentProps={{ side, align: 'end' }}
      search={{
        value: query,
        onChange: setQuery,
        placeholder: t('worktree.options.search_refs'),
        ariaLabel: t('worktree.options.search_refs')
      }}
      loading={isInitialLoading}
      loadingState={
        <div role="status" className="px-3 py-3 text-center text-xs text-muted-foreground">
          {t('common.loading')}
        </div>
      }
      emptyState={
        error ? null : (
          <div role="status" className="px-3 py-3 text-center text-xs text-muted-foreground">
            {t('worktree.options.no_refs')}
          </div>
        )
      }
      listFooter={listFooter}
      footer={footerItem ? renderFooter?.(footerItem) : null}
      trigger={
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
      }
      renderItem={({ name, local, remotes, item }, ctx) => {
        const tag = item.isCurrent
          ? t('worktree.ref.current')
          : item.isDefault
            ? t('worktree.ref.default')
            : item.isWorktree
              ? t('worktree.ref.worktree')
              : null
        const rowHint = renderRowHint?.(item)
        const alternatives = local ? (compare ? remotes : []) : remotes.slice(1)
        const selectedRemote = alternatives.find((remote) => remote.ref === activeRef)

        const suffix = (
          <span className="flex items-center gap-1.5">
            {rowHint}
            {tag && <span className="shrink-0 text-[11px] text-muted-foreground">{tag}</span>}
            {!local && (
              <span className="max-w-24 truncate text-[11px] text-muted-foreground">{item.name.split('/')[0]}</span>
            )}
          </span>
        )

        return (
          <div className="flex h-8 w-full items-center gap-1">
            <MenuItem
              size="sm"
              title={item.name}
              active={ctx.isActive}
              icon={<Check className={`size-3.5 shrink-0 ${ctx.isSelected ? 'text-primary' : 'invisible'}`} />}
              label={name}
              labelClassName={ctx.isSelected ? 'font-medium' : undefined}
              suffix={suffix}
              onClick={ctx.onSelect}
              className="h-8 min-w-0 flex-1 rounded-md px-2 text-xs"
            />
            {alternatives.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="mr-1 h-6 shrink-0 px-1 text-xs text-muted-foreground"
                    onClick={(e) => e.stopPropagation()}>
                    {selectedRemote && <Check className="size-3" />}
                    <span className="max-w-28 truncate">{selectedRemote?.name ?? t('worktree.ref.remote')}</span>
                    <ChevronDown className="size-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {alternatives.map((remote) => (
                    <DropdownMenuItem key={remote.ref} onSelect={() => handleSelectRemote(remote)}>
                      {remote.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )
      }}
    />
  )
}
