import { Pin, Plus, SquarePen } from 'lucide-react'
import {
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Checkbox,
  DEFAULT_SELECTOR_CONTENT_HEIGHT,
  EmptyState,
  ScrollArea,
  Selector,
  type SelectorContentProps,
  type SelectorMountStrategy,
  useSelectorLayout
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import {
  MODEL_SELECTOR_ROW_CHECKBOX_CLASS,
  ModelSelectorRow,
  ModelSelectorRowActionButton
} from '@renderer/components/ModelSelector'
import { matchesSearchText } from '@renderer/utils/pinyin'

export type ResourceSelectorShellItem = {
  id: string
  name: string
  emoji?: string
  avatarSrc?: string
  icon?: ReactNode
  description?: string
  groupId?: string
  groupName?: string
  disabled?: boolean
  editDisabled?: boolean
  pinDisabled?: boolean
}

export type ResourceSelectorShellGroup = { id: string; name: string }

export type ResourceSelectorShellLabels = {
  searchPlaceholder: string
  pin: string
  unpin: string
  edit: string
  createNew: string
  emptyText: string
  /** Heading rendered above the pinned group in the list. */
  pinnedTitle: string
  groupFilter?: string
}

type ResourceSelectorSection<T extends ResourceSelectorShellItem> = {
  key: string
  header?: ReactNode
  items: T[]
}

type ResourceSelectorShellSharedProps<T extends ResourceSelectorShellItem> = {
  trigger: ReactElement
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /**
   * Fires when the popover transitions from closed -> open, regardless of whether the open was
   * driven by a click on the trigger (uncontrolled / Radix-internal) or by an external state
   * change on the controlled `open` prop. Pin refresh on open belongs here so it covers both
   * paths - relying on `onOpenChange` alone misses external opens (e.g. global shortcut).
   */
  onOpen?: () => void

  items: T[]
  fallbackIcon?: ReactNode

  groups?: ResourceSelectorShellGroup[]

  pinnedIds: readonly string[]
  onTogglePin: (id: string) => void | Promise<void>
  /** Disable pin toggles while a pin read/write is in flight (prevents over-fire from rapid clicks). */
  isPinActionDisabled?: boolean

  onCreateNew?: () => void
  onEditItem?: (item: T) => void

  labels: ResourceSelectorShellLabels

  loading?: boolean
  width?: number | string
  side?: SelectorContentProps['side']
  align?: SelectorContentProps['align']
  sideOffset?: SelectorContentProps['sideOffset']
  mountStrategy?: SelectorMountStrategy
}

export type ResourceSelectorShellSelectionType = 'id' | 'item'

/** Single + id payload (default). */
export type ResourceSelectorShellSingleIdProps<T extends ResourceSelectorShellItem> =
  ResourceSelectorShellSharedProps<T> & {
    multi?: false
    selectionType?: 'id'
    value: string | null
    onChange: (value: string | null) => void
  }

/** Single + item object payload. */
export type ResourceSelectorShellSingleItemProps<T extends ResourceSelectorShellItem> =
  ResourceSelectorShellSharedProps<T> & {
    multi?: false
    selectionType: 'item'
    value: T | null
    onChange: (value: T | null) => void
  }

type MultiCommon = {
  multiToggleLabel: ReactNode
  multiToggleHint?: ReactNode
}

/** Multi + id[] payload (default). */
export type ResourceSelectorShellMultiIdProps<T extends ResourceSelectorShellItem> =
  ResourceSelectorShellSharedProps<T> &
    MultiCommon & {
      multi: true
      selectionType?: 'id'
      value: string[]
      onChange: (value: string[]) => void
    }

/** Multi + item[] payload. */
export type ResourceSelectorShellMultiItemProps<T extends ResourceSelectorShellItem> =
  ResourceSelectorShellSharedProps<T> &
    MultiCommon & {
      multi: true
      selectionType: 'item'
      value: T[]
      onChange: (value: T[]) => void
    }

/**
 * `multi` x `selectionType` produces four strict combinations; the caller picks one and TS enforces
 * `value` / `onChange` accordingly. `selectionType` defaults to `'id'` when omitted.
 *
 * Toolbar semantics (only rendered in multi): UX-only state, initial ON/OFF derived from value
 * length on mount (>=2 -> ON). ON = checkbox toggle; OFF = radio-in-array (replace + close).
 */
export type ResourceSelectorShellProps<T extends ResourceSelectorShellItem> =
  | ResourceSelectorShellSingleIdProps<T>
  | ResourceSelectorShellSingleItemProps<T>
  | ResourceSelectorShellMultiIdProps<T>
  | ResourceSelectorShellMultiItemProps<T>

/**
 * Normalize value of any supported shape to an id list - used internally for selection display
 * and toolbar's initial state. Handles string, string[], item object, item[], and null.
 */
function extractValueIds<T extends ResourceSelectorShellItem>(value: unknown): string[] {
  if (value == null) return []
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) {
    if (value.length === 0) return []
    return value.map((v) => (typeof v === 'string' ? v : (v as T).id))
  }
  if (typeof value === 'object' && 'id' in value) {
    return [(value as T).id]
  }
  return []
}

