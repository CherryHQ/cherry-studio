import { Check, ChevronDown, GitBranch } from 'lucide-react'
import { createContext, type ReactNode, use, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type State, SWRConfig } from 'swr'
import useSWRInfinite from 'swr/infinite'

import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type { BranchPage, BranchRow, VcsRefItem } from '@cherrystudio/protocol/domain/version-control'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  MenuItem,
  Selector,
  useSelectorOption
} from '@cherrystudio/ui'
import { usePluginRpcClient, usePluginTranslation } from '@renderer/hooks/plugins/pluginScope'

import { type PickerReadMode, REF_PAGE_SIZE as PAGE_SIZE } from './useWorkspaceBranch'

export interface BranchOption extends BranchRow {
  readonly id: string
  readonly item: VcsRefItem
}

export interface VcsRefPickerState {
  readonly open: boolean
  readonly query: string
  readonly options: readonly BranchOption[]
  readonly selectedValue: string | null
  readonly activeItem: VcsRefItem | undefined
  readonly error: unknown
  readonly isInitialLoading: boolean
  readonly isLoadingMore: boolean
  readonly hasMore: boolean
}

export interface VcsRefPickerActions {
  readonly setOpen: (next: boolean) => void
  readonly setQuery: (query: string) => void
  readonly selectItem: (item: VcsRefItem) => void
  readonly loadMore: () => void
  readonly retry: () => void
}

export interface VcsRefPickerMeta {
  readonly parentPath: string
  readonly activeRef?: string
  readonly disabled?: boolean
}

export interface VcsRefPickerContextValue {
  readonly state: VcsRefPickerState
  readonly actions: VcsRefPickerActions
  readonly meta: VcsRefPickerMeta
}

const VcsRefPickerContext = createContext<VcsRefPickerContextValue | null>(null)

export function useVcsRefPicker(): VcsRefPickerContextValue {
  const ctx = use(VcsRefPickerContext)
  if (!ctx) {
    throw new Error('VcsRefPicker subcomponents must be rendered inside <VcsRefPicker.Root>')
  }
  return ctx
}

export interface VcsRefPickerRootProps {
  readonly parentPath: string
  readonly activeRef?: string
  readonly disabled?: boolean
  readonly onSelect: (item: VcsRefItem) => void
  readonly onCurrentBranchChange?: (branch: string | null, mode?: PickerReadMode) => void
  readonly children: ReactNode
}

export function VcsRefPickerRoot(props: VcsRefPickerRootProps) {
  const cacheRef = useRef<Map<string, State<unknown, unknown>>>(new Map())
  const swrConfig = useMemo(() => ({ provider: () => cacheRef.current }), [])
  useEffect(() => {
    const cache = cacheRef.current
    return () => cache.clear()
  }, [])
  return (
    <SWRConfig value={swrConfig}>
      <VcsRefPickerRootInner {...props} cacheRef={cacheRef} />
    </SWRConfig>
  )
}

interface VcsRefPickerActionDeps {
  readonly activeRef?: string
  readonly cacheRef: React.RefObject<Map<string, State<unknown, unknown>>>
  readonly data: readonly BranchPage[] | undefined
  readonly disabled?: boolean
  readonly error: unknown
  readonly hasMore: boolean
  readonly isValidating: boolean
  readonly mutate: () => Promise<unknown>
  readonly onSelect: (item: VcsRefItem) => void
  readonly optionById: ReadonlyMap<string, VcsRefItem>
  readonly pending: React.RefObject<AbortController | null>
  readonly requestGenRef: React.RefObject<number>
  readonly setCached: React.Dispatch<React.SetStateAction<BranchPage | undefined>>
  readonly setDebouncedQuery: React.Dispatch<React.SetStateAction<string>>
  readonly setOpenSeq: React.Dispatch<React.SetStateAction<number>>
  readonly setOpenState: React.Dispatch<React.SetStateAction<boolean>>
  readonly setPinnedRef: React.Dispatch<React.SetStateAction<string | undefined>>
  readonly setQueryState: React.Dispatch<React.SetStateAction<string>>
  readonly setSize: (size: number) => Promise<unknown>
  readonly size: number
}

