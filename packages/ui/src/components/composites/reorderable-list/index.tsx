import { type CSSProperties, type ReactNode, useCallback, useMemo } from 'react'

import { Sortable, type SortableAccessibility, type SortableDragHandleProps } from '../sortable'
import { reorderVisibleSubset } from './reorder-visible-subset'

type ReorderableItemId = string | number

export type { SortableDragHandleProps }

export interface ReorderableListProps<T> {
  items: T[]
  visibleItems?: T[]
  getId: (item: T) => ReorderableItemId
  renderItem: (
    item: T,
    index: number,
    state: { dragging: boolean; dragHandleProps?: SortableDragHandleProps }
  ) => ReactNode
  renderSeparator?: (item: T) => ReactNode
  onReorder: (nextItems: T[]) => void | Promise<void>
  layout?: 'list' | 'grid'
  direction?: 'vertical' | 'horizontal'
  disabled?: boolean
  /** Refuse to drag individual rows; they still accept drops. */
  isItemDragDisabled?: (item: T) => boolean
  className?: string
  listStyle?: CSSProperties
  itemStyle?: CSSProperties
  gap?: number | string
  useDragOverlay?: boolean
  showGhost?: boolean
  /** Route the drag activator to a handle (via renderItem's `dragHandleProps`). */
  dragHandle?: boolean
  /** Localized drag announcements / screen-reader instructions. */
  accessibility?: SortableAccessibility
  restrictions?: {
    windowEdges?: boolean
    scrollableAncestor?: boolean
  }
  onDragStateChange?: (dragging: boolean) => void
  onReorderError?: (error: unknown) => void
}

export function ReorderableList<T>({
  items,
  visibleItems = items,
  getId,
  renderItem,
  renderSeparator,
  onReorder,
  layout = 'list',
  direction = 'vertical',
  disabled = false,
  isItemDragDisabled,
  className,
  listStyle,
  itemStyle,
  gap,
  useDragOverlay = true,
  showGhost = true,
  dragHandle = false,
  accessibility,
  restrictions,
  onDragStateChange,
  onReorderError
}: ReorderableListProps<T>) {
  const visibleIndexById = useMemo(() => {
    return new Map(visibleItems.map((item, index) => [getId(item), index]))
  }, [getId, visibleItems])

  const handleSortEnd = useCallback(
    ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
      if (disabled) {
        return
      }

      const nextItems = reorderVisibleSubset({
        items,
        visibleItems,
        fromIndex: oldIndex,
        toIndex: newIndex,
        getId
      })

      if (nextItems !== items) {
        void Promise.resolve(onReorder(nextItems)).catch((error: unknown) => {
          if (onReorderError) {
            onReorderError(error)
            return
          }

          globalThis.console.error('ReorderableList onReorder failed', error)
        })
      }
    },
    [disabled, getId, items, onReorder, onReorderError, visibleItems]
  )

  const handleDragStart = useCallback(() => {
    if (!disabled) {
      onDragStateChange?.(true)
    }
  }, [disabled, onDragStateChange])

  const handleDragEnd = useCallback(() => {
    onDragStateChange?.(false)
  }, [onDragStateChange])

  const handleDragCancel = useCallback(() => {
    onDragStateChange?.(false)
  }, [onDragStateChange])

  return (
    <Sortable
      items={visibleItems}
      itemKey={getId}
      onSortEnd={handleSortEnd}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
      renderItem={(item, state) => renderItem(item, visibleIndexById.get(getId(item)) ?? -1, state)}
      renderSeparator={renderSeparator}
      layout={layout}
      horizontal={direction === 'horizontal'}
      className={className}
      disabled={disabled}
      isItemDragDisabled={isItemDragDisabled}
      listStyle={listStyle}
      itemStyle={itemStyle}
      gap={gap}
      restrictions={restrictions}
      useDragOverlay={useDragOverlay}
      showGhost={showGhost}
      dragHandle={dragHandle}
      accessibility={accessibility}
    />
  )
}
