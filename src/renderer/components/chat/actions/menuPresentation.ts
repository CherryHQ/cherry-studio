import type { ReactNode } from 'react'

export type ActionSurface = 'menu' | 'toolbar' | 'shortcut'

export interface ActionAvailability {
  visible: boolean
  enabled: boolean
  reason?: ReactNode
}

export type ActionAvailabilityInput = boolean | Partial<ActionAvailability> | undefined

export type ActionAvailabilityResolver<TContext> = (context: TContext) => ActionAvailabilityInput

export type ActionNode<TContext> = ReactNode | ((context: TContext) => ReactNode)

export type ActionText<TContext> = string | ((context: TContext) => string)

export type ActionSurfaceSpec = ActionSurface | readonly ActionSurface[]

export type ActionChildren<TContext> =
  | readonly ActionDescriptor<TContext>[]
  | ((context: TContext) => readonly ActionDescriptor<TContext>[])

export interface ActionConfirm<TContext = unknown> {
  title: ActionNode<TContext>
  description?: ActionNode<TContext>
  content?: ActionNode<TContext>
  confirmText?: ActionText<TContext>
  cancelText?: ActionText<TContext>
  destructive?: boolean
}

export interface ResolvedActionConfirm {
  title: ReactNode
  description?: ReactNode
  content?: ReactNode
  confirmText?: string
  cancelText?: string
  destructive?: boolean
}

export interface ActionDescriptor<TContext> {
  id: string
  commandId?: string
  label: ActionText<TContext>
  icon?: ActionNode<TContext>
  group?: string
  order?: number
  surface?: ActionSurfaceSpec
  danger?: boolean
  shortcut?: ActionText<TContext>
  collapseSingle?: boolean
  children?: ActionChildren<TContext>
  confirm?: ActionConfirm<TContext> | ((context: TContext) => ActionConfirm<TContext> | undefined)
  availability?: ActionAvailabilityResolver<TContext>
}

export interface ResolvedAction<TContext = unknown> {
  id: string
  commandId?: string
  label: string
  icon?: ReactNode
  group?: string
  order?: number
  surface?: ActionSurfaceSpec
  danger: boolean
  shortcut?: string
  confirm?: ResolvedActionConfirm
  availability: ActionAvailability
  children: ResolvedAction<TContext>[]
}

const DEFAULT_AVAILABILITY: ActionAvailability = {
  visible: true,
  enabled: true
}

function normalizeAvailability(input: ActionAvailabilityInput): ActionAvailability {
  if (input === false) return { visible: false, enabled: false }
  if (input === true || input === undefined) return DEFAULT_AVAILABILITY

  const visible = input.visible ?? true
  return {
    visible,
    enabled: visible ? (input.enabled ?? true) : false,
    ...(input.reason && { reason: input.reason })
  }
}

function matchesSurface<TContext>(action: ActionDescriptor<TContext>, surface?: ActionSurface): boolean {
  if (!surface || !action.surface) return true
  return Array.isArray(action.surface) ? action.surface.includes(surface) : action.surface === surface
}

function resolveNode<TContext>(node: ActionNode<TContext>, context: TContext) {
  return typeof node === 'function' ? node(context) : node
}

function resolveText<TContext>(text: string | ((context: TContext) => string), context: TContext): string {
  return typeof text === 'function' ? text(context) : text
}

function resolveConfirm<TContext>(
  confirm: ActionDescriptor<TContext>['confirm'],
  context: TContext
): ResolvedActionConfirm | undefined {
  if (!confirm) return undefined

  const resolved = typeof confirm === 'function' ? confirm(context) : confirm
  if (!resolved) return undefined

  return {
    title: resolveNode(resolved.title, context),
    ...(resolved.description && { description: resolveNode(resolved.description, context) }),
    ...(resolved.content && { content: resolveNode(resolved.content, context) }),
    ...(resolved.confirmText && { confirmText: resolveText(resolved.confirmText, context) }),
    ...(resolved.cancelText && { cancelText: resolveText(resolved.cancelText, context) }),
    ...(resolved.destructive !== undefined && { destructive: resolved.destructive })
  }
}

function sortResolvedActions<TContext>(actions: ResolvedAction<TContext>[]): ResolvedAction<TContext>[] {
  return actions.sort((first, second) => {
    const firstOrder = first.order ?? 0
    const secondOrder = second.order ?? 0
    if (firstOrder !== secondOrder) return firstOrder - secondOrder
    return first.id.localeCompare(second.id)
  })
}

export function projectMenu<C>(
  items: readonly ActionDescriptor<C>[],
  context: C,
  surface?: ActionSurface
): ResolvedAction<C>[] {
  function project(action: ActionDescriptor<C>): ResolvedAction<C>[] {
    if (!matchesSurface(action, surface)) return []
    const availability = normalizeAvailability(action.availability?.(context))
    if (!availability.visible) return []
    const children = typeof action.children === 'function' ? action.children(context) : (action.children ?? [])
    const projected = children.flatMap(project)
    if (action.children && !projected.length) return []
    if (action.collapseSingle && projected.length === 1) {
      return [
        {
          ...projected[0],
          group: action.group ?? projected[0].group,
          order: action.order ?? projected[0].order
        }
      ]
    }
    return [
      {
        id: action.id,
        commandId: action.commandId,
        label: resolveText(action.label, context),
        icon: resolveNode(action.icon, context),
        group: action.group,
        order: action.order,
        surface: action.surface,
        danger: action.danger ?? false,
        shortcut: action.shortcut ? resolveText(action.shortcut, context) : undefined,
        confirm: resolveConfirm(action.confirm, context),
        availability,
        children: sortResolvedActions(projected)
      }
    ]
  }
  return sortResolvedActions(items.flatMap(project))
}

export function findEnabledAction<C>(items: readonly ResolvedAction<C>[], id: unknown): ResolvedAction<C> | undefined {
  for (const item of items) {
    if (!item.availability.visible || !item.availability.enabled) continue
    if (item.children.length) {
      const child = findEnabledAction(item.children, id)
      if (child) return child
    } else if (item.id === id) return item
  }
  return undefined
}

/** Index static presentation rules once. Dynamic children validate their destination in the domain handler. */
export function indexMenuItems<C>(items: readonly ActionDescriptor<C>[]) {
  const entries = new Map<string, ActionDescriptor<C>>()
  function visit(action: ActionDescriptor<C>, parent?: ActionAvailabilityResolver<C>) {
    const availability: ActionAvailabilityResolver<C> = (context) =>
      !normalizeAvailability(parent?.(context)).enabled ? false : action.availability?.(context)
    if (Array.isArray(action.children)) {
      for (const child of action.children) visit(child, availability)
    } else if (action.commandId) entries.set(action.id, { ...action, availability })
  }
  for (const item of items) visit(item)
  const resolve = (id: string, context: C) => {
    const item = entries.get(id)
    if (!item || !normalizeAvailability(item.availability?.(context)).enabled) return
    return item.commandId
  }
  return Object.assign(resolve, { commandIds: [...new Set(Array.from(entries.values(), (item) => item.commandId!))] })
}