function createVcsRefPickerActions(depsRef: { readonly current: VcsRefPickerActionDeps }) {
  const abortInFlight = () => {
    const { pending, requestGenRef } = depsRef.current
    requestGenRef.current += 1
    pending.current?.abort()
    pending.current = null
  }

  const setQuery = (next: string) => {
    abortInFlight()
    depsRef.current.setCached(undefined)
    depsRef.current.setQueryState(next)
  }

  const loadMore = () => {
    const { hasMore, error, isValidating, data, size, setSize } = depsRef.current
    if (hasMore && !error && !isValidating && data?.length === size) {
      void setSize(size + 1)
    }
  }

  const setOpen = (next: boolean) => {
    const {
      disabled,
      activeRef,
      cacheRef,
      setOpenState,
      setPinnedRef,
      setCached,
      setOpenSeq,
      setQueryState,
      setDebouncedQuery
    } = depsRef.current
    if (disabled && next) return
    abortInFlight()
    setOpenState(next)
    if (next) {
      cacheRef.current.clear()
      // Keep the pinned row order stable while the popover is open.
      setPinnedRef(activeRef)
      setCached(undefined)
      setOpenSeq((seq) => seq + 1)
    } else {
      cacheRef.current.clear()
      setQueryState('')
      setDebouncedQuery('')
      setCached(undefined)
    }
  }

  const retry = () => {
    void depsRef.current.mutate()
  }

  const selectItem = (item: VcsRefItem) => {
    depsRef.current.onSelect(item)
    setOpen(false)
  }

  const handleSelectValue = (selectedId: string) => {
    const item = depsRef.current.optionById.get(selectedId)
    if (item) depsRef.current.onSelect(item)
  }

  const publicActions: VcsRefPickerActions = {
    setOpen,
    setQuery,
    selectItem,
    loadMore,
    retry
  }

  return {
    abortInFlight,
    handleSelectValue,
    publicActions,
    setOpen
  }
}