const DEFAULT_MIN_LIST_HEIGHT = 144

function ResourceSelectorListBody({
  listboxId,
  listRef,
  multiEnabled,
  children
}: {
  listboxId: string
  listRef: RefObject<HTMLDivElement | null>
  multiEnabled: boolean
  children: ReactNode
}) {
  const { availableListHeight } = useSelectorLayout()

  return (
    <ScrollArea
      contentProps={{ className: 'px-1 py-1' }}
      viewportProps={{
        ref: listRef,
        id: listboxId,
        role: 'listbox',
        'aria-multiselectable': multiEnabled,
        tabIndex: -1,
        className: 'scroll-pt-1.5 outline-none'
      }}
      className="min-h-0 flex-1"
      style={{ height: availableListHeight ?? DEFAULT_MIN_LIST_HEIGHT }}>
      {children}
    </ScrollArea>
  )
}

function ResourceGroupChip({ name, active = true, onClick }: { name: string; active?: boolean; onClick?: () => void }) {
  const chip = (
    <span
      className={cn(
        'inline-flex h-4 max-w-24 items-center overflow-hidden rounded-sm bg-secondary px-1.5 text-[10px] text-muted-foreground transition-opacity',
        !active && 'opacity-50',
        onClick && 'cursor-pointer'
      )}>
      <span className="min-w-0 truncate">{name}</span>
    </span>
  )

  if (!onClick) return chip

  return (
    <button type="button" aria-pressed={active} aria-label={name} className="inline-flex h-4 p-0" onClick={onClick}>
      {chip}
    </button>
  )
}

type ResourceSelectorOptionRowProps<T extends ResourceSelectorShellItem> = {
  item: T
  flatIndex: number
  selected: boolean
  focused: boolean
  multiEnabled: boolean
  fallbackIcon?: ReactNode
  listboxId: string
  onFocus: (index: number) => void
  onSelect: (item: T) => void
  renderEditAction: (item: T) => ReactNode
  renderPinAction: (item: T) => ReactNode
}

