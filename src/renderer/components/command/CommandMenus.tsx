import { Slot } from '@radix-ui/react-slot'
import { Check, Copy, Folder, ExternalLink, Pencil, Plus, Search, Settings } from 'lucide-react'
import React, { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type { IconToken } from '@cherrystudio/protocol/ui/menu'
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
  useCommandShortcutPreferences
} from '@renderer/hooks/command'
import { useCloseBeforeAction } from '@renderer/hooks/useCloseBeforeAction'
import { ipcApi } from '@renderer/ipc'
import { commandService, menuRegistryService, type MenuEntry, type ProjectedItem } from '@renderer/services/command'
import {
  resolveMenuPresentationMode,
  resolveCommandDisplayState,
  resolveCommandPresentationKeybinding
} from '@renderer/utils/command'
import { isMac, platform } from '@renderer/utils/platform'
import type {
  ContextValue,
  MenuLocation,
  MenuPresentationMode,
  NativePopupMenuItem,
  NativePopupMenuModel,
  SupportedPlatform
} from '@shared/types/command'
import { type CommandId, findCommandDefinition } from '@shared/utils/command'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

type CommandIconRenderer = (iconKey: string | undefined) => React.ReactNode

const icons = {
  copy: Copy,
  open: ExternalLink,
  search: Search,
  settings: Settings,
  folder: Folder,
  edit: Pencil,
  plus: Plus,
  check: Check
} satisfies Record<IconToken, typeof Copy>

function tokenIcon(key?: string) {
  if (!key || !Object.hasOwn(icons, key)) return
  const Icon = icons[key as IconToken]
  return <Icon size={15} />
}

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

type Schedule = (run: () => void) => void
const nativeCommand = Symbol('nativeCommand')
export type MenuAction = ActionItem<() => void>
type RenderedItem = ActionItem<(schedule?: Schedule) => void>
type ActionItem<Run> =
  | { type: 'separator' }
  | {
      group?: string
      order?: number
      type: 'submenu'
      id: string
      label: string
      enabled?: boolean
      icon?: React.ReactNode
      description?: React.ReactNode
      children: readonly ActionItem<Run>[]
    }
  | {
      type: 'command'
      group?: string
      order?: number
      id: string
      label: string
      enabled?: boolean
      description?: React.ReactNode
      destructive?: boolean
      executeImmediately?: boolean
      checked?: boolean
      /** Prefer this for command-backed items; the menu resolves platform and user preference. */
      shortcutCommand?: CommandId
      [nativeCommand]?: CommandId
      /** Escape hatch for non-command shortcuts only. */
      shortcutLabel?: string
      accelerator?: string
      icon?: React.ReactNode
      badge?: React.ReactNode
      run: Run
    }

type ActionResolver = (event: React.MouseEvent) => MaybePromise<readonly MenuContribution[]>

const EMPTY_ACTIONS: readonly MenuAction[] = []

const hasNonSeparatorItems = (items: readonly { type: string }[]): boolean =>
  items.some((item) => item.type !== 'separator')

const toNativePopupMenuItem = (item: RenderedItem): NativePopupMenuItem<CommandId> => {
  if (item.type === 'command') {
    if (item[nativeCommand])
      return {
        type: 'command',
        command: item[nativeCommand],
        label: item.label,
        enabled: item.enabled !== false,
        shortcutLabel: item.shortcutLabel ?? '',
        accelerator: item.accelerator,
        checked: item.checked,
        destructive: item.destructive,
        disabledReason: item.enabled === false && typeof item.description === 'string' ? item.description : undefined
      }
    return {
      type: 'custom',
      id: item.id,
      label: item.label,
      enabled: item.enabled,
      disabledReason: item.enabled === false && typeof item.description === 'string' ? item.description : undefined,
      checked: item.checked,
      shortcutLabel: item.shortcutLabel,
      accelerator: item.accelerator
    }
  }

  if (item.type === 'submenu') {
    return {
      type: 'submenu',
      label: item.label,
      enabled: item.enabled !== false,
      disabledReason: item.enabled === false && typeof item.description === 'string' ? item.description : undefined,
      children: item.children.map(toNativePopupMenuItem)
    }
  }

  return item
}