function VcsRefPickerRootInner({
  parentPath,
  activeRef,
  disabled,
  onSelect,
  onCurrentBranchChange,
  cacheRef,
  children
}: VcsRefPickerRootProps & { readonly cacheRef: React.RefObject<Map<string, State<unknown, unknown>>> }) {
  const rpc = usePluginRpcClient<VersionControlContract>()
  const [open, setOpenState] = useState(false)
  const [openSeq, setOpenSeq] = useState(0)
  const [query, setQueryState] = useState('')
  const [pinnedRef, setPinnedRef] = useState(activeRef)
  const [cached, setCached] = useState<BranchPage>()
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const pending = useRef<AbortController | null>(null)
  const requestGenRef = useRef(0)
  const trimmedQuery = query.trim()
  const trimmedQueryRef = useRef(trimmedQuery)
  const isDebouncing = trimmedQuery !== '' && trimmedQuery !== debouncedQuery
  const activeQuery = trimmedQuery === '' ? '' : debouncedQuery

  useEffect(() => {
    if (!open) return
    if (!trimmedQuery) {
      setDebouncedQuery('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmedQuery), 120)
    return () => window.clearTimeout(timer)
  }, [open, trimmedQuery])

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
      const gen = requestGenRef.current
      const controller = new AbortController()
      pending.current = controller
      if (!offset && !search) {
        const page = await rpc.refs.getCachedRefs(
          { parentPath: path, activeRef: active, limit: PAGE_SIZE },
          { signal: controller.signal }
        )
        controller.signal.throwIfAborted()
        if (page) {
          if (requestGenRef.current === gen && !trimmedQueryRef.current) {
            setCached(page)
          }
          if (!page.shouldRevalidate) return page
        }
      }
      return rpc.refs.listRefs(
        { parentPath: path, query: search || undefined, activeRef: active, offset, limit: PAGE_SIZE },
        { signal: controller.signal }
      )
    },
    { revalidateFirstPage: false, revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false }
  )

  const first = data?.[0] ?? (!trimmedQuery ? cached : undefined)
  useEffect(() => {
    if (!open || !first || trimmedQuery) return
    onCurrentBranchChange?.(first.currentBranch, first === cached ? 'prefer-cache' : 'refresh')
  }, [open, first, cached, trimmedQuery, onCurrentBranchChange])

  const options = useMemo<BranchOption[]>(() => {
    const unique = new Map<string, BranchOption>()
    const pages = data ?? (!trimmedQuery && cached ? [cached] : [])
    for (const page of pages) {
      for (const row of page.items) {
        const item = row.local ?? row.remotes[0]
        if (!item) continue
        unique.set(row.name, { ...row, id: item.ref, item })
      }
    }
    return [...unique.values()]
  }, [data, cached, trimmedQuery])

  const selectedValue = useMemo(() => {
    if (activeRef !== undefined) return activeRef
    return options.find((opt) => opt.item.isCurrent)?.id ?? null
  }, [activeRef, options])

  const activeItem = useMemo(() => {
    if (activeRef) {
      for (const opt of options) {
        if (opt.local?.ref === activeRef) return opt.local
        const matchingRemote = opt.remotes.find((remote) => remote.ref === activeRef)
        if (matchingRemote) return matchingRemote
      }
      return undefined
    }
    return options.find((opt) => opt.item.isCurrent)?.item
  }, [activeRef, options])

  const hasMore = size * PAGE_SIZE < (data?.at(-1)?.totalCount ?? 0)
  const optionById = useMemo(() => new Map(options.map((opt) => [opt.id, opt.item])), [options])

  const [depsRef] = useState<{ current: VcsRefPickerActionDeps }>(() => ({
    current: {
      activeRef,
      cacheRef,
      data,
      disabled,
      error,
      hasMore,
      isValidating,
      mutate,
      onSelect,
      optionById,
      pending,
      requestGenRef,
      setCached,
      setDebouncedQuery,
      setOpenSeq,
      setOpenState,
      setPinnedRef,
      setQueryState,
      setSize,
      size
    }
  }))
  useLayoutEffect(() => {
    trimmedQueryRef.current = trimmedQuery
    depsRef.current = {
      activeRef,
      cacheRef,
      data,
      disabled,
      error,
      hasMore,
      isValidating,
      mutate,
      onSelect,
      optionById,
      pending,
      requestGenRef,
      setCached,
      setDebouncedQuery,
      setOpenSeq,
      setOpenState,
      setPinnedRef,
      setQueryState,
      setSize,
      size
    }
  }, [
    depsRef,
    trimmedQuery,
    activeRef,
    cacheRef,
    data,
    disabled,
    error,
    hasMore,
    isValidating,
    mutate,
    onSelect,
    optionById,
    setSize,
    size
  ])
  const [actions] = useState(() => createVcsRefPickerActions(depsRef))

  useEffect(() => actions.abortInFlight, [actions])

  const isInitialLoading = !error && options.length === 0 && (isDebouncing || isValidating)
  const isLoadingMore = !error && options.length > 0 && isValidating

  const contextValue = useMemo<VcsRefPickerContextValue>(
    () => ({
      state: {
        open,
        query,
        options,
        selectedValue,
        activeItem,
        error,
        isInitialLoading,
        isLoadingMore,
        hasMore
      },
      actions: actions.publicActions,
      meta: { parentPath, activeRef, disabled }
    }),
    [
      open,
      query,
      options,
      selectedValue,
      activeItem,
      error,
      isInitialLoading,
      isLoadingMore,
      hasMore,
      actions,
      parentPath,
      activeRef,
      disabled
    ]
  )

  return (
    <VcsRefPickerContext value={contextValue}>
      <Selector.Root
        open={open}
        onOpenChange={actions.setOpen}
        value={selectedValue}
        onValueChange={actions.handleSelectValue}>
        {children}
      </Selector.Root>
    </VcsRefPickerContext>
  )
}

export interface VcsRefPickerTriggerProps {
  readonly text: string
  readonly testId: string
  readonly className?: string
}

export function VcsRefPickerTrigger({
  text,
  testId,
  className = 'h-6.5 max-w-64 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-background/70 hover:text-foreground'
}: VcsRefPickerTriggerProps) {
  const { meta } = useVcsRefPicker()
  return (
    <Selector.Trigger disabled={meta.disabled}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={meta.disabled}
        data-testid={testId}
        // Button ships shrink-0 and Selector.Root is display:contents, so this button is what a host flex row
        // squeezes; without min-w-0 a long ref overflows onto neighbouring controls (#30024).
        className={`min-w-0 shrink ${className}`}>
        <GitBranch className="size-3.5 shrink-0" />
        <span className="truncate">{text}</span>
        <ChevronDown className="size-3 shrink-0" />
      </Button>
    </Selector.Trigger>
  )
}

export interface VcsRefPickerContentProps {
  readonly side?: 'top' | 'bottom'
  readonly children: ReactNode
}

export function VcsRefPickerContent({ side, children }: VcsRefPickerContentProps) {
  const { t } = usePluginTranslation()
  const { state, actions } = useVcsRefPicker()
  return (
    <Selector.Content side={side} align="end" className="w-96 max-w-[calc(100vw-1rem)]">
      <Selector.Search
        value={state.query}
        onChange={actions.setQuery}
        placeholder={t('worktree.options.search_refs')}
        ariaLabel={t('worktree.options.search_refs')}
        clearLabel={t('common.clear')}
      />
      {children}
    </Selector.Content>
  )
}

