import type { Virtualizer } from '@tanstack/react-virtual'
import type {
  CSSProperties,
  FocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  Ref,
  RefObject,
  UIEvent
} from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'

import {
  buildGroupedVirtualRows,
  type DynamicVirtualListRef,
  GroupedSortableVirtualList,
  type GroupedSortableVirtualListDragPayload,
  GroupedVirtualList,
  type GroupedVirtualListGroup,
  type GroupedVirtualListRow
} from '@renderer/components/VirtualList'
import { cn } from '@renderer/utils/style'

import {
  getResourceListOptionDomId,
  type ResourceListContextValue,
  type ResourceListGroup,
  type ResourceListItemBase,
  type ResourceListSection,
  useResourceList,
  useResourceListActions,
  useResourceListControlsState,
  useResourceListMeta,
  useResourceListSourceItems,
  useResourceListUiStore,
  useResourceListView
} from './ResourceListContext'
import { GroupEmpty, GroupHeader, GroupShowMore, SectionHeader } from './ResourceListGroups'
import { estimateResourceListDefaultRowSize, RESOURCE_LIST_DEFAULT_ROW_LAYOUT } from './resourceListLayout'

import './ResourceListVirtual.css'

// The virtualizer ignores CSS scroll-padding. Match the 1.5rem top fade in ResourceListVirtual.css and the focus halo.
const LIST_TOP_FADE_PX = 24
const LIST_FOCUS_HALO_PX = 3
const LIST_SCROLL_PADDING_START = LIST_TOP_FADE_PX + LIST_FOCUS_HALO_PX
const LIST_SCROLL_PADDING_END = LIST_FOCUS_HALO_PX

const ITEM_ROW_BASE_CLASS = 'flex w-full items-center py-[2px]'
const FIXED_ROW_CONTAINER_STYLE: CSSProperties = { height: RESOURCE_LIST_DEFAULT_ROW_LAYOUT.size }

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return
  if (typeof ref === 'function') {
    ref(value)
    return
  }
  ref.current = value
}

export type VirtualItemsProps<T extends ResourceListItemBase> = {
  className?: string
  ref?: Ref<HTMLDivElement>
  /** Accessible name for the listbox scroller (e.g. "Topics", "Sessions"). */
  ariaLabel?: string
  renderItem: (item: T, context: ResourceListContextValue<T>) => ReactNode
}

type ResourceListVirtualItem<T extends ResourceListItemBase> = {
  group: ResourceListGroup
  groupCollapsed: boolean
  item: T
  itemIndex: number
}

type ResourceListVirtualFooter = {
  group: ResourceListGroup
  groupCollapsed: boolean
  groupId: string
  kind: 'empty' | 'pagination'
}

type ResourceListVirtualGroupData = ResourceListGroup & {
  __resourceListBoundaryId?: string
  __resourceListKind?: 'section'
}

type ResourceListVirtualHeader =
  | {
      type: 'group'
      group: ResourceListGroup
    }
  | {
      type: 'section'
      section: ResourceListSection
    }

type ResourceListVirtualGroup<T extends ResourceListItemBase> = GroupedVirtualListGroup<
  ResourceListVirtualGroupData,
  ResourceListVirtualItem<T>,
  ResourceListVirtualHeader,
  ResourceListVirtualFooter
>

type ResourceListVirtualRow<T extends ResourceListItemBase> = GroupedVirtualListRow<
  ResourceListVirtualGroupData,
  ResourceListVirtualItem<T>,
  ResourceListVirtualHeader,
  ResourceListVirtualFooter
>

const estimateResourceListChromeSize = () => RESOURCE_LIST_DEFAULT_ROW_LAYOUT.size

function renderResourceListGroupHeader(header: ResourceListVirtualHeader) {
  return header.type === 'section' ? <SectionHeader section={header.section} /> : <GroupHeader group={header.group} />
}

function toSectionVirtualGroup(section: ResourceListSection): ResourceListVirtualGroupData {
  return { ...section, __resourceListBoundaryId: section.id, __resourceListKind: 'section' }
}