function ResourceSelectorOptionRowComponent<T extends ResourceSelectorShellItem>({
  item,
  flatIndex,
  selected,
  focused,
  multiEnabled,
  fallbackIcon,
  listboxId,
  onFocus,
  onSelect,
  renderEditAction,
  renderPinAction
}: ResourceSelectorOptionRowProps<T>) {
  const leading =
    item.icon ??
    (item.emoji ? (
      <span className="flex size-5 shrink-0 items-center justify-center text-base leading-none">{item.emoji}</span>
    ) : fallbackIcon ? (
      <span className="flex size-5 shrink-0 items-center justify-center">{fallbackIcon}</span>
    ) : null)

  const trailing = item.groupName ? (
    <div
      className="ml-2 flex h-4 max-w-[48%] shrink-0 items-center justify-end gap-1 overflow-hidden"
      data-resource-selector-group={item.id}>
      <ResourceGroupChip name={item.groupName} />
    </div>
  ) : null

  return (
    <div className="py-0.5">
      <ModelSelectorRow
        selected={selected}
        focused={focused}
        disabled={item.disabled}
        showSelectedIndicator={!multiEnabled && selected}
        checkbox={
          multiEnabled ? (
            <Checkbox
              checked={selected}
              tabIndex={-1}
              aria-hidden="true"
              className={cn('pointer-events-none', MODEL_SELECTOR_ROW_CHECKBOX_CLASS)}
            />
          ) : null
        }
        leading={
          <AssistantAvatarImage
            src={item.avatarSrc}
            alt={item.name}
            size={20}
            animated={false}
            className="size-5 shrink-0 rounded-full object-cover"
            fallback={leading}
          />
        }
        trailing={trailing}
        actions={
          <>
            {renderEditAction(item)}
            {renderPinAction(item)}
          </>
        }
        onSelect={() => onSelect(item)}
        rootProps={{
          onMouseEnter: () => {
            if (item.disabled) return
            onFocus(flatIndex)
          },
          className: 'pr-0.5',
          'data-option-row': item.id
        }}
        optionProps={{
          id: `${listboxId}-opt-${item.id}`,
          'aria-disabled': item.disabled || undefined,
          'data-option-id': item.id,
          'data-active': focused || undefined
        }}>
        <span className="min-w-0 truncate" data-resource-selector-name={item.id}>
          {item.name}
        </span>
      </ModelSelectorRow>
    </div>
  )
}

const ResourceSelectorOptionRow = memo(ResourceSelectorOptionRowComponent) as typeof ResourceSelectorOptionRowComponent

interface ResourceSelectorShellActionDeps<T extends ResourceSelectorShellItem> {
  activeIndex: number
  firstEnabledIndex: number
  flatItems: T[]
  isPinActionDisabled: boolean
  items: T[]
  multiEnabled: boolean
  onOpenChangeProp?: (open: boolean) => void
  onTogglePin: (id: string) => void | Promise<void>
  open: boolean
  openProp?: boolean
  pendingActiveScrollBlockRef: RefObject<ScrollLogicalPosition | null>
  pendingCloseActionRef: RefObject<(() => void) | null>
  props: ResourceSelectorShellProps<T>
  selectedSet: ReadonlySet<string>
  setActiveIndex: Dispatch<SetStateAction<number>>
  setInternalOpen: Dispatch<SetStateAction<boolean>>
  setMultiEnabledLocal: Dispatch<SetStateAction<boolean>>
  setShellKey: Dispatch<SetStateAction<number>>
  setUserOptedOut: Dispatch<SetStateAction<boolean>>
  valueIds: string[]
}