const nativeActions = (items: readonly RenderedItem[]): Map<string, () => void> => {
  const actions = new Map<string, () => void>()
  for (const item of items) {
    if (item.type === 'command' && !item[nativeCommand] && item.enabled !== false) {
      actions.set(item.id, item.run)
    } else if (item.type === 'submenu') {
      for (const [id, action] of nativeActions(item.children)) {
        actions.set(id, action)
      }
    }
  }
  return actions
}

function preventSelection(event: Event) {
  event.preventDefault()
}

function getMenuItemProps(item: Exclude<RenderedItem, { type: 'separator' }>) {
  const descriptionText = typeof item.description === 'string' ? item.description.trim() || undefined : undefined
  const tooltipContent = typeof item.description === 'string' ? descriptionText : item.description
  const isDisabled = item.enabled === false
  // Radix skips disabled items during keyboard navigation. Keep reasons reachable without allowing activation.
  const isFocusableDisabled = isDisabled && Boolean(tooltipContent)
  const props = {
    disabled: isDisabled && !isFocusableDisabled,
    'aria-disabled': isDisabled || undefined,
    'data-disabled': isDisabled ? '' : undefined,
    'aria-description': descriptionText,
    onKeyDown(event: React.KeyboardEvent) {
      if (!isFocusableDisabled) return
      const submenuArrow = item.type === 'submenu' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
      if (event.key === 'Enter' || event.key === ' ' || submenuArrow) event.preventDefault()
    }
  }
  return { isDisabled, tooltipContent, props }
}

function ContextItemView({
  item,
  onSelectItem
}: {
  item: RenderedItem
  onSelectItem?: (action: () => void) => void
}): React.ReactNode {
  if (item.type === 'separator') {
    return <ContextMenuSeparator />
  }

  const { isDisabled, tooltipContent, props } = getMenuItemProps(item)
  if (item.type === 'submenu') {
    const submenu = (
      <ContextMenuSub open={isDisabled ? false : undefined}>
        <ContextMenuSubTrigger {...props} onClick={isDisabled ? (event) => event.preventDefault() : undefined}>
          <ContextMenuItemContent icon={item.icon}>{item.label}</ContextMenuItemContent>
        </ContextMenuSubTrigger>
        <ContextMenuSubContent>
          <ScrollArea
            contentProps={{ className: 'pr-1' }}
            viewportProps={{ className: 'overflow-x-hidden' }}
            className="-mr-1 max-h-72">
            {item.children.map((child, index) => (
              <ContextItemView key={`${child.type}-${index}`} item={child} onSelectItem={onSelectItem} />
            ))}
          </ScrollArea>
        </ContextMenuSubContent>
      </ContextMenuSub>
    )

    return <MenuItemTooltip content={tooltipContent}>{submenu}</MenuItemTooltip>
  }

  const select = () => item.run(onSelectItem)
  if (item.checked !== undefined) {
    return (
      <MenuItemTooltip content={tooltipContent}>
        <ContextMenuCheckboxItem
          checked={item.checked}
          {...props}
          onSelect={isDisabled ? preventSelection : undefined}
          onCheckedChange={isDisabled ? undefined : select}>
          <ContextMenuItemContent icon={item.icon} badge={item.badge} shortcut={item.shortcutLabel || undefined}>
            {item.label}
          </ContextMenuItemContent>
        </ContextMenuCheckboxItem>
      </MenuItemTooltip>
    )
  }
  const menuItem = (
    <ContextMenuItem
      {...props}
      variant={item.destructive ? 'destructive' : 'default'}
      onSelect={isDisabled ? preventSelection : select}>
      <ContextMenuItemContent icon={item.icon} badge={item.badge} shortcut={item.shortcutLabel || undefined}>
        {item.label}
      </ContextMenuItemContent>
    </ContextMenuItem>
  )

  return <MenuItemTooltip content={tooltipContent}>{menuItem}</MenuItemTooltip>
}