function isSectionVirtualGroup(group: ResourceListVirtualGroupData) {
  return group.__resourceListKind === 'section'
}

const listScrollAreaClassName = 'min-h-0 flex-1'

function getListViewportClassName() {
  return cn(
    // The active option shows focus for the listbox. Without one, such as when its group is collapsed,
    // the listbox draws its own halo.
    'resource-list-top-fade rounded-lg -outline-offset-3 [contain:layout_paint] [&[aria-activedescendant]]:outline-none',
    // Sortable row shells take focus, so their halo follows the row radius.
    '[&_[aria-roledescription=draggable]]:rounded-lg',
    '[&>div>div>[data-index]]:transition-transform [&>div>div>[data-index]]:duration-200 [&>div>div>[data-index]]:ease-out',
    'motion-reduce:[&>div>div>[data-index]]:transition-none [&[data-virtual-scrolling=true]>div>div>[data-index]]:transition-none',
    '[&:has([data-dragging=true])>div>div>[data-index]]:transition-none',
    '[&[data-virtual-scrolling=true]_[data-index]]:pointer-events-none!'
  )
}

function handleVirtualizerChange(virtualizer: Virtualizer<HTMLDivElement, Element>) {
  if (!virtualizer.scrollElement) return
  virtualizer.scrollElement.dataset.virtualScrolling = virtualizer.isScrolling ? 'true' : 'false'
}

function handleListScroll({ currentTarget }: UIEvent<HTMLDivElement>) {
  currentTarget.toggleAttribute('data-resource-list-at-top', currentTarget.scrollTop <= 0)
}

function VirtualItemRow({
  children,
  fixedHeight,
  groupHeaderIconVisible
}: {
  children: ReactNode
  fixedHeight: boolean
  groupHeaderIconVisible: boolean
}) {
  return (
    <div
      data-resource-list-group-header-icon-visible={groupHeaderIconVisible}
      data-resource-list-item-row="true"
      className={cn(
        ITEM_ROW_BASE_CLASS,
        fixedHeight ? RESOURCE_LIST_DEFAULT_ROW_LAYOUT.className : 'min-h-10',
        !groupHeaderIconVisible &&
          '[&_[data-resource-list-item-actions=true]]:!-mr-1 [&_[data-resource-list-leading-slot=true]]:hidden [&_[role=option]]:!px-2.5'
      )}>
      {children}
    </div>
  )
}

function buildVirtualGroups<T extends ResourceListItemBase>(
  view: ResourceListContextValue<T>['view'],
  showEmptyGroups: boolean
) {
  const groups: ResourceListVirtualGroup<T>[] = []
  let itemIndex = 0

  const appendGroup = (group: ResourceListContextValue<T>['view']['groups'][number], boundaryId?: string) => {
    const items: ResourceListVirtualItem<T>[] = []

    for (const item of group.items) {
      items.push({ group: group.group, groupCollapsed: group.collapsed, item, itemIndex })
      itemIndex += 1
    }

    groups.push({
      group: boundaryId ? { ...group.group, __resourceListBoundaryId: boundaryId } : group.group,
      header: group.group.label ? { type: 'group', group: group.group } : undefined,
      items,
      footer:
        group.hasMore || group.canCollapseToDefault
          ? { group: group.group, groupCollapsed: group.collapsed, groupId: group.group.id, kind: 'pagination' }
          : showEmptyGroups && group.totalCount === 0 && !group.collapsed
            ? { group: group.group, groupCollapsed: false, groupId: group.group.id, kind: 'empty' }
            : undefined
    })
  }

  if (view.sections.length > 0) {
    for (const section of view.sections) {
      if (section.showHeader) {
        groups.push({
          group: toSectionVirtualGroup(section.section),
          header: { type: 'section', section: section.section },
          items: [],
          footer:
            showEmptyGroups && view.items.length === 0 && view.groups.length === 0 && !section.collapsed
              ? { group: section.section, groupCollapsed: false, groupId: section.section.id, kind: 'empty' }
              : undefined
        })

        if (section.collapsed) continue
      }

      for (const group of section.groups) {
        appendGroup(group, section.showHeader ? section.section.id : undefined)
      }
    }
    return groups
  }

  for (const group of view.groups) {
    appendGroup(group)
  }

  return groups
}

