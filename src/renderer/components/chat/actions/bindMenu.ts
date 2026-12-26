import type { ReactNode } from 'react'

import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type { MenuId } from '@cherrystudio/protocol/ui/menu'
import type { MenuEntry } from '@renderer/services/command'
import type { ContextValue } from '@shared/types/command'

import { findEnabledAction, type ResolvedAction } from './menuPresentation'
import { useCommandView } from './useCommandView'

interface MenuPresentation {
  target: CommandTarget
  overlay?: Readonly<Record<string, ContextValue>>
  subscribeContributions?: (listener: () => void) => () => void
  getContributionsSnapshot?: () => unknown
  contributions: readonly MenuEntry[]
  renderIcon: (key?: string) => ReactNode
}

export interface MenuCommandBinding extends MenuPresentation {
  command: string
  run: (target: CommandTarget, args?: unknown) => void | Promise<void>
}

/** UI metadata stays in the owning view. Only ids and JSON arguments cross the command boundary. */
export function menuEntries<C>(
  location: MenuId,
  target: CommandTarget,
  read: () => readonly ResolvedAction<C>[],
  overrides?: MenuPresentation,
  overlay?: MenuPresentation['overlay']
): MenuPresentation & { location: MenuId } {
  const icons = new Map<string, ReactNode>()
  const project = (actions: readonly ResolvedAction<C>[]): MenuEntry[] =>
    actions
      .filter((action) => action.availability.visible)
      .map((action) => {
        const { id, availability, icon, group, order } = action
        if (icon) icons.set('host:' + id, icon)
        const common = {
          label: action.label,
          group,
          order,
          enabled: availability.enabled,
          disabledReason: typeof availability.reason === 'string' ? availability.reason : undefined,
          iconKey: icon ? 'host:' + id : undefined
        }
        if (action.children.length)
          return {
            ...common,
            type: 'submenu',
            submenu: `${location}.${id}` as MenuId,
            children: project(action.children)
          }
        return {
          ...common,
          type: 'command',
          command: action.commandId ?? id,
          args: id,
          destructive: action.danger,
          shortcutLabel: action.shortcut,
          executeImmediately: id === 'edit'
        }
      })
  return {
    location,
    target,
    overlay,
    subscribeContributions: overrides?.subscribeContributions,
    getContributionsSnapshot: overrides?.getContributionsSnapshot,
    contributions: [
      {
        type: 'dynamic',
        resolve: () => {
          icons.clear()
          return project(read())
        }
      },
      ...(overrides?.contributions ?? [])
    ],
    renderIcon: (key) => (key ? (icons.get(key) ?? overrides?.renderIcon(key)) : undefined)
  }
}

export interface ActionMenu {
  location: MenuId
  target: CommandTarget
  ids: readonly string[]
  read: () => readonly ResolvedAction[]
  run: (action: ResolvedAction) => void | Promise<unknown>
}

export function actionCommandIds(actions: readonly ResolvedAction[]): string[] {
  return actions.flatMap((action) =>
    action.children.length ? actionCommandIds(action.children) : [action.commandId ?? action.id]
  )
}

export function useActionMenu({ location, target, ids, read, run }: ActionMenu) {
  const origin = useCommandView(target, ids, (command, args) => {
    const action = findEnabledAction(read(), args ?? command)
    if (!action || (action.commandId ?? action.id) !== command) return
    return { confirm: action.confirm, run: () => run(action) }
  })
  return menuEntries(location, origin, read)
}