export interface VcsRefPickerListProps {
  readonly children?: (row: BranchOption) => ReactNode
}

export function VcsRefPickerList({ children }: VcsRefPickerListProps) {
  const { t } = usePluginTranslation()
  const { state, actions } = useVcsRefPicker()

  if (state.error) {
    return (
      <div className="p-1">
        <Button variant="ghost" size="sm" className="w-full text-xs" onClick={actions.retry}>
          {t('changes.refresh')}
        </Button>
      </div>
    )
  }

  if (state.isInitialLoading) {
    return (
      <div role="status" className="px-3 py-3 text-center text-xs text-muted-foreground">
        {t('common.loading')}
      </div>
    )
  }

  if (state.options.length === 0) {
    return (
      <div role="status" className="px-3 py-3 text-center text-xs text-muted-foreground">
        {t('worktree.options.no_refs')}
      </div>
    )
  }

  return (
    <Selector.VirtualList
      items={state.options}
      itemHeight={32}
      overscan={8}
      maxHeight={288}
      onReachEnd={actions.loadMore}
      tail={
        state.isLoadingMore ? (
          <div role="status" className="px-3 py-2 text-center text-xs text-muted-foreground">
            {t('common.loading')}
          </div>
        ) : null
      }>
      {(row, index) => (
        <Selector.Option value={row.id} index={index}>
          {children ? children(row) : <VcsRefBranchRow row={row} />}
        </Selector.Option>
      )}
    </Selector.VirtualList>
  )
}

export interface VcsRefRemoteMenuProps {
  readonly alternatives: readonly VcsRefItem[]
  readonly activeRef?: string
}

/** Composable dropdown menu exposing secondary remote-tracking alternatives for a branch row. */
export function VcsRefRemoteMenu({ alternatives, activeRef }: VcsRefRemoteMenuProps) {
  const { t } = usePluginTranslation()
  const { actions } = useVcsRefPicker()
  if (alternatives.length === 0) return null
  const selectedRemote = alternatives.find((remote) => remote.ref === activeRef)

  return (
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
          <DropdownMenuItem key={remote.ref} onSelect={() => actions.selectItem(remote)}>
            {remote.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export interface VcsRefBranchRowProps {
  readonly row: BranchOption
  readonly hint?: ReactNode
  readonly trailing?: ReactNode
}

export function VcsRefBranchRow({ row, hint, trailing }: VcsRefBranchRowProps) {
  const { t } = usePluginTranslation()
  const { meta } = useVcsRefPicker()
  const { isSelected, isActive, select } = useSelectorOption()
  const { name, local, item } = row

  const tag = item.isCurrent
    ? t('worktree.ref.current')
    : item.isDefault
      ? t('worktree.ref.default')
      : item.isWorktree
        ? t('worktree.ref.worktree')
        : null

  const suffix = (
    <span className="flex items-center gap-1.5">
      {hint}
      {tag && <span className="shrink-0 text-[11px] text-muted-foreground">{tag}</span>}
      {!local && <span className="max-w-24 truncate text-[11px] text-muted-foreground">{item.remoteName}</span>}
    </span>
  )

  const resolvedTrailing =
    trailing !== undefined ? (
      trailing
    ) : !local && row.remotes.length > 1 ? (
      <VcsRefRemoteMenu alternatives={row.remotes.slice(1)} activeRef={meta.activeRef} />
    ) : null

  return (
    <div className="flex h-8 w-full items-center gap-1">
      <MenuItem
        size="sm"
        title={item.name}
        active={isActive}
        icon={<Check className={`size-3.5 shrink-0 ${isSelected ? 'text-primary' : 'invisible'}`} />}
        label={name}
        labelClassName={isSelected ? 'font-medium' : undefined}
        suffix={suffix}
        onClick={select}
        className="h-8 min-w-0 flex-1 rounded-md px-2 text-xs"
      />
      {resolvedTrailing}
    </div>
  )
}

export const VcsRefPicker = {
  Root: VcsRefPickerRoot,
  Trigger: VcsRefPickerTrigger,
  Content: VcsRefPickerContent,
  List: VcsRefPickerList,
  BranchRow: VcsRefBranchRow,
  RemoteMenu: VcsRefRemoteMenu
}
