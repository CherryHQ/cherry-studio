export type MenuId =
  | 'app.menu'
  | 'tray.menu'
  | 'command.palette'
  | 'chat.input.toolbar'
  | 'chat.input.tools.context'
  | 'chat.message.context'
  | 'resource.context'
  | `topic.${string}`
  | `agent.session.${string}`
  | `agent.message.${string}`
  | `assistant.group.${string}`
  | `agent.group.${string}`
  | `workspace.group.${string}`
  | `plugin.${string}.${string}`

export type IconToken = 'copy' | 'open' | 'search' | 'settings' | 'folder' | 'edit' | 'plus' | 'check'

export type MenuContributionDescriptor = {
  readonly group?: string
  readonly order?: number
  readonly when?: string
  readonly precondition?: string
  readonly toggled?: string
  readonly disabledReason?: string
  readonly iconKey?: IconToken
} & (
  | { readonly type: 'command'; readonly command: string; readonly label: string; readonly args?: unknown }
  | { readonly type: 'submenu'; readonly submenu: MenuId; readonly label: string; readonly collapseSingle?: boolean }
)

export interface DeclarativeOptionsSchema {
  readonly fields: readonly {
    readonly key: string
    readonly label: string
    readonly type: 'text' | 'boolean' | 'select'
    readonly options?: readonly { readonly label: string; readonly value: string }[]
    readonly required?: boolean
  }[]
}