function getResourceListVirtualRowKey<T extends ResourceListItemBase>(
  row: ResourceListVirtualRow<T>,
  getItemId: (item: T) => string
) {
  if (row.type === 'group-header') return `group-header:${row.group.id}`
  if (row.type === 'group-footer') return `group-footer:${row.group.id}`
  return `item:${getItemId(row.item.item)}`
}

function getRevealRowIndex<T extends ResourceListItemBase>(
  groups: ResourceListVirtualGroup<T>[],
  itemId: string,
  getItemId: (item: T) => string
) {
  const rows = buildGroupedVirtualRows(groups, true, true)
  return rows.findIndex((row) => row.type === 'item' && getItemId(row.item.item) === itemId)
}

function getVirtualItems<T extends ResourceListItemBase>(groups: ResourceListVirtualGroup<T>[]) {
  return groups.flatMap((group) => group.items)
}

function getVirtualItemIndex<T extends ResourceListItemBase>(
  items: ResourceListVirtualItem<T>[],
  itemId: string | null,
  getItemId: (item: T) => string
) {
  if (!itemId) return -1
  return items.findIndex((item) => getItemId(item.item) === itemId)
}

function getVirtualRowIndex<T extends ResourceListItemBase>(
  rows: ResourceListVirtualRow<T>[],
  itemId: string,
  getItemId: (item: T) => string
) {
  return rows.findIndex((row) => row.type === 'item' && getItemId(row.item.item) === itemId)
}

function clampVirtualItemIndex(index: number, itemCount: number) {
  return Math.min(itemCount - 1, Math.max(0, index))
}