function MenuItemTooltip({ children, content }: { children: React.ReactNode; content?: React.ReactNode }) {
  if (!content) return children

  return (
    <Tooltip content={content} placement="right" delay={300} classNames={{ placeholder: 'block' }}>
      {children}
    </Tooltip>
  )
}

type MenuContribution = MenuEntry | MenuAction
interface ContributionProps {
  location: MenuLocation
  renderIcon?: CommandIconRenderer
  target?: CommandTarget
  overlay?: Readonly<Record<string, ContextValue>>
  subscribeContributions?: (listener: () => void) => () => void
  getContributionsSnapshot?: () => unknown
  contributions?: readonly MenuContribution[]
}

const noSubscription = () => () => {}
const closedVersion = () => 0

type ActionCommand = Extract<MenuAction, { type: 'command' }>
function findAction(actions: readonly MenuContribution[], id: string): ActionCommand | undefined {
  for (const action of actions) {
    if (!('id' in action) || action.enabled === false) continue
    if (action.type === 'command') {
      if (action.id === id) return action
    } else {
      const child = findAction(action.children, id)
      if (child) return child
    }
  }
  return undefined
}

type ActionSources = Map<symbol, Exclude<MenuAction, { type: 'separator' }>>
function actionEntries(actions: readonly MenuContribution[], sources: ActionSources): MenuEntry[] {
  let section = 0
  const entries: MenuEntry[] = []
  for (const action of actions) {
    if (action.type === 'separator') {
      section++
      continue
    }
    if (!('id' in action)) {
      entries.push(action)
      continue
    }
    if (action.type === 'command' && (!action.id || action.id.startsWith('plugin.'))) continue
    const source = Symbol(action.id)
    sources.set(source, action)
    const common = {
      label: action.label,
      enabled: action.enabled,
      group: action.group ?? 'local:' + section,
      order: action.order,
      source
    }
    if (action.type === 'submenu') {
      entries.push({ ...common, type: 'submenu', submenu: source, children: actionEntries(action.children, sources) })
    } else
      entries.push({
        ...common,
        type: 'command',
        command: action.id,
        checked: action.checked,
        destructive: action.destructive,
        executeImmediately: action.executeImmediately
      })
  }
  return entries
}