function createResourceSelectorShellActions<T extends ResourceSelectorShellItem>(depsRef: {
  current: ResourceSelectorShellActionDeps<T>
}) {
  const handleOpenChange = (next: boolean) => {
    const { onOpenChangeProp, openProp, setInternalOpen } = depsRef.current
    if (openProp === undefined) setInternalOpen(next)
    onOpenChangeProp?.(next)
  }

  const runPendingCloseAction = () => {
    const { pendingCloseActionRef } = depsRef.current
    const action = pendingCloseActionRef.current
    if (!action) return

    pendingCloseActionRef.current = null
    action()
  }

  const closeBeforeAction = (action: () => void) => {
    const { open, pendingCloseActionRef, setShellKey } = depsRef.current
    pendingCloseActionRef.current = action
    if (!open) {
      setShellKey((key) => key + 1)
      runPendingCloseAction()
      return
    }

    setShellKey((key) => key + 1)
    handleOpenChange(false)
  }

  const initActiveIndex = () => {
    const { firstEnabledIndex, flatItems, selectedSet, setActiveIndex } = depsRef.current
    const selectedIdx = flatItems.findIndex((item) => selectedSet.has(item.id) && !item.disabled)
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : firstEnabledIndex)
  }

  const emitChange = (ids: string[]) => {
    const { items, props } = depsRef.current
    if (props.multi === true) {
      if (props.selectionType === 'item') {
        const byId = new Map<string, T>(items.map((item) => [item.id, item]))
        const mapped = ids.map((id) => byId.get(id)).filter(Boolean) as T[]
        props.onChange(mapped)
      } else {
        props.onChange(ids)
      }
      return
    }

    const id = ids[0] ?? null
    if (props.selectionType === 'item') {
      const item = id ? (items.find((candidate) => candidate.id === id) ?? null) : null
      props.onChange(item)
    } else {
      props.onChange(id)
    }
  }

  const handleSelectItem = (item: T) => {
    if (item.disabled) return

    const { multiEnabled, props, valueIds } = depsRef.current
    if (props.multi === true) {
      if (multiEnabled) {
        const next = new Set(valueIds)
        if (next.has(item.id)) next.delete(item.id)
        else next.add(item.id)
        emitChange(Array.from(next))
      } else {
        emitChange([item.id])
        handleOpenChange(false)
      }
      return
    }

    emitChange([item.id])
    handleOpenChange(false)
  }

  const step = (from: number, direction: 1 | -1): number => {
    const { flatItems } = depsRef.current
    if (flatItems.length === 0) return -1
    const total = flatItems.length
    let index = from
    for (let count = 0; count < total; count += 1) {
      index = (index + direction + total) % total
      if (!flatItems[index]?.disabled) return index
    }
    return -1
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Skip during IME composition: some browsers only signal via keyCode 229.
    // oxlint-disable-next-line no-deprecated
    if (event.nativeEvent.isComposing || event.keyCode === 229) return

    const { activeIndex, flatItems, pendingActiveScrollBlockRef, setActiveIndex } = depsRef.current
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        pendingActiveScrollBlockRef.current = 'nearest'
        setActiveIndex((index) => step(index < 0 ? -1 : index, 1))
        return
      case 'ArrowUp':
        event.preventDefault()
        pendingActiveScrollBlockRef.current = 'nearest'
        setActiveIndex((index) => step(index < 0 ? flatItems.length : index, -1))
        return
      case 'Home':
        if (flatItems.length === 0) return
        event.preventDefault()
        pendingActiveScrollBlockRef.current = 'nearest'
        setActiveIndex(step(-1, 1))
        return
      case 'End':
        if (flatItems.length === 0) return
        event.preventDefault()
        pendingActiveScrollBlockRef.current = 'nearest'
        setActiveIndex(step(0, -1))
        return
      case 'Enter': {
        if (activeIndex < 0) return
        const item = flatItems[activeIndex]
        if (!item || item.disabled) return
        event.preventDefault()
        handleSelectItem(item)
        return
      }
    }
  }

  const togglePin = (id: string) => {
    const { isPinActionDisabled, onTogglePin } = depsRef.current
    if (isPinActionDisabled) return
    void onTogglePin(id)
  }

  const handleRowFocus = (index: number) => {
    const { pendingActiveScrollBlockRef, setActiveIndex } = depsRef.current
    pendingActiveScrollBlockRef.current = null
    setActiveIndex(index)
  }

  const handleMultiEnabledChange = (next: boolean) => {
    const { items, props, setMultiEnabledLocal, setUserOptedOut, valueIds } = depsRef.current
    setMultiEnabledLocal(next)
    setUserOptedOut(!next)
    if (next || props.multi !== true || valueIds.length < 2) return

    const firstId = valueIds[0]
    if (props.selectionType === 'item') {
      const firstItem = items.find((item) => item.id === firstId) ?? null
      props.onChange(firstItem ? [firstItem] : [])
    } else {
      props.onChange([firstId])
    }
  }

  return {
    closeBeforeAction,
    handleKeyDown,
    handleMultiEnabledChange,
    handleOpenChange,
    handleRowFocus,
    handleSelectItem,
    initActiveIndex,
    runPendingCloseAction,
    togglePin
  }
}