function useResourceListListboxNavigation<T extends ResourceListItemBase>({
  getItemId,
  groups,
  listboxRef,
  virtualListRef,
  virtualRows
}: {
  getItemId: (item: T) => string
  groups: ResourceListVirtualGroup<T>[]
  listboxRef: RefObject<HTMLDivElement | null>
  virtualListRef: RefObject<DynamicVirtualListRef | null>
  virtualRows: ResourceListVirtualRow<T>[]
}) {
  const actions = useResourceListActions()
  const store = useResourceListUiStore()
  const virtualItems = useMemo(() => getVirtualItems(groups), [groups])

  const getCurrentVirtualItemIndex = useCallback(() => {
    const { activeId, selectedId } = store.getListboxSnapshot()
    const activeIndex = getVirtualItemIndex(virtualItems, activeId, getItemId)
    if (activeIndex >= 0) return activeIndex
    return getVirtualItemIndex(virtualItems, selectedId, getItemId)
  }, [getItemId, store, virtualItems])

  const getActiveItemId = useCallback(() => {
    const currentIndex = getCurrentVirtualItemIndex()
    const activeItem = currentIndex >= 0 ? virtualItems[currentIndex] : undefined
    return activeItem ? getItemId(activeItem.item) : null
  }, [getCurrentVirtualItemIndex, getItemId, virtualItems])

  const syncActiveDescendant = useCallback(() => {
    const activeId = getActiveItemId()
    const scrollElement = listboxRef.current
    if (activeId) {
      scrollElement?.setAttribute('aria-activedescendant', getResourceListOptionDomId(activeId))
    } else {
      scrollElement?.removeAttribute('aria-activedescendant')
    }

    if (store.getListboxSnapshot().activeId !== activeId) {
      actions.setActiveItem(activeId)
    }
  }, [actions, getActiveItemId, listboxRef, store])

  useLayoutEffect(() => {
    syncActiveDescendant()
  }, [syncActiveDescendant])

  useEffect(() => store.subscribeListbox(syncActiveDescendant), [store, syncActiveDescendant])

  const scrollItemIntoView = useCallback(
    (itemId: string) => {
      const rowIndex = getVirtualRowIndex(virtualRows, itemId, getItemId)
      if (rowIndex >= 0) {
        virtualListRef.current?.scrollToIndex(rowIndex, { align: 'auto' })
      }
    },
    [getItemId, virtualListRef, virtualRows]
  )

  const moveActiveItem = useCallback(
    (nextIndex: number) => {
      const item = virtualItems[clampVirtualItemIndex(nextIndex, virtualItems.length)]
      if (!item) return
      const itemId = getItemId(item.item)
      actions.setActiveItem(itemId)
      listboxRef.current?.focus({ preventScroll: true })
      scrollItemIntoView(itemId)
    },
    [actions, getItemId, listboxRef, scrollItemIntoView, virtualItems]
  )

  const handleListboxFocus = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget || !event.currentTarget.matches(':focus-visible')) return
      const activeId = getActiveItemId()
      if (activeId) scrollItemIntoView(activeId)
    },
    [getActiveItemId, scrollItemIntoView]
  )

  const handleListboxKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        event.defaultPrevented ||
        event.nativeEvent.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return
      }
      const fromOption =
        event.target instanceof HTMLElement &&
        event.target.matches('[role="option"]') &&
        event.target.closest('[role="listbox"]') === event.currentTarget
      if (event.target !== event.currentTarget && !fromOption) return
      if (virtualItems.length === 0) return
      const currentIndex = getCurrentVirtualItemIndex()

      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault()
          moveActiveItem(currentIndex < 0 ? 0 : currentIndex + 1)
          return
        case 'ArrowUp':
          event.preventDefault()
          moveActiveItem(currentIndex < 0 ? virtualItems.length - 1 : currentIndex - 1)
          return
        case 'Home':
          event.preventDefault()
          moveActiveItem(0)
          return
        case 'End':
          event.preventDefault()
          moveActiveItem(virtualItems.length - 1)
          return
        case 'Enter':
        case ' ':
        case 'Spacebar':
          const activeId = getActiveItemId()
          if (!activeId) return
          event.preventDefault()
          const option = event.currentTarget.querySelector<HTMLElement>(
            `[role="option"][id="${getResourceListOptionDomId(activeId)}"]`
          )
          if (option?.closest('[role="listbox"]') === event.currentTarget) option.click()
          else actions.selectItem(activeId)
      }
    },
    [actions, getActiveItemId, getCurrentVirtualItemIndex, moveActiveItem, virtualItems.length]
  )

  return { handleListboxFocus, handleListboxKeyDown }
}

function useRevealRequestScroll<T extends ResourceListItemBase>(
  getItemId: (item: T) => string,
  groups: ResourceListVirtualGroup<T>[],
  revealRequest: ResourceListContextValue<T>['meta']['revealRequest'],
  virtualListRef: RefObject<DynamicVirtualListRef | null>
) {
  const scrolledRequestRef = useRef<string | null>(null)

  useEffect(() => {
    if (!revealRequest) return

    const requestKey = `${revealRequest.requestId}:${revealRequest.itemId}`
    if (scrolledRequestRef.current === requestKey) return

    const rowIndex = getRevealRowIndex(groups, revealRequest.itemId, getItemId)
    if (rowIndex < 0) return

    scrolledRequestRef.current = requestKey
    virtualListRef.current?.scrollToIndex(rowIndex, { align: 'center' })
  }, [getItemId, groups, revealRequest, virtualListRef])
}

function hasGroupHeaderIcon<T extends ResourceListItemBase>(
  meta: ResourceListContextValue<T>['meta'],
  virtualItem: ResourceListVirtualItem<T>
) {
  if (!virtualItem.group.label) return true

  return getGroupHeaderIconVisible(meta, virtualItem.group, virtualItem.groupCollapsed)
}

function getGroupHeaderIconVisible<T extends ResourceListItemBase>(
  meta: ResourceListContextValue<T>['meta'],
  group: ResourceListGroup,
  collapsed: boolean
) {
  if (meta.isGroupHeaderIconVisible) {
    return meta.isGroupHeaderIconVisible(group, { collapsed })
  }

  return meta.getGroupHeaderIcon?.(group, { collapsed }) != null
}