function useMenuContributions(
  {
    location,
    renderIcon,
    target = {},
    overlay = {},
    subscribeContributions,
    getContributionsSnapshot
  }: ContributionProps,
  open: boolean,
  native: boolean,
  actions: readonly MenuContribution[],
  lazy: boolean
) {
  const viewId = useId()
  const latest = useRef({ target, actions })
  const nativeSnapshot = useRef<readonly MenuContribution[]>(EMPTY_ACTIONS)
  const ownsActions = lazy || actions.some((item) => 'id' in item)
  useLayoutEffect(() => {
    latest.current = { target, actions }
  })
  useLayoutEffect(() => {
    if (!ownsActions) return
    const lookup = (id: string) => findAction(native && lazy ? nativeSnapshot.current : latest.current.actions, id)
    return commandService.registerView(
      viewId,
      (id, origin, _args, schedule) => {
        const current = latest.current.target
        if (
          Object.entries(current).some(([key, value]) => Reflect.get(origin, key) !== value) ||
          Object.entries(origin).some(([key, value]) => key !== 'viewId' && Reflect.get(current, key) !== value)
        )
          return
        const action = lookup(id)
        if (!action) return
        if (schedule) return schedule(() => action.run())
        return action.run()
      },
      (id) => !!lookup(id)
    )
  }, [viewId, ownsActions, native, lazy])

  const { t } = useTranslation()
  const runtime = useCommandRuntime()
  const preferences = useCommandShortcutPreferences(open || native)
  useSyncExternalStore(
    open ? menuRegistryService.subscribe : noSubscription,
    open ? menuRegistryService.getVersion : closedVersion
  )
  useSyncExternalStore(
    open && subscribeContributions ? subscribeContributions : noSubscription,
    open && getContributionsSnapshot ? getContributionsSnapshot : closedVersion
  )
  const base = useCommandContextReader([], false)
  const read = (source: readonly MenuContribution[] = actions) => {
    const sources: ActionSources = new Map()
    const project = menuRegistryService.resolve(
      location,
      target,
      (key) => (Object.hasOwn(overlay, key) ? overlay[key] : typeof base === 'function' ? base(key) : undefined),
      actionEntries(source, sources),
      (command, context) => {
        const preference = preferences[command]
        const options = { context, platform: platform as SupportedPlatform }
        const state = resolveCommandDisplayState(command, {
          ...options,
          definition: findCommandDefinition(command),
          preference,
          hasHandler: runtime.hasHandler,
          translate: t,
          isMac
        })
        return {
          ...state,
          accelerator: resolveCommandPresentationKeybinding(command, preference, options)?.accelerator
        }
      }
    )
    let nextId = 0
    function convert(item: ProjectedItem): RenderedItem {
      if (item.type === 'separator') return item
      const action = item.source && sources.get(item.source)
      const id = action?.id ?? 'contribution:' + nextId++
      const common = {
        id,
        label: item.label,
        enabled: item.enabled,
        icon: action?.icon ?? renderIcon?.(item.iconKey) ?? tokenIcon(item.iconKey),
        description: item.disabledReason ?? action?.description
      }
      if (item.type === 'submenu') return { ...common, type: 'submenu', children: item.children.map(convert) }
      if (action?.type === 'command') {
        const shortcut = action.shortcutCommand
          ? resolveCommandPresentationKeybinding(action.shortcutCommand, preferences[action.shortcutCommand], {
              context: base,
              platform: platform as SupportedPlatform
            })
          : undefined
        return {
          ...action,
          ...common,
          type: 'command',
          shortcutLabel:
            action.shortcutLabel ||
            (shortcut?.enabled && shortcut.binding.length ? formatShortcutDisplay(shortcut.binding, isMac) : undefined),
          accelerator: action.accelerator || shortcut?.accelerator,
          run: commandService.bind(item, { ...target, viewId }, runtime.execute)
        }
      }
      const execute = commandService.bind(item, target, runtime.execute)
      return {
        ...common,
        type: 'command',
        checked: item.checked,
        destructive: item.destructive,
        shortcutLabel: item.shortcutLabel,
        executeImmediately: item.executeImmediately,
        [nativeCommand]: item.builtin ? item.command : undefined,
        accelerator: item.builtin ? item.accelerator : undefined,
        run: (schedule) => (schedule ? schedule(execute) : execute())
      }
    }
    return { items: project.items.map(convert), keys: project.keys.filter((key) => !Object.hasOwn(overlay, key)) }
  }
  const current = open ? read() : undefined
  useCommandContextReader(current?.keys, open)
  return {
    clearNative: () => {
      nativeSnapshot.current = EMPTY_ACTIONS
    },
    items: current?.items ?? EMPTY_ACTIONS,
    read: (source: readonly MenuContribution[] = actions) => {
      if (native && lazy) nativeSnapshot.current = source
      return read(source).items
    }
  }
}

type CommandContextMenuProps = ContributionProps & {
  children: React.ReactNode
  contentClassName?: string
  disabled?: boolean
  onOpenChange?: (open: boolean) => void
  pendingContributions?: readonly MenuContribution[]
  resolveContributions?: ActionResolver
}

export function CommandContextMenu(props: CommandContextMenuProps): React.ReactNode {
  const preferredMode = useCommandMenuPresentationMode()
  const mode = resolveMenuPresentationMode(props.location, preferredMode ?? 'cherry')

  return <FullCommandContextMenu {...props} mode={mode} />
}

