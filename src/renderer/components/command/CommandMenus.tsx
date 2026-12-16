import { Slot } from '@radix-ui/react-slot'
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuItemContent,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  ScrollArea,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import {
  useCommandContextReader,
  useCommandKeyboardBoundary,
  useCommandOrigin,
  useCommandMenuPresentationMode,
  useCommandRuntime,
  useCommandShortcutPreferences,
  useResolvedCommandMenu
} from '@renderer/hooks/command'
import { useCloseBeforeAction } from '@renderer/hooks/useCloseBeforeAction'
import { ipcApi } from '@renderer/ipc'
import { hasStaticMenuContributions, resolveCommandPresentationKeybinding } from '@renderer/utils/command'
import { isMac, platform } from '@renderer/utils/platform'
import type {
  MenuLocation,
  MenuPresentationMode,
  NativePopupMenuItem,
  NativePopupMenuModel,
  ResolvedMenuItem,
  SupportedPlatform
} from '@shared/types/command'
import { type CommandId, findKeybindingRule, resolveMenuPresentationMode } from '@shared/utils/command'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

type CommandIconRenderer = (iconKey: string | undefined) => React.ReactNode

const logger = loggerService.withContext('CommandMenus')

export type MaybePromise<T> = T | PromiseLike<T>

function useNativeMenuRequest() {
  const captureOrigin = useCommandOrigin()
  const openBoundary = useCommandKeyboardBoundary()
  const currentRef = useRef<{ close: () => boolean } | null>(null)
  useLayoutEffect(
    () => () => {
      currentRef.current?.close()
    },
    []
  )

  return useCallback(
    (target: EventTarget | null) => {
      currentRef.current?.close()
      const origin = captureOrigin(target)
      const releaseBoundary = openBoundary()
      let open = true
      const request = {
        origin,
        isCurrent: () => open && currentRef.current === request && origin.isActive(),
        close: () => {
          if (!open) return false
          open = false
          releaseBoundary()
          if (currentRef.current !== request) return false
          currentRef.current = null
          return true
        }
      }
      currentRef.current = request
      return request
    },
    [captureOrigin, openBoundary]
  )
}

export type CommandContextMenuExtraItem =
  | { type: 'separator' }
  | {
      type: 'submenu'
      id: string
      label: string
      enabled?: boolean
      icon?: React.ReactNode
      description?: React.ReactNode
      children: readonly CommandContextMenuExtraItem[]
    }
  | {
      type: 'item'
      id: string
      label: string
      enabled?: boolean
      description?: React.ReactNode
      destructive?: boolean
      executeImmediately?: boolean
      checked?: boolean
      /** Prefer this for command-backed items; the menu resolves platform and user preference. */
      shortcutCommand?: CommandId
      /** Escape hatch for non-command shortcuts only. */
      shortcutLabel?: string
      accelerator?: string
      icon?: React.ReactNode
      badge?: React.ReactNode
      onSelect: () => void
    }

type CommandContextMenuItem = ResolvedMenuItem<CommandId> | CommandContextMenuExtraItem
type ExtraRenderableMenuItem = Extract<CommandContextMenuExtraItem, { type: 'item' | 'submenu' }>
type CommandContextMenuExtraItemsResolver = (
  event: React.MouseEvent
) => MaybePromise<readonly CommandContextMenuExtraItem[]>

const EMPTY_EXTRA_ITEMS: readonly CommandContextMenuExtraItem[] = []

const isExtraMenuItem = (item: CommandContextMenuItem): item is ExtraRenderableMenuItem =>
  item.type === 'item' || (item.type === 'submenu' && 'id' in item)

const removeEmptySeparators = <T extends { type: string }>(items: readonly T[]): readonly T[] => {
  const result: T[] = []

  for (const item of items) {
    if (item.type === 'separator') {
      if (result.length > 0 && result.at(-1)?.type !== 'separator') {
        result.push(item)
      }
      continue
    }

    result.push(item)
  }

  if (result.at(-1)?.type === 'separator') {
    result.pop()
  }

  return result
}

const hasNonSeparatorItems = (items: readonly { type: string }[]): boolean =>
  items.some((item) => item.type !== 'separator')

const hasShortcutCommands = (items: readonly CommandContextMenuExtraItem[]): boolean =>
  items.some(
    (item) =>
      (item.type === 'item' && item.shortcutCommand !== undefined) ||
      (item.type === 'submenu' && hasShortcutCommands(item.children))
  )

const toNativePopupMenuItem = (item: CommandContextMenuItem): NativePopupMenuItem<CommandId> => {
  if (item.type === 'item') {
    return {
      type: 'custom',
      id: item.id,
      label: item.label,
      enabled: item.enabled,
      checked: item.checked,
      shortcutLabel: item.shortcutLabel,
      accelerator: item.accelerator
    }
  }

  if (item.type === 'submenu' && 'id' in item) {
    return {
      type: 'submenu',
      label: item.label,
      enabled: item.enabled !== false,
      children: item.children.map(toNativePopupMenuItem)
    }
  }

  return item
}

const combineContextMenuItems = (
  commandItems: readonly ResolvedMenuItem<CommandId>[],
  extraItems: readonly CommandContextMenuExtraItem[]
): readonly CommandContextMenuItem[] => {
  const separator: readonly CommandContextMenuExtraItem[] =
    commandItems.length > 0 && hasNonSeparatorItems(extraItems) ? [{ type: 'separator' }] : EMPTY_EXTRA_ITEMS

  return removeEmptySeparators<CommandContextMenuItem>([...commandItems, ...separator, ...extraItems])
}