function useResourceListRenderContext<T extends ResourceListItemBase>(): ResourceListContextValue<T> {
  const actions = useResourceListActions()
  const controls = useResourceListControlsState()
  const meta = useResourceListMeta<T>()
  const sourceItems = useResourceListSourceItems<T>()
  const store = useResourceListUiStore()
  const view = useResourceListView<T>()

  return useMemo(() => {
    return {
      actions,
      meta,
      sourceItems,
      state: {
        filters: controls.filters,
        query: controls.query,
        sort: controls.sort,
        status: controls.status,
        get activeId() {
          return store.getUiSnapshot().activeId
        },
        get collapsedGroups() {
          return [
            ...view.sections.filter((section) => section.collapsed).map((section) => section.section.id),
            ...view.groups.filter((group) => group.collapsed).map((group) => group.group.id)
          ]
        },
        get draggingId() {
          return store.getUiSnapshot().draggingId
        },
        get groupVisibleCounts() {
          return Object.fromEntries(view.groups.map((group) => [group.group.id, group.visibleCount])) as Record<
            string,
            number
          >
        },
        get renamingId() {
          return store.getUiSnapshot().renamingId
        },
        get revealFocus() {
          return store.getUiSnapshot().revealFocus
        },
        get selectedId() {
          return store.getUiSnapshot().selectedId
        }
      },
      view
    }
  }, [actions, controls, meta, sourceItems, store, view])
}

export function VirtualItems<T extends ResourceListItemBase>({
  className,
  ref,
  ariaLabel,
  renderItem
}: VirtualItemsProps<T>) {
  const meta = useResourceListMeta<T>()
  const { estimateItemSize, getItemId, revealRequest } = meta
  const view = useResourceListView<T>()
  const renderContext = useResourceListRenderContext<T>()
  const groups = useMemo(() => buildVirtualGroups(view, Boolean(meta.groupEmptyLabel)), [meta.groupEmptyLabel, view])
  const virtualRows = useMemo(() => buildGroupedVirtualRows(groups, true, true), [groups])
  const virtualListRef = useRef<DynamicVirtualListRef>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const { handleListboxFocus, handleListboxKeyDown } = useResourceListListboxNavigation({
    getItemId,
    groups,
    listboxRef,
    virtualListRef,
    virtualRows
  })
  const isFixedHeight = estimateItemSize === estimateResourceListDefaultRowSize
  const itemContainerStyle = isFixedHeight ? FIXED_ROW_CONTAINER_STYLE : undefined
  const previousEstimateItemSizeRef = useRef(estimateItemSize)
  useLayoutEffect(() => {
    if (previousEstimateItemSizeRef.current === estimateItemSize) return
    previousEstimateItemSizeRef.current = estimateItemSize
    virtualListRef.current?.measure()
  }, [estimateItemSize])
  const estimateVirtualItemSize = useCallback(
    (virtualItem: ResourceListVirtualItem<T>) => estimateItemSize(virtualItem.itemIndex),
    [estimateItemSize]
  )
  const renderVirtualItem = useCallback(
    (virtualItem: ResourceListVirtualItem<T>) => (
      <VirtualItemRow fixedHeight={isFixedHeight} groupHeaderIconVisible={hasGroupHeaderIcon(meta, virtualItem)}>
        <div className="w-full">{renderItem(virtualItem.item, renderContext)}</div>
      </VirtualItemRow>
    ),
    [isFixedHeight, meta, renderContext, renderItem]
  )
  const renderGroupFooter = useCallback(
    (footer: ResourceListVirtualFooter) => {
      const className = !getGroupHeaderIconVisible(meta, footer.group, footer.groupCollapsed) ? 'pl-2.5' : undefined

      return (
        <div>
          {footer.kind === 'empty' ? (
            <GroupEmpty className={className} />
          ) : (
            <GroupShowMore groupId={footer.groupId} className={className} />
          )}
        </div>
      )
    },
    [meta]
  )
  const getVirtualRowKey = useCallback(
    (index: number) => {
      const row = virtualRows[index]
      return row ? getResourceListVirtualRowKey(row, getItemId) : index
    },
    [getItemId, virtualRows]
  )
  const setScrollElementRef = useCallback(
    (node: HTMLDivElement | null) => {
      listboxRef.current = node
      assignRef(ref, node)
    },
    [ref]
  )
  useRevealRequestScroll(getItemId, groups, revealRequest, virtualListRef)

  return (
    <GroupedVirtualList
      ref={virtualListRef}
      scrollElementRef={setScrollElementRef}
      role="listbox"
      groups={groups}
      className={getListViewportClassName()}
      contentProps={{ className: cn('pt-0.5 pr-3 pb-1.5 pl-1.5', className) }}
      scrollerProps={{
        'aria-label': ariaLabel,
        onFocus: handleListboxFocus,
        onKeyDown: handleListboxKeyDown,
        tabIndex: 0
      }}
      scrollAreaClassName={listScrollAreaClassName}
      scrollPaddingStart={LIST_SCROLL_PADDING_START}
      scrollPaddingEnd={LIST_SCROLL_PADDING_END}
      autoHideScrollbar
      scrollHideDelay={1200}
      getItemKey={getVirtualRowKey}
      itemContainerStyle={itemContainerStyle}
      onChange={handleVirtualizerChange}
      onScroll={handleListScroll}
      overscan={6}
      estimateGroupHeaderSize={estimateResourceListChromeSize}
      estimateItemSize={estimateVirtualItemSize}
      estimateGroupFooterSize={estimateResourceListChromeSize}
      renderGroupHeader={renderResourceListGroupHeader}
      renderItem={renderVirtualItem}
      renderGroupFooter={renderGroupFooter}
    />
  )
}