function FullCommandContextMenu({
  location,
  target,
  overlay,
  subscribeContributions,
  getContributionsSnapshot,
  mode,
  children,
  contentClassName,
  disabled,
  onOpenChange,
  renderIcon,
  contributions = EMPTY_ACTIONS,
  pendingContributions,
  resolveContributions
}: CommandContextMenuProps & { mode: MenuPresentationMode }): React.ReactNode {
  const [cherryOpen, setCherryOpen] = useState(false)
  const [resolvedActions, setResolvedActions] = useState<readonly MenuContribution[] | null>(null)
  const requestIdRef = useRef(0)
  const suppressNextOpenRef = useRef(false)
  const cherryOpenRef = useRef(false)
  const beginNativeRequest = useNativeMenuRequest()
  const projected = useMenuContributions(
    {
      location,
      target,
      overlay,
      subscribeContributions,
      getContributionsSnapshot,
      renderIcon
    },
    cherryOpen,
    mode === 'native',
    resolveContributions ? (resolvedActions ?? pendingContributions ?? contributions) : contributions,
    !!resolveContributions
  )
  const [closingItems, setClosingItems] = useState<readonly RenderedItem[]>(EMPTY_ACTIONS)
  const pendingItems = pendingContributions ?? contributions
  const combinedItems = cherryOpen ? projected.items : closingItems

  const closeEmptyLazyOpen = useCallback(() => {
    setCherryOpen(false)
    if (cherryOpenRef.current) {
      cherryOpenRef.current = false
      onOpenChange?.(false)
    }
  }, [onOpenChange])

  const loadActions = useCallback(
    (event: React.MouseEvent): MaybePromise<readonly MenuContribution[]> => {
      if (resolveContributions) {
        return resolveContributions(event)
      }
      return contributions
    },
    [contributions, resolveContributions]
  )

  const handleCherryContextMenu = useCallback(
    (event: React.MouseEvent) => {
      event.stopPropagation()

      if (!resolveContributions) {
        return
      }

      const hasStaticCommandItems = projected.read(EMPTY_ACTIONS).length > 0
      const requestId = requestIdRef.current + 1
      requestIdRef.current = requestId

      let resolved: MaybePromise<readonly MenuContribution[]>
      try {
        resolved = resolveContributions(event)
      } catch (error) {
        logger.warn('Failed to load menu actions', error as Error)
        setResolvedActions(EMPTY_ACTIONS)
        if (!hasStaticCommandItems) {
          suppressNextOpenRef.current = true
          closeEmptyLazyOpen()
        }
        return
      }

      // A synchronous selection must be captured before the browser changes focus.
      if (!(resolved instanceof Promise) && typeof (resolved as PromiseLike<unknown>)?.then !== 'function') {
        const syncItems = resolved as readonly MenuContribution[]
        if (!hasStaticCommandItems && !hasNonSeparatorItems(syncItems)) {
          suppressNextOpenRef.current = true
          setResolvedActions(EMPTY_ACTIONS)
          closeEmptyLazyOpen()
          return
        }
        suppressNextOpenRef.current = false
        setResolvedActions(syncItems)
        return
      }

      const hasPendingRenderable = hasStaticCommandItems || hasNonSeparatorItems(pendingItems)
      suppressNextOpenRef.current = !hasPendingRenderable
      setResolvedActions(pendingItems)
      if (!hasPendingRenderable) {
        closeEmptyLazyOpen()
      }
      void Promise.resolve(resolved)
        .then((items) => {
          if (requestIdRef.current !== requestId) return
          if (!hasStaticCommandItems && !hasNonSeparatorItems(items)) {
            setResolvedActions(EMPTY_ACTIONS)
            closeEmptyLazyOpen()
            return
          }
          setResolvedActions(items)
          if (!cherryOpenRef.current) {
            cherryOpenRef.current = true
            setCherryOpen(true)
            onOpenChange?.(true)
          }
        })
        .catch((error) => {
          logger.warn('Failed to load menu actions', error as Error)
          if (requestIdRef.current === requestId) {
            setResolvedActions(EMPTY_ACTIONS)
            if (!hasStaticCommandItems) {
              closeEmptyLazyOpen()
            }
          }
        })
    },
    [closeEmptyLazyOpen, resolveContributions, projected, onOpenChange, pendingItems]
  )

  const handleCherryOpenChange = useCallback(
    (open: boolean) => {
      if (open && suppressNextOpenRef.current) {
        suppressNextOpenRef.current = false
        setCherryOpen(false)
        return
      }
      suppressNextOpenRef.current = false
      if (!open && cherryOpenRef.current) setClosingItems(projected.items)
      cherryOpenRef.current = open
      setCherryOpen(open)
      onOpenChange?.(open)
      if (!open && resolveContributions) {
        requestIdRef.current += 1
      }
    },
    [resolveContributions, onOpenChange, projected.items]
  )

  const afterFrame = useCloseBeforeAction(handleCherryOpenChange)
  const pendingViewAction = useRef<(() => void) | null>(null)
  // Reopening can interrupt Radix's exit animation before the previous close callback fires.
  useLayoutEffect(() => {
    if (cherryOpen) pendingViewAction.current = null
  }, [cherryOpen])
  const handleCherrySelectItem = (action: () => void) => {
    if (!target?.viewId) return afterFrame(action)
    // The closing focus scope can steal focus from a dialog opened on the next frame.
    pendingViewAction.current = action
    handleCherryOpenChange(false)
  }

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
      const requestId = requestIdRef.current + 1
      requestIdRef.current = requestId
      onOpenChange?.(true)

      let nativeMenuActions: MaybePromise<readonly MenuContribution[]>
      try {
        nativeMenuActions = loadActions(event)
      } catch (error) {
        logger.error('Failed to load menu actions', error as Error)
        nativeMenuActions = EMPTY_ACTIONS
      }

      void Promise.resolve(nativeMenuActions)
        .catch((error) => {
          logger.error('Failed to load menu actions', error as Error)
          return EMPTY_ACTIONS
        })
        .then((loadedActions) => {
          if (requestIdRef.current !== requestId || !request.isCurrent()) {
            return
          }

          const nativeItems = projected.read(loadedActions)
          const nativeModel: NativePopupMenuModel<CommandId> = {
            location,
            items: nativeItems.map(toNativePopupMenuItem)
          }

          if (!nativeModel.items.length) {
            return
          }

          return ipcApi.request('command.show_native_popup_menu', { model: nativeModel, anchor }).then((result) => {
            if (requestIdRef.current !== requestId || !request.isCurrent()) {
              return
            }

            if (result?.type === 'command') {
              request.origin.execute(result.command)
              return
            }

            if (result?.type === 'custom') {
              nativeActions(nativeItems).get(result.id)?.()
            }
          })
        })
        .catch((error) => {
          logger.error('Failed to show native command menu', error as Error)
        })
        .finally(() => {
          if (request.close() && requestIdRef.current === requestId) {
            projected.clearNative()
            onOpenChange?.(false)
          }
        })
    },
    [beginNativeRequest, location, projected, mode, onOpenChange, loadActions]
  )

  if (disabled) {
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
            const action = pendingViewAction.current
            pendingViewAction.current = null
            if (action) window.requestAnimationFrame(action)
            setClosingItems(EMPTY_ACTIONS)
            if (resolveContributions) {
              setResolvedActions(null)
            }
            // 菜单卸载时 Radix 会把焦点还原到打开前的元素（右键聚焦的行），
            // 打掉刚挂载的 rename 输入框。仅当关闭瞬间焦点已被菜单外元素持有时拦截。
            const active = document.activeElement
            if (active && active !== document.body && !(e.target as HTMLElement).contains(active)) {
              e.preventDefault()
            }
          }}>
          {combinedItems.map((item, index) => (
            <ContextItemView
              key={item.type === 'separator' ? index : item.id}
              item={item}
              onSelectItem={handleCherrySelectItem}
            />
          ))}
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

