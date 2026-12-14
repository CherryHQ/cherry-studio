import type { ReactNode } from 'react'

export type ActionSurface = 'menu' | 'toolbar' | 'shortcut'

export interface ActionAvailability {
  visible: boolean
  enabled: boolean
  reason?: ReactNode
}

export type ActionAvailabilityInput = boolean | Partial<ActionAvailability> | undefined

type ActionAvailabilityResolver<TContext> = (context: TContext) => ActionAvailabilityInput

export type ActionNode<TContext> = ReactNode | ((context: TContext) => ReactNode)

type ActionText<TContext> = string | ((context: TContext) => string)

type ActionSurfaceSpec = ActionSurface | readonly ActionSurface[]

type ActionChildren<TContext> =
  | readonly ActionDescriptor<TContext>[]
  | ((context: TContext) => readonly ActionDescriptor<TContext>[])

interface ActionConfirm<TContext = unknown> {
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

export interface CommandDescriptor<TContext> {
  id: string
  run: (context: TContext) => void | Promise<void>
  availability?: ActionAvailabilityResolver<TContext>
}

export interface ActionDescriptor<TContext> {
  id: string
  commandId?: string
  label: ActionNode<TContext>
  icon?: ActionNode<TContext>
  group?: string
  order?: number
  surface?: ActionSurfaceSpec
  danger?: boolean
  shortcut?: ActionText<TContext>
  children?: ActionChildren<TContext>
  confirm?: ActionConfirm<TContext> | ((context: TContext) => ActionConfirm<TContext> | undefined)
  availability?: ActionAvailabilityResolver<TContext>
}

export interface ResolvedAction<TContext = unknown> {
  id: string
  commandId?: string
  label: ReactNode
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