export function ResourceSelectorShell<T extends ResourceSelectorShellItem>(props: ResourceSelectorShellProps<T>) {
  const { t } = useTranslation()
  const {
    trigger,
    open: openProp,
    onOpenChange: onOpenChangeProp,
    items,
    fallbackIcon,
    groups,
    pinnedIds,
    onTogglePin,
    isPinActionDisabled = false,
    onOpen,
    onCreateNew,
    onEditItem,
    labels,
    loading,
    width,
    side,
    align,
    sideOffset,
    mountStrategy
  } = props

  const isMulti = props.multi === true

  const [internalOpen, setInternalOpen] = useState(false)
  const [shellKey, setShellKey] = useState(0)
  const open = openProp ?? internalOpen

  const pendingCloseActionRef = useRef<(() => void) | null>(null)

  const [searchValue, setSearchValue] = useState('')
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null)
  const listboxId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const pendingActiveScrollBlockRef = useRef<ScrollLogicalPosition | null>(null)
  const wasOpenForActiveScrollRef = useRef(false)

  const onOpenRef = useRef(onOpen)
  useEffect(() => {
    onOpenRef.current = onOpen
  }, [onOpen])

  const wasOpenRef = useRef(false)
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      onOpenRef.current?.()
    }
    wasOpenRef.current = open
  }, [open])

  const valueIds = useMemo(() => extractValueIds<T>(props.value), [props.value])
  const [multiEnabledLocal, setMultiEnabledLocal] = useState(false)
  const [userOptedOut, setUserOptedOut] = useState(false)
  const shouldForceMulti = isMulti && valueIds.length >= 2
  const multiEnabled = isMulti && !userOptedOut && (multiEnabledLocal || shouldForceMulti)

  useEffect(() => {
    if (isMulti && userOptedOut && valueIds.length >= 2) {
      setUserOptedOut(false)
    }
  }, [isMulti, userOptedOut, valueIds.length])

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds])
  const selectedSet = useMemo(() => new Set(valueIds), [valueIds])
  const groupOptions = groups ?? []
  const activeGroupId = groupOptions.some((group) => group.id === selectedGroupId) ? selectedGroupId : null

  const { pinnedItems, unpinnedItems } = useMemo(() => {
    let filtered = items
    if (activeGroupId) {
      filtered = filtered.filter((item) => item.groupId === activeGroupId)
    }

    const query = searchValue.trim().toLowerCase()
    if (query) {
      filtered = filtered.filter(
        (item) =>
          matchesSearchText(item.name, query) ||
          (item.description ? item.description.toLowerCase().includes(query) : false)
      )
    }

    const pinned = filtered.filter((item) => pinnedSet.has(item.id))
    const unpinned = filtered.filter((item) => !pinnedSet.has(item.id))
    const pinnedOrdered = pinnedIds.map((id) => pinned.find((item) => item.id === id)).filter(Boolean) as T[]
    return { pinnedItems: pinnedOrdered, unpinnedItems: unpinned }
  }, [activeGroupId, items, pinnedIds, pinnedSet, searchValue])

  const sections = useMemo<ResourceSelectorSection<T>[]>(() => {
    const nextSections: ResourceSelectorSection<T>[] = []
    if (pinnedItems.length > 0) {
      nextSections.push({
        key: 'pinned',
        header: (
          <div className="group flex h-7 items-center gap-1 bg-popover px-3 text-[11px] text-muted-foreground">
            <span className="truncate">{labels.pinnedTitle}</span>
          </div>
        ),
        items: pinnedItems
      })
    }
    nextSections.push({ key: 'rest', items: unpinnedItems })
    return nextSections
  }, [labels.pinnedTitle, pinnedItems, unpinnedItems])

  const { flatItems, sectionOffsets } = useMemo(() => {
    const offsets: number[] = []
    const flat: T[] = []
    for (const section of sections) {
      offsets.push(flat.length)
      flat.push(...section.items)
    }
    return { flatItems: flat, sectionOffsets: offsets }
  }, [sections])

  const firstEnabledIndex = useMemo(() => flatItems.findIndex((item) => !item.disabled), [flatItems])
  const [activeIndex, setActiveIndex] = useState(-1)

  const [depsRef] = useState<{ current: ResourceSelectorShellActionDeps<T> }>(() => ({
    current: {
      activeIndex,
      firstEnabledIndex,
      flatItems,
      isPinActionDisabled,
      items,
      multiEnabled,
      onOpenChangeProp,
      onTogglePin,
      open,
      openProp,
      pendingActiveScrollBlockRef,
      pendingCloseActionRef,
      props,
      selectedSet,
      setActiveIndex,
      setInternalOpen,
      setMultiEnabledLocal,
      setShellKey,
      setUserOptedOut,
      valueIds
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeIndex,
      firstEnabledIndex,
      flatItems,
      isPinActionDisabled,
      items,
      multiEnabled,
      onOpenChangeProp,
      onTogglePin,
      open,
      openProp,
      pendingActiveScrollBlockRef,
      pendingCloseActionRef,
      props,
      selectedSet,
      setActiveIndex,
      setInternalOpen,
      setMultiEnabledLocal,
      setShellKey,
      setUserOptedOut,
      valueIds
    }
  }, [
    depsRef,
    activeIndex,
    firstEnabledIndex,
    flatItems,
    isPinActionDisabled,
    items,
    multiEnabled,
    onOpenChangeProp,
    onTogglePin,
    open,
    openProp,
    props,
    selectedSet,
    valueIds
  ])
  const [actions] = useState(() => createResourceSelectorShellActions(depsRef))
  const {
    closeBeforeAction,
    handleKeyDown,
    handleMultiEnabledChange,
    handleOpenChange,
    handleRowFocus,
    handleSelectItem,
    initActiveIndex,
    runPendingCloseAction,
    togglePin
  } = actions

  useEffect(() => {
    if (open) return

    setSearchValue('')
    const frameId = window.requestAnimationFrame(runPendingCloseAction)
    return () => window.cancelAnimationFrame(frameId)
  }, [open, runPendingCloseAction])

  useEffect(() => {
    if (!open) {
      wasOpenForActiveScrollRef.current = false
      pendingActiveScrollBlockRef.current = null
      setActiveIndex(-1)
      return
    }
    pendingActiveScrollBlockRef.current = wasOpenForActiveScrollRef.current ? 'nearest' : 'start'
    initActiveIndex()
    wasOpenForActiveScrollRef.current = true
  }, [flatItems, firstEnabledIndex, initActiveIndex, open, selectedSet])

  useEffect(() => {
    if (activeIndex < 0) return
    const scrollBlock = pendingActiveScrollBlockRef.current
    if (!scrollBlock) return
    pendingActiveScrollBlockRef.current = null
    const item = flatItems[activeIndex]
    if (!item) return
    const element = listRef.current?.querySelector<HTMLElement>(`[data-option-row="${CSS.escape(item.id)}"]`)
    element?.scrollIntoView({ block: scrollBlock })
  }, [activeIndex, flatItems])

  const activeOptionDomId =
    activeIndex >= 0 && flatItems[activeIndex] ? `${listboxId}-opt-${flatItems[activeIndex].id}` : undefined

  const renderPinAction = useCallback(
    (item: T) => {
      if (item.pinDisabled) return null

      const isPinned = pinnedSet.has(item.id)
      return (
        <ModelSelectorRowActionButton
          disabled={item.disabled || isPinActionDisabled}
          aria-label={isPinned ? labels.unpin : labels.pin}
          className="size-4 rounded-sm hover:bg-transparent"
          pinned={isPinned}
          selected={selectedSet.has(item.id)}
          onClick={() => {
            togglePin(item.id)
          }}>
          <Pin className="size-3" />
        </ModelSelectorRowActionButton>
      )
    },
    [isPinActionDisabled, labels.pin, labels.unpin, pinnedSet, selectedSet, togglePin]
  )

  const renderEditAction = useCallback(
    (item: T) => {
      if (!onEditItem || item.editDisabled) return null

      return (
        <ModelSelectorRowActionButton
          disabled={item.disabled}
          aria-label={labels.edit}
          className="size-4 rounded-sm hover:bg-transparent"
          onClick={() => {
            closeBeforeAction(() => onEditItem(item))
          }}>
          <SquarePen className="size-3" />
        </ModelSelectorRowActionButton>
      )
    },
    [closeBeforeAction, labels.edit, onEditItem]
  )

  const multiToggleLabel = 'multiToggleLabel' in props ? props.multiToggleLabel : null
  const multiToggleHint = 'multiToggleHint' in props ? props.multiToggleHint : undefined

  const filterContent =
    groupOptions.length > 0 ? (
      <>
        {groupOptions.length > 0 && labels.groupFilter ? (
          <span className="mr-1 text-[10px] text-muted-foreground">{labels.groupFilter}</span>
        ) : null}
        {groupOptions.map((group) => {
          const active = activeGroupId === group.id
          return (
            <ResourceGroupChip
              key={group.id}
              name={group.name}
              active={active}
              onClick={() => setSelectedGroupId((previousId) => (previousId === group.id ? null : group.id))}
            />
          )
        })}
      </>
    ) : undefined

  const listContent = loading ? null : flatItems.length === 0 ? (
    <EmptyState compact description={labels.emptyText} className="min-h-full px-3 py-4" />
  ) : (
    sections.map((section, sectionIndex) => {
      if (section.items.length === 0) return null
      const offset = sectionOffsets[sectionIndex] ?? 0
      return (
        <div key={section.key} role="group">
          {section.header != null ? (
            <div role="presentation" data-entity-section-header={section.key}>
              {section.header}
            </div>
          ) : null}
          {section.items.map((item, itemIndex) => {
            const flatIndex = offset + itemIndex
            return (
              <ResourceSelectorOptionRow
                key={item.id}
                item={item}
                flatIndex={flatIndex}
                selected={selectedSet.has(item.id)}
                focused={flatIndex === activeIndex}
                multiEnabled={multiEnabled}
                fallbackIcon={fallbackIcon}
                listboxId={listboxId}
                onFocus={handleRowFocus}
                onSelect={handleSelectItem}
                renderEditAction={renderEditAction}
                renderPinAction={renderPinAction}
              />
            )
          })}
        </div>
      )
    })
  )

  return (
    <Selector.Root key={shellKey} open={open} onOpenChange={handleOpenChange}>
      <Selector.Trigger>{trigger}</Selector.Trigger>
      <Selector.Content
        width={width ?? 320}
        side={side}
        align={align}
        sideOffset={sideOffset ?? 6}
        className="min-w-[280px]"
        mountStrategy={mountStrategy}
        contentHeight={DEFAULT_SELECTOR_CONTENT_HEIGHT}
        onKeyDown={handleKeyDown}>
        <Selector.Search
          value={searchValue}
          onChange={setSearchValue}
          placeholder={labels.searchPlaceholder}
          clearLabel={t('common.clear')}
          inputRef={searchInputRef}
          ariaControls={listboxId}
          activeDescendant={activeOptionDomId}
        />
        {filterContent ? <Selector.Filter>{filterContent}</Selector.Filter> : null}
        {isMulti ? (
          <Selector.MultiSelectBar
            checked={multiEnabled}
            onCheckedChange={handleMultiEnabledChange}
            label={multiToggleLabel}
            hint={multiToggleHint}
          />
        ) : null}
        <Selector.Body>
          <ResourceSelectorListBody listboxId={listboxId} listRef={listRef} multiEnabled={multiEnabled}>
            {listContent}
          </ResourceSelectorListBody>
        </Selector.Body>
        {onCreateNew ? (
          <Selector.Footer className="p-1">
            <Selector.Action
              icon={<Plus size={14} className="shrink-0" />}
              onClick={() => closeBeforeAction(onCreateNew)}>
              {labels.createNew}
            </Selector.Action>
          </Selector.Footer>
        ) : null}
      </Selector.Content>
    </Selector.Root>
  )
}