function DropdownItemView({
  item,
  onSelectImmediate,
  onSelectItem
}: {
  item: RenderedItem
  onSelectImmediate?: (action: () => void) => void
  onSelectItem?: (action: () => void) => void
}): React.ReactNode {
  if (item.type === 'separator') {
    return <DropdownMenuSeparator />
  }

  const { isDisabled, tooltipContent, props } = getMenuItemProps(item)
  if (item.type === 'submenu') {
    const submenu = (
      <DropdownMenuSub open={isDisabled ? false : undefined}>
        <DropdownMenuSubTrigger {...props} onClick={isDisabled ? (event) => event.preventDefault() : undefined}>
          <ContextMenuItemContent icon={item.icon}>{item.label}</ContextMenuItemContent>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <ScrollArea
            contentProps={{ className: 'pr-1' }}
            viewportProps={{ className: 'overflow-x-hidden' }}
            className="-mr-1 max-h-72">
            {item.children.map((child, index) => (
              <DropdownItemView
                key={`${child.type}-${index}`}
                item={child}
                onSelectItem={onSelectItem}
                onSelectImmediate={onSelectImmediate}
              />
            ))}
          </ScrollArea>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    )

    return <MenuItemTooltip content={tooltipContent}>{submenu}</MenuItemTooltip>
  }

  const select = () => item.run(item.executeImmediately ? onSelectImmediate : onSelectItem)
  if (item.checked !== undefined) {
    return (
      <MenuItemTooltip content={tooltipContent}>
        <DropdownMenuCheckboxItem
          checked={item.checked}
          {...props}
          onSelect={isDisabled ? preventSelection : undefined}
          onCheckedChange={isDisabled ? undefined : select}>
          <ContextMenuItemContent icon={item.icon} badge={item.badge} shortcut={item.shortcutLabel || undefined}>
            {item.label}
          </ContextMenuItemContent>
        </DropdownMenuCheckboxItem>
      </MenuItemTooltip>
    )
  }
  const menuItem = (
    <DropdownMenuItem
      {...props}
      variant={item.destructive ? 'destructive' : 'default'}
      onSelect={isDisabled ? preventSelection : select}>
      <ContextMenuItemContent icon={item.icon} badge={item.badge} shortcut={item.shortcutLabel || undefined}>
        {item.label}
      </ContextMenuItemContent>
    </DropdownMenuItem>
  )

  return <MenuItemTooltip content={tooltipContent}>{menuItem}</MenuItemTooltip>
}