const getExtraItemActions = (extraItems: readonly CommandContextMenuExtraItem[]): Map<string, () => void> => {
  const actions = new Map<string, () => void>()
  for (const item of extraItems) {
    if (item.type === 'item') {
      actions.set(item.id, item.onSelect)
    } else if (item.type === 'submenu') {
      for (const [id, action] of getExtraItemActions(item.children)) {
        actions.set(id, action)
      }
    }
  }
  return actions
}

function CommandMenuItemView({
  item,
  onExecute,
  onSelectItem,
  renderIcon
}: {
  item: ResolvedMenuItem<CommandId>
  onExecute: (command: CommandId) => void
  onSelectItem?: (action: () => void) => void
  renderIcon?: CommandIconRenderer
}): React.ReactNode {
  if (item.type === 'separator') {
    return <ContextMenuSeparator />
  }

  if (item.type === 'submenu') {
    return (
      <ContextMenuSub>
        <ContextMenuSubTrigger disabled={!item.enabled}>
          <ContextMenuItemContent icon={renderIcon?.(item.iconKey)}>{item.label}</ContextMenuItemContent>
        </ContextMenuSubTrigger>
        <ContextMenuSubContent>
          {item.children.map((child, index) => (
            <CommandMenuItemView
              key={`${child.type}-${index}`}
              item={child}
              onExecute={onExecute}
              onSelectItem={onSelectItem}
              renderIcon={renderIcon}
            />
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>
    )
  }

  const content = (
    <ContextMenuItemContent icon={renderIcon?.(item.iconKey)} shortcut={item.shortcutLabel || undefined}>
      {item.label}
    </ContextMenuItemContent>
  )

  if (item.checked !== undefined) {
    return (
      <ContextMenuCheckboxItem
        checked={item.checked}
        disabled={!item.enabled}
        onCheckedChange={() => (onSelectItem ? onSelectItem(() => onExecute(item.command)) : onExecute(item.command))}>
        {content}
      </ContextMenuCheckboxItem>
    )
  }

  return (
    <ContextMenuItem
      disabled={!item.enabled}
      variant={item.destructive ? 'destructive' : 'default'}
      onSelect={() => (onSelectItem ? onSelectItem(() => onExecute(item.command)) : onExecute(item.command))}>
      {content}
    </ContextMenuItem>
  )
}

function CommandContextMenuExtraItemView({
  item,
  onSelectItem
}: {
  item: CommandContextMenuExtraItem
  onSelectItem?: (action: () => void) => void
}): React.ReactNode {
  if (item.type === 'separator') {
    return <ContextMenuSeparator />
  }

  if (item.type === 'submenu') {
    const submenu = (
      <ContextMenuSub>
        <ContextMenuSubTrigger disabled={item.enabled === false}>
          <ContextMenuItemContent icon={item.icon}>{item.label}</ContextMenuItemContent>
        </ContextMenuSubTrigger>
        <ContextMenuSubContent>
          <ScrollArea
            contentProps={{ className: 'pr-1' }}
            viewportProps={{ className: 'overflow-x-hidden' }}
            className="-mr-1 max-h-72">
            {item.children.map((child, index) => (
              <CommandContextMenuExtraItemView
                key={`${child.type}-${index}`}
                item={child}
                onSelectItem={onSelectItem}
              />
            ))}
          </ScrollArea>
        </ContextMenuSubContent>
      </ContextMenuSub>
    )

    return <ExtraMenuItemTooltip content={item.description}>{submenu}</ExtraMenuItemTooltip>
  }

  const menuItem = (
    <ContextMenuItem
      disabled={item.enabled === false}
      variant={item.destructive ? 'destructive' : 'default'}
      onSelect={() => (onSelectItem ? onSelectItem(item.onSelect) : item.onSelect())}>
      <ContextMenuItemContent icon={item.icon} badge={item.badge} shortcut={item.shortcutLabel || undefined}>
        {item.label}
      </ContextMenuItemContent>
    </ContextMenuItem>
  )

  return <ExtraMenuItemTooltip content={item.description}>{menuItem}</ExtraMenuItemTooltip>
}

function ExtraMenuItemTooltip({ children, content }: { children: React.ReactNode; content?: React.ReactNode }) {
  if (!content) return children

  return (
    <Tooltip content={content} placement="right" delay={300} classNames={{ placeholder: 'block' }}>
      {children}
    </Tooltip>
  )
}

export function CommandMenuItems({
  location,
  renderIcon
}: {
  location: MenuLocation
  renderIcon?: CommandIconRenderer
}): React.ReactNode {
  const runtime = useCommandRuntime()
  const model = useResolvedCommandMenu(location)
  const items = removeEmptySeparators(model.items)

  if (!items.length) {
    return null
  }

  return (
    <>
      {items.map((item, index) => (
        <CommandMenuItemView
          key={`${item.type}-${index}`}
          item={item}
          onExecute={runtime.execute}
          renderIcon={renderIcon}
        />
      ))}
    </>
  )
}

type CommandContextMenuProps = {
  location: MenuLocation
  children: React.ReactNode
  contentClassName?: string
  disabled?: boolean
  onOpenChange?: (open: boolean) => void
  renderIcon?: CommandIconRenderer
  extraItems?: readonly CommandContextMenuExtraItem[]
  pendingExtraItems?: readonly CommandContextMenuExtraItem[]
  getExtraItems?: CommandContextMenuExtraItemsResolver
}

function useResolveExtraItemShortcutLabels() {
  const context = useCommandContextReader()
  const shortcutPreferences = useCommandShortcutPreferences()
  const resolveShortcutPresentation = useCallback(
    (command: CommandId): { shortcutLabel?: string; accelerator?: string } => {
      const rule = findKeybindingRule(command)
      const preference = rule ? shortcutPreferences[command] : undefined
      const resolved = resolveCommandPresentationKeybinding(command, preference, {
        context,
        platform: platform as SupportedPlatform
      })
      if (!resolved?.enabled || !resolved.binding.length) {
        return {}
      }
      return {
        shortcutLabel: formatShortcutDisplay(resolved.binding, isMac) || undefined,
        accelerator: resolved.accelerator || undefined
      }
    },
    [context, shortcutPreferences]
  )

  return useCallback(
    (items: readonly CommandContextMenuExtraItem[]): readonly CommandContextMenuExtraItem[] => {
      if (!hasShortcutCommands(items)) return items
      const resolve = (source: readonly CommandContextMenuExtraItem[]): CommandContextMenuExtraItem[] =>
        source.map((item) => {
          if (item.type === 'submenu') {
            return {
              ...item,
              children: resolve(item.children)
            }
          }

          if (item.type !== 'item' || !item.shortcutCommand) {
            return item
          }

          const resolvedShortcut = resolveShortcutPresentation(item.shortcutCommand)
          return {
            ...item,
            shortcutLabel: item.shortcutLabel || resolvedShortcut.shortcutLabel,
            accelerator: item.accelerator || resolvedShortcut.accelerator
          }
        })

      return resolve(items)
    },
    [resolveShortcutPresentation]
  )
}

function CherryDynamicContextMenuItems({
  items,
  onSelectItem
}: {
  items: readonly CommandContextMenuExtraItem[]
  onSelectItem: (action: () => void) => void
}) {
  const resolveShortcutLabels = useResolveExtraItemShortcutLabels()
  const displayedItems = useMemo(
    () => removeEmptySeparators(resolveShortcutLabels(items)),
    [items, resolveShortcutLabels]
  )

  return displayedItems.map((item, index) => (
    <CommandContextMenuExtraItemView
      key={item.type === 'separator' ? `separator-${index}` : `extra-${item.id}`}
      item={item}
      onSelectItem={onSelectItem}
    />
  ))
}

function CherryDynamicContextMenu({
  children,
  contentClassName,
  disabled,
  onOpenChange,
  extraItems = EMPTY_EXTRA_ITEMS,
  pendingExtraItems,
  getExtraItems
}: CommandContextMenuProps) {
  const [cherryOpen, setCherryOpen] = useState(false)
  const [resolvedExtraItems, setResolvedExtraItems] = useState<readonly CommandContextMenuExtraItem[] | null>(null)
  const extraItemsRequestIdRef = useRef(0)
  const suppressNextOpenRef = useRef(false)
  const cherryOpenRef = useRef(false)
  const pendingItems = pendingExtraItems ?? extraItems
  const rawItems = getExtraItems ? (resolvedExtraItems ?? pendingItems) : extraItems
  const hasLazyExtraItems = Boolean(getExtraItems)
  const hasRenderableItems = hasNonSeparatorItems(rawItems)

  const closeEmptyLazyOpen = useCallback(() => {
    setCherryOpen(false)
    if (cherryOpenRef.current) {
      cherryOpenRef.current = false
      onOpenChange?.(false)
    }
  }, [onOpenChange])

  const handleCherryContextMenu = useCallback(
    (event: React.MouseEvent) => {
      event.stopPropagation()

      if (!getExtraItems) {
        return
      }

      const requestId = extraItemsRequestIdRef.current + 1
      extraItemsRequestIdRef.current = requestId

      let resolved: MaybePromise<readonly CommandContextMenuExtraItem[]>
      try {
        resolved = getExtraItems(event)
      } catch (error) {
        logger.warn('Failed to resolve command menu extra items', error as Error)
        suppressNextOpenRef.current = true
        setResolvedExtraItems(EMPTY_EXTRA_ITEMS)
        closeEmptyLazyOpen()
        return
      }

      // Apply sync results immediately so the menu opens with items in the same tick
      // (otherwise tests that fire contextMenu + assert synchronously would miss them).
      if (!(resolved instanceof Promise) && typeof (resolved as PromiseLike<unknown>)?.then !== 'function') {
        const syncItems = resolved as readonly CommandContextMenuExtraItem[]
        if (!hasNonSeparatorItems(syncItems)) {
          suppressNextOpenRef.current = true
          setResolvedExtraItems(EMPTY_EXTRA_ITEMS)
          closeEmptyLazyOpen()
          return
        }
        suppressNextOpenRef.current = false
        setResolvedExtraItems(syncItems)
        return
      }

      const hasPendingItems = hasNonSeparatorItems(pendingItems)
      suppressNextOpenRef.current = !hasPendingItems
      setResolvedExtraItems(pendingItems)
      if (!hasPendingItems) {
        closeEmptyLazyOpen()
      }
      void Promise.resolve(resolved)
        .then((items) => {
          if (extraItemsRequestIdRef.current !== requestId) return
          if (!hasNonSeparatorItems(items)) {
            setResolvedExtraItems(EMPTY_EXTRA_ITEMS)
            closeEmptyLazyOpen()
            return
          }
          setResolvedExtraItems(items)
          if (!cherryOpenRef.current) {
            cherryOpenRef.current = true
            setCherryOpen(true)
            onOpenChange?.(true)
          }
        })
        .catch((error) => {
          logger.warn('Failed to resolve command menu extra items', error as Error)
          if (extraItemsRequestIdRef.current === requestId) {
            setResolvedExtraItems(EMPTY_EXTRA_ITEMS)
            closeEmptyLazyOpen()
          }
        })
    },
    [closeEmptyLazyOpen, getExtraItems, onOpenChange, pendingItems]
  )

  const handleCherryOpenChange = useCallback(
    (open: boolean) => {
      if (open && suppressNextOpenRef.current) {
        suppressNextOpenRef.current = false
        setCherryOpen(false)
        return
      }
      suppressNextOpenRef.current = false
      cherryOpenRef.current = open
      setCherryOpen(open)
      onOpenChange?.(open)
      if (!open && getExtraItems) {
        extraItemsRequestIdRef.current += 1
      }
    },
    [getExtraItems, onOpenChange]
  )

  const handleCherrySelectItem = useCloseBeforeAction(handleCherryOpenChange)

  if (disabled || (!hasRenderableItems && !hasLazyExtraItems)) {
    return <>{children}</>
  }

  return (
    <ContextMenu open={cherryOpen} onOpenChange={handleCherryOpenChange}>
      <ContextMenuTrigger asChild onContextMenu={handleCherryContextMenu}>
        {children}
      </ContextMenuTrigger>
      {hasRenderableItems && (
        <ContextMenuContent
          className={contentClassName}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onCloseAutoFocus={(e) => {
            if (getExtraItems) {
              setResolvedExtraItems(null)
            }
            // 菜单卸载时 Radix 会把焦点还原到打开前的元素（右键聚焦的行），
            // 打掉刚挂载的 rename 输入框。仅当关闭瞬间焦点已被菜单外元素持有时拦截。
            const active = document.activeElement
            if (active && active !== document.body && !(e.target as HTMLElement).contains(active)) {
              e.preventDefault()
            }
          }}>
          <CherryDynamicContextMenuItems items={rawItems} onSelectItem={handleCherrySelectItem} />
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

export function CommandContextMenu(props: CommandContextMenuProps): React.ReactNode {
  const preferredMode = useCommandMenuPresentationMode()
  const mode = resolveMenuPresentationMode(props.location, preferredMode ?? 'cherry')

  if (!hasStaticMenuContributions(props.location) && mode === 'cherry') {
    return <CherryDynamicContextMenu {...props} />
  }

  return <FullCommandContextMenu {...props} mode={mode} />
}

function FullCommandContextMenu({
  location,
  mode,
  children,
  contentClassName,
  disabled,
  onOpenChange,
  renderIcon,
  extraItems = EMPTY_EXTRA_ITEMS,
  pendingExtraItems,
  getExtraItems
}: CommandContextMenuProps & { mode: MenuPresentationMode }): React.ReactNode {
  const [cherryOpen, setCherryOpen] = useState(false)
  const [resolvedExtraItems, setResolvedExtraItems] = useState<readonly CommandContextMenuExtraItem[] | null>(null)
  const extraItemsRequestIdRef = useRef(0)
  const suppressNextOpenRef = useRef(false)
  const cherryOpenRef = useRef(false)
  const runtime = useCommandRuntime()
  const beginNativeRequest = useNativeMenuRequest()
  const model = useResolvedCommandMenu(location)
  const commandItems = useMemo(() => removeEmptySeparators(model.items), [model.items])
  const pendingItems = pendingExtraItems ?? extraItems
  const resolveExtraItemShortcutLabels = useResolveExtraItemShortcutLabels()
  const displayedExtraItems = useMemo(
    () => resolveExtraItemShortcutLabels(getExtraItems ? (resolvedExtraItems ?? pendingItems) : extraItems),
    [extraItems, getExtraItems, pendingItems, resolveExtraItemShortcutLabels, resolvedExtraItems]
  )
  const combinedItems = useMemo<readonly CommandContextMenuItem[]>(
    () => combineContextMenuItems(commandItems, displayedExtraItems),
    [commandItems, displayedExtraItems]
  )
  const hasLazyExtraItems = Boolean(getExtraItems)
  const hasStaticCommandItems = commandItems.length > 0

  const closeEmptyLazyOpen = useCallback(() => {
    setCherryOpen(false)
    if (cherryOpenRef.current) {
      cherryOpenRef.current = false
      onOpenChange?.(false)
    }
  }, [onOpenChange])

  const resolveExtraItems = useCallback(
    (event: React.MouseEvent): MaybePromise<readonly CommandContextMenuExtraItem[]> => {
      if (getExtraItems) {
        return getExtraItems(event)
      }
      return extraItems
    },
    [extraItems, getExtraItems]
  )

  const handleCherryContextMenu = useCallback(
    (event: React.MouseEvent) => {
      event.stopPropagation()

      if (!getExtraItems) {
        return
      }

      const requestId = extraItemsRequestIdRef.current + 1
      extraItemsRequestIdRef.current = requestId

      let resolved: MaybePromise<readonly CommandContextMenuExtraItem[]>
      try {
        resolved = getExtraItems(event)
      } catch (error) {
        logger.warn('Failed to resolve command menu extra items', error as Error)
        setResolvedExtraItems(EMPTY_EXTRA_ITEMS)
        if (!hasStaticCommandItems) {
          suppressNextOpenRef.current = true
          closeEmptyLazyOpen()
        }
        return
      }

      // Apply sync results immediately so the menu opens with items in the same tick
      // (otherwise tests that fire contextMenu + assert synchronously would miss them).
      if (!(resolved instanceof Promise) && typeof (resolved as PromiseLike<unknown>)?.then !== 'function') {
        const syncItems = resolved as readonly CommandContextMenuExtraItem[]
        if (!hasStaticCommandItems && !hasNonSeparatorItems(syncItems)) {
          suppressNextOpenRef.current = true
          setResolvedExtraItems(EMPTY_EXTRA_ITEMS)
          closeEmptyLazyOpen()
          return
        }
        suppressNextOpenRef.current = false
        setResolvedExtraItems(syncItems)
        return
      }

      const hasPendingRenderable = hasStaticCommandItems || hasNonSeparatorItems(pendingItems)
      suppressNextOpenRef.current = !hasPendingRenderable
      setResolvedExtraItems(pendingItems)
      if (!hasPendingRenderable) {
        closeEmptyLazyOpen()
      }
      void Promise.resolve(resolved)
        .then((items) => {
          if (extraItemsRequestIdRef.current !== requestId) return
          if (!hasStaticCommandItems && !hasNonSeparatorItems(items)) {
            setResolvedExtraItems(EMPTY_EXTRA_ITEMS)
            closeEmptyLazyOpen()
            return
          }
          setResolvedExtraItems(items)
          if (!cherryOpenRef.current) {
            cherryOpenRef.current = true
            setCherryOpen(true)
            onOpenChange?.(true)
          }
        })
        .catch((error) => {
          logger.warn('Failed to resolve command menu extra items', error as Error)
          if (extraItemsRequestIdRef.current === requestId) {
            setResolvedExtraItems(EMPTY_EXTRA_ITEMS)
            if (!hasStaticCommandItems) {
              closeEmptyLazyOpen()
            }
          }
        })
    },
    [closeEmptyLazyOpen, getExtraItems, hasStaticCommandItems, onOpenChange, pendingItems]
  )

  const handleCherryOpenChange = useCallback(
    (open: boolean) => {
      if (open && suppressNextOpenRef.current) {
        suppressNextOpenRef.current = false
        setCherryOpen(false)
        return
      }
      suppressNextOpenRef.current = false
      cherryOpenRef.current = open
      setCherryOpen(open)
      onOpenChange?.(open)
      if (!open && getExtraItems) {
        extraItemsRequestIdRef.current += 1
      }
    },
    [getExtraItems, onOpenChange]
  )

  const handleCherrySelectItem = useCloseBeforeAction(handleCherryOpenChange)

  const handleNativeContextMenu = useCallback(
    (event: React.MouseEvent) => {
      if (mode !== 'native') {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      const anchor = {
        x: Math.round(event.clientX),
        y: Math.round(event.clientY)
      }
      const request = beginNativeRequest(event.target)
      const requestId = extraItemsRequestIdRef.current + 1
      extraItemsRequestIdRef.current = requestId
      onOpenChange?.(true)

      let nativeExtraItems: MaybePromise<readonly CommandContextMenuExtraItem[]>
      try {
        nativeExtraItems = resolveExtraItems(event)
      } catch (error) {
        logger.error('Failed to resolve command menu extra items', error as Error)
        nativeExtraItems = EMPTY_EXTRA_ITEMS
      }

      void Promise.resolve(nativeExtraItems)
        .catch((error) => {
          logger.error('Failed to resolve command menu extra items', error as Error)
          return EMPTY_EXTRA_ITEMS
        })
        .then((resolvedNativeExtraItems) => {
          if (extraItemsRequestIdRef.current !== requestId || !request.isCurrent()) {
            return
          }

          const nativeExtraItems = resolveExtraItemShortcutLabels(resolvedNativeExtraItems)
          const nativeItems = combineContextMenuItems(commandItems, nativeExtraItems)
          const nativeModel: NativePopupMenuModel<CommandId> = {
            location,
            items: nativeItems.map(toNativePopupMenuItem)
          }

          if (!nativeModel.items.length) {
            return
          }

          return ipcApi.request('command.show_native_popup_menu', { model: nativeModel, anchor }).then((result) => {
            if (extraItemsRequestIdRef.current !== requestId || !request.isCurrent()) {
              return
            }

            if (result?.type === 'command') {
              request.origin.execute(result.command)
              return
            }

            if (result?.type === 'custom') {
              getExtraItemActions(nativeExtraItems).get(result.id)?.()
            }
          })
        })
        .catch((error) => {
          logger.error('Failed to show native command menu', error as Error)
        })
        .finally(() => {
          if (request.close() && extraItemsRequestIdRef.current === requestId) {
            onOpenChange?.(false)
          }
        })
    },
    [beginNativeRequest, commandItems, location, mode, onOpenChange, resolveExtraItemShortcutLabels, resolveExtraItems]
  )

  if (disabled || (!combinedItems.length && !hasLazyExtraItems)) {
    return <>{children}</>
  }

  if (mode === 'native') {
    return (
      <span className="contents" onContextMenu={handleNativeContextMenu}>
        {children}
      </span>
    )
  }

  return (
    <ContextMenu open={cherryOpen} onOpenChange={handleCherryOpenChange}>
      <ContextMenuTrigger asChild onContextMenu={handleCherryContextMenu}>
        {children}
      </ContextMenuTrigger>
      {combinedItems.length > 0 && (
        <ContextMenuContent
          className={contentClassName}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onCloseAutoFocus={(e) => {
            if (getExtraItems) {
              setResolvedExtraItems(null)
            }
            // 菜单卸载时 Radix 会把焦点还原到打开前的元素（右键聚焦的行），
            // 打掉刚挂载的 rename 输入框。仅当关闭瞬间焦点已被菜单外元素持有时拦截。
            const active = document.activeElement
            if (active && active !== document.body && !(e.target as HTMLElement).contains(active)) {
              e.preventDefault()
            }
          }}>
          {combinedItems.map((item, index) =>
            isExtraMenuItem(item) ? (
              <CommandContextMenuExtraItemView
                key={`extra-${item.id}`}
                item={item}
                onSelectItem={handleCherrySelectItem}
              />
            ) : (
              <CommandMenuItemView
                key={`${item.type}-${index}`}
                item={item}
                onExecute={runtime.execute}
                onSelectItem={handleCherrySelectItem}
                renderIcon={renderIcon}
              />
            )
          )}
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

function CommandDropdownMenuItemView({
  item,
  onExecute,
  onSelectItem,
  renderIcon
}: {
  item: ResolvedMenuItem<CommandId>
  onExecute: (command: CommandId) => void
  onSelectItem?: (action: () => void) => void
  renderIcon?: CommandIconRenderer
}): React.ReactNode {
  if (item.type === 'separator') {
    return <DropdownMenuSeparator />
  }

  if (item.type === 'submenu') {
    return (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={!item.enabled}>
          <ContextMenuItemContent icon={renderIcon?.(item.iconKey)}>{item.label}</ContextMenuItemContent>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          {item.children.map((child, index) => (
            <CommandDropdownMenuItemView
              key={`${child.type}-${index}`}
              item={child}
              onExecute={onExecute}
              onSelectItem={onSelectItem}
              renderIcon={renderIcon}
            />
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    )
  }

  const content = (
    <ContextMenuItemContent icon={renderIcon?.(item.iconKey)} shortcut={item.shortcutLabel || undefined}>
      {item.label}
    </ContextMenuItemContent>
  )

  if (item.checked !== undefined) {
    return (
      <DropdownMenuCheckboxItem
        checked={item.checked}
        disabled={!item.enabled}
        onCheckedChange={() => (onSelectItem ? onSelectItem(() => onExecute(item.command)) : onExecute(item.command))}>
        {content}
      </DropdownMenuCheckboxItem>
    )
  }

  return (
    <DropdownMenuItem
      disabled={!item.enabled}
      variant={item.destructive ? 'destructive' : 'default'}
      onSelect={() => (onSelectItem ? onSelectItem(() => onExecute(item.command)) : onExecute(item.command))}>
      {content}
    </DropdownMenuItem>
  )
}

function CommandDropdownExtraItemView({
  item,
  onSelectImmediate,
  onSelectItem
}: {
  item: CommandContextMenuExtraItem
  onSelectImmediate?: (action: () => void) => void
  onSelectItem?: (action: () => void) => void
}): React.ReactNode {
  if (item.type === 'separator') {
    return <DropdownMenuSeparator />
  }

  if (item.type === 'submenu') {
    const submenu = (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={item.enabled === false}>
          <ContextMenuItemContent icon={item.icon}>{item.label}</ContextMenuItemContent>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <ScrollArea
            contentProps={{ className: 'pr-1' }}
            viewportProps={{ className: 'overflow-x-hidden' }}
            className="-mr-1 max-h-72">
            {item.children.map((child, index) => (
              <CommandDropdownExtraItemView key={`${child.type}-${index}`} item={child} onSelectItem={onSelectItem} />
            ))}
          </ScrollArea>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    )

    return <ExtraMenuItemTooltip content={item.description}>{submenu}</ExtraMenuItemTooltip>
  }

  const menuItem = (
    <DropdownMenuItem
      disabled={item.enabled === false}
      variant={item.destructive ? 'destructive' : 'default'}
      onSelect={() =>
        item.executeImmediately && onSelectImmediate
          ? onSelectImmediate(item.onSelect)
          : onSelectItem
            ? onSelectItem(item.onSelect)
            : item.onSelect()
      }>
      <ContextMenuItemContent icon={item.icon} badge={item.badge} shortcut={item.shortcutLabel || undefined}>
        {item.label}
      </ContextMenuItemContent>
    </DropdownMenuItem>
  )

  return <ExtraMenuItemTooltip content={item.description}>{menuItem}</ExtraMenuItemTooltip>
}

/**
 * Click-triggered sibling of {@link CommandContextMenu}. Renders the same item
 * model through Radix DropdownMenu in cherry mode, and (when location resolves
 * to native) anchors a native OS popup at the trigger's bounding rect. Use this
 * for "more" buttons so they share the same menu pipeline as right-click.
 */
type CommandPopupMenuProps = {
  location: MenuLocation
  children: React.ReactNode
  align?: 'start' | 'center' | 'end'
  side?: 'top' | 'right' | 'bottom' | 'left'
  sideOffset?: number
  contentClassName?: string
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  disabled?: boolean
  renderIcon?: CommandIconRenderer
  extraItems?: readonly CommandContextMenuExtraItem[]
  getExtraItems?: () => readonly CommandContextMenuExtraItem[]
  presentationMode?: MenuPresentationMode
  deferActionsUntilClosed?: boolean
}

function CherryDynamicPopupMenuItems({
  items,
  onSelectItem,
  onSelectImmediate
}: {
  items: readonly CommandContextMenuExtraItem[]
  onSelectItem: (action: () => void) => void
  onSelectImmediate: (action: () => void) => void
}) {
  const resolveShortcutLabels = useResolveExtraItemShortcutLabels()
  const displayedItems = useMemo(
    () => removeEmptySeparators(resolveShortcutLabels(items)),
    [items, resolveShortcutLabels]
  )

  return displayedItems.map((item, index) => (
    <CommandDropdownExtraItemView
      key={item.type === 'separator' ? `separator-${index}` : `extra-${item.id}`}
      item={item}
      onSelectItem={onSelectItem}
      onSelectImmediate={onSelectImmediate}
    />
  ))
}

function CherryDynamicPopupMenu({
  children,
  align,
  side,
  sideOffset,
  contentClassName,
  open,
  defaultOpen,
  onOpenChange,
  disabled,
  extraItems = EMPTY_EXTRA_ITEMS,
  getExtraItems,
  deferActionsUntilClosed = false
}: CommandPopupMenuProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen ?? false)
  const currentOpen = open ?? internalOpen
  const [wasOpen, setWasOpen] = useState(currentOpen)
  const [retainedLazyItems, setRetainedLazyItems] = useState<readonly CommandContextMenuExtraItem[] | null>(() =>
    currentOpen && getExtraItems ? getExtraItems() : null
  )
  const pendingCherryActionRef = useRef<(() => void) | null>(null)
  const suppressCloseAutoFocusRef = useRef(false)
  const rawItems = useMemo<readonly CommandContextMenuExtraItem[]>(
    () => (getExtraItems ? (currentOpen ? getExtraItems() : (retainedLazyItems ?? EMPTY_EXTRA_ITEMS)) : extraItems),
    [currentOpen, extraItems, getExtraItems, retainedLazyItems]
  )
  const hasRenderableItems = hasNonSeparatorItems(rawItems)
  const effectiveOpen = currentOpen && hasRenderableItems

  if (currentOpen !== wasOpen) {
    setWasOpen(currentOpen)
    if (currentOpen && getExtraItems) {
      setRetainedLazyItems(rawItems)
    }
  }

  const handleCherryOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && getExtraItems) {
        const nextItems = getExtraItems()
        if (!hasNonSeparatorItems(nextItems)) {
          setRetainedLazyItems(null)
          if (open === undefined) {
            setInternalOpen(false)
          }
          return
        }
        setRetainedLazyItems(nextItems)
      } else if (!nextOpen && getExtraItems && currentOpen) {
        setRetainedLazyItems(getExtraItems())
      }
      if (open === undefined) {
        setInternalOpen(nextOpen)
      }
      onOpenChange?.(nextOpen)
    },
    [currentOpen, getExtraItems, onOpenChange, open]
  )

  const handleCherrySelectItemAfterFrame = useCloseBeforeAction(handleCherryOpenChange)
  const handleCherrySelectItemAfterClose = useCallback(
    (action: () => void) => {
      pendingCherryActionRef.current = action
      handleCherryOpenChange(false)
    },
    [handleCherryOpenChange]
  )
  const handleCherrySelectImmediate = useCallback(
    (action: () => void) => {
      suppressCloseAutoFocusRef.current = true
      action()
      handleCherryOpenChange(false)
    },
    [handleCherryOpenChange]
  )
  const handleCherryCloseAutoFocus = useCallback(
    (event: Event) => {
      if (getExtraItems) {
        setRetainedLazyItems(null)
      }
      if (suppressCloseAutoFocusRef.current) {
        suppressCloseAutoFocusRef.current = false
        event.preventDefault()
        return
      }
      // Radix fires this after the popup's exit animation and focus cleanup.
      // Heavy actions (such as image capture) must not block that final frame.
      const action = pendingCherryActionRef.current
      pendingCherryActionRef.current = null
      if (action) {
        window.requestAnimationFrame(action)
      }
    },
    [getExtraItems]
  )
  const handleCherrySelectItem = deferActionsUntilClosed
    ? handleCherrySelectItemAfterClose
    : handleCherrySelectItemAfterFrame

  if (disabled || (!hasRenderableItems && !getExtraItems)) {
    return <>{children}</>
  }

  return (
    <DropdownMenu open={effectiveOpen} onOpenChange={handleCherryOpenChange}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      {hasRenderableItems && (
        <DropdownMenuContent
          align={align}
          side={side}
          sideOffset={sideOffset}
          className={contentClassName}
          onCloseAutoFocus={handleCherryCloseAutoFocus}>
          <CherryDynamicPopupMenuItems
            items={rawItems}
            onSelectItem={handleCherrySelectItem}
            onSelectImmediate={handleCherrySelectImmediate}
          />
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}

export function CommandPopupMenu(props: CommandPopupMenuProps): React.ReactNode {
  const preferredMode = useCommandMenuPresentationMode()
  const mode = resolveMenuPresentationMode(props.location, props.presentationMode ?? preferredMode ?? 'cherry')

  if (!hasStaticMenuContributions(props.location) && mode === 'cherry') {
    return <CherryDynamicPopupMenu {...props} />
  }

  return <FullCommandPopupMenu {...props} mode={mode} />
}

function FullCommandPopupMenu({
  location,
  mode,
  children,
  align,
  side,
  sideOffset,
  contentClassName,
  open,
  defaultOpen,
  onOpenChange,
  disabled,
  renderIcon,
  extraItems = EMPTY_EXTRA_ITEMS,
  getExtraItems,
  deferActionsUntilClosed = false
}: CommandPopupMenuProps & { mode: MenuPresentationMode }): React.ReactNode {
  const runtime = useCommandRuntime()
  const beginNativeRequest = useNativeMenuRequest()
  const model = useResolvedCommandMenu(location)
  const [internalOpen, setInternalOpen] = useState(defaultOpen ?? false)
  const currentOpen = open ?? internalOpen
  const [wasOpen, setWasOpen] = useState(currentOpen)
  const [retainedLazyItems, setRetainedLazyItems] = useState<readonly CommandContextMenuExtraItem[] | null>(() =>
    mode === 'cherry' && currentOpen && getExtraItems ? getExtraItems() : null
  )
  const pendingCherryActionRef = useRef<(() => void) | null>(null)
  const suppressCloseAutoFocusRef = useRef(false)
  const commandItems = useMemo(() => removeEmptySeparators(model.items), [model.items])
  const resolvedExtraItems = useMemo<readonly CommandContextMenuExtraItem[]>(
    () =>
      getExtraItems
        ? mode === 'cherry'
          ? currentOpen
            ? getExtraItems()
            : (retainedLazyItems ?? EMPTY_EXTRA_ITEMS)
          : EMPTY_EXTRA_ITEMS
        : extraItems,
    [currentOpen, extraItems, getExtraItems, mode, retainedLazyItems]
  )
  const decorateExtraItems = useResolveExtraItemShortcutLabels()
  const decoratedExtraItems = useMemo<readonly CommandContextMenuExtraItem[]>(
    () => decorateExtraItems(resolvedExtraItems),
    [decorateExtraItems, resolvedExtraItems]
  )
  const combinedItems = useMemo<readonly CommandContextMenuItem[]>(
    () => combineContextMenuItems(commandItems, decoratedExtraItems),
    [commandItems, decoratedExtraItems]
  )
  const hasRenderableCombined = combinedItems.length > 0
  const effectiveOpen = currentOpen && hasRenderableCombined

  if (currentOpen !== wasOpen) {
    setWasOpen(currentOpen)
    if (mode === 'cherry' && currentOpen && getExtraItems) {
      setRetainedLazyItems(resolvedExtraItems)
    }
  }

  const handleNativeClick = useCallback(
    async (event: React.MouseEvent) => {
      if (mode !== 'native') return
      const activeExtraItems = getExtraItems ? decorateExtraItems(getExtraItems()) : decoratedExtraItems
      const activeCombinedItems = getExtraItems
        ? combineContextMenuItems(commandItems, activeExtraItems)
        : combinedItems
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
      const anchor = { x: Math.round(rect.left), y: Math.round(rect.bottom) }
      const nativeItems = activeCombinedItems.map(toNativePopupMenuItem)
      if (!nativeItems.length) return
      const model: NativePopupMenuModel<CommandId> = { location, items: nativeItems }
      const request = beginNativeRequest(event.target)
      onOpenChange?.(true)
      try {
        const result = await ipcApi.request('command.show_native_popup_menu', { model, anchor })
        if (!request.isCurrent()) return
        if (result?.type === 'command') {
          request.origin.execute(result.command)
        } else if (result?.type === 'custom') {
          getExtraItemActions(activeExtraItems).get(result.id)?.()
        }
      } catch (error) {
        logger.error('Failed to show native command popup menu', error as Error)
      } finally {
        if (request.close()) onOpenChange?.(false)
      }
    },
    [
      beginNativeRequest,
      combinedItems,
      commandItems,
      decorateExtraItems,
      decoratedExtraItems,
      getExtraItems,
      location,
      mode,
      onOpenChange
    ]
  )

  const handleCherryOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && getExtraItems) {
        const nextItems = getExtraItems()
        if (commandItems.length === 0 && !hasNonSeparatorItems(nextItems)) {
          setRetainedLazyItems(null)
          if (open === undefined) {
            setInternalOpen(false)
          }
          return
        }
        setRetainedLazyItems(nextItems)
      } else if (!nextOpen && getExtraItems && currentOpen) {
        setRetainedLazyItems(getExtraItems())
      }
      if (open === undefined) {
        setInternalOpen(nextOpen)
      }
      onOpenChange?.(nextOpen)
    },
    [commandItems.length, currentOpen, getExtraItems, onOpenChange, open]
  )

  const handleCherrySelectItemAfterFrame = useCloseBeforeAction(handleCherryOpenChange)
  const handleCherrySelectItemAfterClose = useCallback(
    (action: () => void) => {
      pendingCherryActionRef.current = action
      handleCherryOpenChange(false)
    },
    [handleCherryOpenChange]
  )
  const handleCherrySelectImmediate = useCallback(
    (action: () => void) => {
      suppressCloseAutoFocusRef.current = true
      action()
      handleCherryOpenChange(false)
    },
    [handleCherryOpenChange]
  )
  const handleCherryCloseAutoFocus = useCallback(
    (event: Event) => {
      if (getExtraItems) {
        setRetainedLazyItems(null)
      }
      if (suppressCloseAutoFocusRef.current) {
        suppressCloseAutoFocusRef.current = false
        event.preventDefault()
        return
      }
      // Radix fires this after the popup's exit animation and focus cleanup.
      // Heavy actions (such as image capture) must not block that final frame.
      const action = pendingCherryActionRef.current
      pendingCherryActionRef.current = null
      if (action) {
        window.requestAnimationFrame(action)
      }
    },
    [getExtraItems]
  )
  const handleCherrySelectItem = deferActionsUntilClosed
    ? handleCherrySelectItemAfterClose
    : handleCherrySelectItemAfterFrame

  if (disabled || (!hasRenderableCombined && !getExtraItems)) {
    return <>{children}</>
  }

  if (mode === 'native') {
    // Attach the popup handler to the trigger itself so its stopPropagation still works.
    if (React.isValidElement(children)) {
      return <Slot onClick={(event) => !event.defaultPrevented && void handleNativeClick(event)}>{children}</Slot>
    }
    return <>{children}</>
  }

  return (
    <DropdownMenu open={effectiveOpen} onOpenChange={handleCherryOpenChange}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      {hasRenderableCombined && (
        <DropdownMenuContent
          align={align}
          side={side}
          sideOffset={sideOffset}
          className={contentClassName}
          onCloseAutoFocus={handleCherryCloseAutoFocus}>
          {combinedItems.map((item, index) =>
            isExtraMenuItem(item) ? (
              <CommandDropdownExtraItemView
                key={`extra-${item.id}`}
                item={item}
                onSelectItem={handleCherrySelectItem}
                onSelectImmediate={handleCherrySelectImmediate}
              />
            ) : (
              <CommandDropdownMenuItemView
                key={`${item.type}-${index}`}
                item={item}
                onExecute={runtime.execute}
                onSelectItem={handleCherrySelectItem}
                renderIcon={renderIcon}
              />
            )
          )}
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}