export type VirtualDraggableItemsProps<T extends ResourceListItemBase> = {
  className?: string
  renderItem: (item: T, context: ResourceListContextValue<T>) => ReactNode
  ref?: Ref<HTMLDivElement>
  /** Accessible name for the listbox scroller (e.g. "Topics", "Sessions"). */
  ariaLabel?: string
}

export function VirtualDraggableItems<T extends ResourceListItemBase>({
  className,
  ref,
  ariaLabel,
  renderItem
}: VirtualDraggableItemsProps<T>) {
  const actions = useResourceListActions()
  const meta = useResourceListMeta<T>()
  const { state } = useResourceList<T>()
  // While any row is being renamed, its input owns Space/Enter (including IME
  // composition keys). Disable drags list-wide so a bubbled key can never start
  // a keyboard drag and leave a stuck DragOverlay (#18700).
  const isRenaming = state.renamingId !== null
  const {
    canDragGroup: canDragGroupMeta,
    canDragItem: canDragItemMeta,
    canDropGroup: canDropGroupMeta,
    canDropItem: canDropItemMeta,
    dragCapabilities,
    estimateItemSize,
    getItemId,
    revealRequest
  } = meta
  const view = useResourceListView<T>()
  const renderContext = useResourceListRenderContext<T>()
  const groups = useMemo(() => buildVirtualGroups(view, Boolean(meta.groupEmptyLabel)), [meta.groupEmptyLabel, view])
  const virtualRows = useMemo(() => buildGroupedVirtualRows(groups, true, true), [groups])
  const virtualListRef = useRef<DynamicVirtualListRef>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const { handleListboxFocus, handleListboxKeyDown } = useResourceListListboxNavigation({
    getItemId,
    groups,
    listboxRef,
    virtualListRef,
    virtualRows
  })
  const isFixedHeight = estimateItemSize === estimateResourceListDefaultRowSize
  const itemContainerStyle = isFixedHeight ? FIXED_ROW_CONTAINER_STYLE : undefined
  const previousEstimateItemSizeRef = useRef(estimateItemSize)
  useLayoutEffect(() => {
    if (previousEstimateItemSizeRef.current === estimateItemSize) return
    previousEstimateItemSizeRef.current = estimateItemSize
    virtualListRef.current?.measure()
  }, [estimateItemSize])
  const getGroupId = useCallback((group: ResourceListVirtualGroupData) => group.id, [])
  const getGroupBoundaryId = useCallback(
    (group: ResourceListVirtualGroupData) => group.__resourceListBoundaryId ?? group.id,
    []
  )
  const getVirtualItemId = useCallback(
    (virtualItem: ResourceListVirtualItem<T>) => getItemId(virtualItem.item),
    [getItemId]
  )
  const estimateVirtualItemSize = useCallback(
    (virtualItem: ResourceListVirtualItem<T>) => estimateItemSize(virtualItem.itemIndex),
    [estimateItemSize]
  )
  const handleGroupedDragEnd = useCallback(
    (payload: GroupedSortableVirtualListDragPayload<ResourceListVirtualGroupData, ResourceListVirtualItem<T>>) => {
      if (payload.type === 'group') {
        actions.reorder({
          type: 'group',
          activeGroupId: String(payload.activeGroupId),
          overGroupId: String(payload.overGroupId),
          overType: payload.overType,
          sourceIndex: payload.sourceIndex,
          targetIndex: payload.targetIndex
        })
        return
      }

      if (payload.overType === 'item' && payload.activeId === payload.overId) return
      actions.reorder({
        type: 'item',
        activeId: String(payload.activeId),
        overId: String(payload.overId),
        position: payload.position,
        overType: payload.overType,
        sourceGroupId: String(payload.sourceGroupId),
        targetGroupId: String(payload.targetGroupId),
        sourceIndex: payload.sourceIndex,
        targetIndex: payload.targetIndex
      })
    },
    [actions]
  )
  const canDragGroup = useCallback(
    (group: ResourceListVirtualGroupData, groupIndex: number) => {
      if (isRenaming) return false
      if (isSectionVirtualGroup(group)) {
        return canDragGroupMeta?.(group, groupIndex) ?? false
      }

      return canDragGroupMeta?.(group, groupIndex) ?? true
    },
    [canDragGroupMeta, isRenaming]
  )
  const canDragVirtualItem = useCallback(
    (
      virtualItem: ResourceListVirtualItem<T>,
      _itemIndex: number,
      group: ResourceListVirtualGroupData,
      groupIndex: number,
      itemIndexInGroup: number
    ) => {
      if (isRenaming) return false
      return (
        canDragItemMeta?.({
          item: virtualItem.item,
          itemIndex: virtualItem.itemIndex,
          group,
          groupIndex,
          itemIndexInGroup
        }) ?? true
      )
    },
    [canDragItemMeta, isRenaming]
  )
  const canDropGroup = useCallback(
    (payload: {
      activeGroup: ResourceListVirtualGroupData
      activeGroupId: string | number
      overGroup: ResourceListVirtualGroupData
      overGroupId: string | number
      overType: 'group' | 'item'
      sourceIndex?: number
      targetIndex?: number
    }) => {
      const activeIsSection = isSectionVirtualGroup(payload.activeGroup)
      const overIsSection = isSectionVirtualGroup(payload.overGroup)
      if (activeIsSection !== overIsSection) return false

      return (
        canDropGroupMeta?.({
          activeGroupId: String(payload.activeGroupId),
          overGroupId: String(payload.overGroupId),
          overType: payload.overType,
          sourceIndex: payload.sourceIndex ?? -1,
          targetIndex: payload.targetIndex ?? -1
        }) ?? !activeIsSection
      )
    },
    [canDropGroupMeta]
  )
  const canDropVirtualItem = useCallback(
    (payload: {
      activeId: string | number
      activeItem: ResourceListVirtualItem<T>
      overGroup: ResourceListVirtualGroupData
      overGroupId: string | number
      overId: string | number
      overItem?: ResourceListVirtualItem<T>
      overType: 'group' | 'item'
      sourceGroup: ResourceListVirtualGroupData
      sourceGroupId: string | number
      sourceIndex: number
      targetIndex: number
    }) => {
      if (isSectionVirtualGroup(payload.sourceGroup) || isSectionVirtualGroup(payload.overGroup)) return false

      return (
        canDropItemMeta?.({
          activeId: String(payload.activeId),
          activeItem: payload.activeItem.item,
          overId: String(payload.overId),
          overItem: payload.overItem?.item,
          overType: payload.overType,
          sourceGroup: payload.sourceGroup,
          sourceGroupId: String(payload.sourceGroupId),
          sourceIndex: payload.sourceIndex,
          targetGroup: payload.overGroup,
          targetGroupId: String(payload.overGroupId),
          targetIndex: payload.targetIndex
        }) ?? true
      )
    },
    [canDropItemMeta]
  )
  const renderVirtualItem = useCallback(
    (virtualItem: ResourceListVirtualItem<T>) => (
      <VirtualItemRow fixedHeight={isFixedHeight} groupHeaderIconVisible={hasGroupHeaderIcon(meta, virtualItem)}>
        <div className="w-full">{renderItem(virtualItem.item, renderContext)}</div>
      </VirtualItemRow>
    ),
    [isFixedHeight, meta, renderContext, renderItem]
  )
  const renderGroupFooter = useCallback(
    (footer: ResourceListVirtualFooter) => {
      const className = !getGroupHeaderIconVisible(meta, footer.group, footer.groupCollapsed) ? 'pl-2.5' : undefined

      return (
        <div>
          {footer.kind === 'empty' ? (
            <GroupEmpty className={className} />
          ) : (
            <GroupShowMore groupId={footer.groupId} className={className} />
          )}
        </div>
      )
    },
    [meta]
  )
  const getVirtualRowKey = useCallback(
    (index: number) => {
      const row = virtualRows[index]
      return row ? getResourceListVirtualRowKey(row, getItemId) : index
    },
    [getItemId, virtualRows]
  )
  const setScrollElementRef = useCallback(
    (node: HTMLDivElement | null) => {
      listboxRef.current = node
      assignRef(ref, node)
    },
    [ref]
  )
  useRevealRequestScroll(getItemId, groups, revealRequest, virtualListRef)

  return (
    <GroupedSortableVirtualList
      ref={virtualListRef}
      scrollElementRef={setScrollElementRef}
      role="listbox"
      groups={groups}
      className={getListViewportClassName()}
      contentProps={{ className: cn('pt-0.5 pr-3 pb-1.5 pl-1.5', className) }}
      scrollerProps={{
        'aria-label': ariaLabel,
        onFocus: handleListboxFocus,
        onKeyDown: handleListboxKeyDown,
        tabIndex: 0
      }}
      scrollAreaClassName={listScrollAreaClassName}
      scrollPaddingStart={LIST_SCROLL_PADDING_START}
      scrollPaddingEnd={LIST_SCROLL_PADDING_END}
      autoHideScrollbar
      scrollHideDelay={1200}
      getItemKey={getVirtualRowKey}
      itemContainerStyle={itemContainerStyle}
      onChange={handleVirtualizerChange}
      onScroll={handleListScroll}
      overscan={6}
      getGroupId={getGroupId}
      getGroupBoundaryId={getGroupBoundaryId}
      getItemId={getVirtualItemId}
      dragCapabilities={dragCapabilities}
      estimateGroupHeaderSize={estimateResourceListChromeSize}
      estimateItemSize={estimateVirtualItemSize}
      estimateGroupFooterSize={estimateResourceListChromeSize}
      canDragGroup={canDragGroup}
      canDragItem={canDragVirtualItem}
      canDropGroup={canDropGroup}
      canDropItem={canDropVirtualItem}
      onDragEnd={handleGroupedDragEnd}
      renderGroupHeader={renderResourceListGroupHeader}
      renderItem={renderVirtualItem}
      renderGroupFooter={renderGroupFooter}
    />
  )
}