/**
 * Click-triggered sibling of {@link CommandContextMenu}. Renders the same item
 * model through Radix DropdownMenu in cherry mode, and (when location resolves
 * to native) anchors a native OS popup at the trigger's bounding rect. Use this
 * for "more" buttons so they share the same menu pipeline as right-click.
 */
type CommandPopupMenuProps = ContributionProps & {
  children: React.ReactNode
  align?: 'start' | 'center' | 'end'
  side?: 'top' | 'right' | 'bottom' | 'left'
  sideOffset?: number
  contentClassName?: string
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  disabled?: boolean
  resolveContributions?: () => readonly MenuContribution[]
  presentationMode?: MenuPresentationMode
  deferActionsUntilClosed?: boolean
}

export function CommandPopupMenu(props: CommandPopupMenuProps): React.ReactNode {
  const preferredMode = useCommandMenuPresentationMode()
  const mode = resolveMenuPresentationMode(props.location, props.presentationMode ?? preferredMode ?? 'cherry')

  return <FullCommandPopupMenu {...props} mode={mode} />
}

function FullCommandPopupMenu({
  location,
  target,
  overlay,
  subscribeContributions,
  getContributionsSnapshot,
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
  contributions = EMPTY_ACTIONS,
  resolveContributions,
  deferActionsUntilClosed = false
}: CommandPopupMenuProps & { mode: MenuPresentationMode }): React.ReactNode {
  const beginNativeRequest = useNativeMenuRequest()
  const [internalOpen, setInternalOpen] = useState(defaultOpen ?? false)
  const currentOpen = open ?? internalOpen
  const actions = mode === 'cherry' && currentOpen && resolveContributions ? resolveContributions() : contributions
  const projected = useMenuContributions(
    { location, target, overlay, subscribeContributions, getContributionsSnapshot, renderIcon },
    mode === 'cherry' && currentOpen,
    mode === 'native',
    actions,
    !!resolveContributions
  )
  const [closingItems, setClosingItems] = useState<readonly RenderedItem[]>(EMPTY_ACTIONS)
  const lastOpenItems = useRef<readonly RenderedItem[]>(EMPTY_ACTIONS)
  useLayoutEffect(() => {
    if (currentOpen) lastOpenItems.current = projected.items
  }, [currentOpen, projected.items])
  const [wasOpen, setWasOpen] = useState(currentOpen)
  const pendingCherryActionRef = useRef<(() => void) | null>(null)
  const suppressCloseAutoFocusRef = useRef(false)
  useLayoutEffect(() => {
    if (!currentOpen) return
    pendingCherryActionRef.current = null
    suppressCloseAutoFocusRef.current = false
  }, [currentOpen])
  const combinedItems = currentOpen ? projected.items : closingItems
  const hasRenderableCombined = combinedItems.length > 0
  const effectiveOpen = currentOpen && hasRenderableCombined

  if (currentOpen !== wasOpen) {
    setWasOpen(currentOpen)
    if (!currentOpen) setClosingItems(lastOpenItems.current)
  }

  const handleNativeClick = useCallback(
    async (event: React.MouseEvent) => {
      if (mode !== 'native') return
      const activeCombinedItems = projected.read(resolveContributions?.() ?? contributions)
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
      const anchor = { x: Math.round(rect.left), y: Math.round(rect.bottom) }
      const nativeItems = activeCombinedItems.map(toNativePopupMenuItem)
      if (!nativeItems.length) {
        projected.clearNative()
        return
      }
      const model: NativePopupMenuModel<CommandId> = { location, items: nativeItems }
      const request = beginNativeRequest(event.target)
      onOpenChange?.(true)
      try {
        const result = await ipcApi.request('command.show_native_popup_menu', { model, anchor })
        if (!request.isCurrent()) return
        if (result?.type === 'command') {
          request.origin.execute(result.command)
        } else if (result?.type === 'custom') {
          nativeActions(activeCombinedItems).get(result.id)?.()
        }
      } catch (error) {
        logger.error('Failed to show native command popup menu', error as Error)
      } finally {
        if (request.close()) {
          projected.clearNative()
          onOpenChange?.(false)
        }
      }
    },
    [beginNativeRequest, projected, resolveContributions, contributions, location, mode, onOpenChange]
  )

  const handleCherryOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && resolveContributions) {
        const nextItems = resolveContributions()
        if (projected.read(nextItems).length === 0) {
          if (open === undefined) {
            setInternalOpen(false)
          }
          return
        }
      }
      if (open === undefined) {
        setInternalOpen(nextOpen)
      }
      onOpenChange?.(nextOpen)
    },
    [resolveContributions, onOpenChange, open, projected]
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
  const handleCherryCloseAutoFocus = useCallback((event: Event) => {
    setClosingItems(EMPTY_ACTIONS)
    lastOpenItems.current = EMPTY_ACTIONS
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
  }, [])
  const handleCherrySelectItem = deferActionsUntilClosed
    ? handleCherrySelectItemAfterClose
    : handleCherrySelectItemAfterFrame

  if (disabled) {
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
          {combinedItems.map((item, index) => (
            <DropdownItemView
              key={item.type === 'separator' ? index : item.id}
              item={item}
              onSelectItem={handleCherrySelectItem}
              onSelectImmediate={handleCherrySelectImmediate}
            />
          ))}
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}
