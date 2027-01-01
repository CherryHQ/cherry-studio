import type { RefObject } from 'react'
import { useLayoutEffect, useRef } from 'react'

import { useCommandHandler } from '@renderer/hooks/command'
import type { CommandId } from '@shared/utils/command'

import {
  getResourceListOptionDomId,
  type ResourceListItemBase,
  useResourceListItemAccessors,
  useResourceListUiStore,
  useResourceListView
} from './ResourceListContext'

export interface ResourceListItemCommandProps<T extends ResourceListItemBase> {
  isItemEligible?: (item: T) => boolean
  onItemCommand: (item: T) => void | Promise<void>
  shouldHandleKeyEvent?: (event: KeyboardEvent) => boolean
}

/** Registers a command for the focused visible row in one list, without falling back to the selected conversation. */
export function useResourceListItemCommand<T extends ResourceListItemBase>(
  command: CommandId,
  { isItemEligible, onItemCommand, shouldHandleKeyEvent }: ResourceListItemCommandProps<T>
): RefObject<HTMLSpanElement | null> {
  const markerRef = useRef<HTMLSpanElement>(null)
  const pendingRef = useRef(false)
  const view = useResourceListView<T>()
  const accessors = useResourceListItemAccessors<T>()
  const store = useResourceListUiStore()
  const latestRef = useRef({ accessors, isItemEligible, onItemCommand, store, view })

  useLayoutEffect(() => {
    latestRef.current = { accessors, isItemEligible, onItemCommand, store, view }
  }, [accessors, isItemEligible, onItemCommand, store, view])

  const readFocusedItem = (): T | null => {
    if (pendingRef.current) return null

    const marker = markerRef.current
    const frame = marker?.closest('[data-resource-list-variant]')
    const listbox = frame?.querySelector('[role="listbox"]')
    if (!(listbox instanceof HTMLElement)) return null

    const active = document.activeElement
    if (!(active instanceof HTMLElement)) return null

    const {
      accessors: latestAccessors,
      isItemEligible: latestIsItemEligible,
      store: latestStore,
      view: latestView
    } = latestRef.current
    const snapshot = latestStore.getUiSnapshot()
    if (snapshot.renamingId) return null

    const visibleItems = latestView.visibleItems
    const option = active === listbox ? null : active.closest('[role="option"]')
    let domId: string | null = null
    if (option instanceof HTMLElement && listbox.contains(option)) {
      if (!option.id) return null
      domId = option.id
    } else if (active === listbox) {
      domId = listbox.getAttribute('aria-activedescendant')
    } else {
      return null
    }

    // A present descendant id that misses the visible rows is no target. activeId applies only before that attribute exists.
    const item = domId
      ? visibleItems.find((candidate) => getResourceListOptionDomId(latestAccessors.getItemId(candidate)) === domId)
      : visibleItems.find((candidate) => latestAccessors.getItemId(candidate) === snapshot.activeId)
    if (!item || (latestIsItemEligible && !latestIsItemEligible(item))) return null
    return item
  }

  useCommandHandler(
    command,
    () => {
      if (pendingRef.current) return
      const item = readFocusedItem()
      if (!item) return
      pendingRef.current = true
      try {
        return Promise.resolve(latestRef.current.onItemCommand(item)).finally(() => {
          pendingRef.current = false
        })
      } catch (error) {
        pendingRef.current = false
        throw error
      }
    },
    { enabled: () => readFocusedItem() !== null, shouldHandleKeyEvent }
  )

  return markerRef
}
