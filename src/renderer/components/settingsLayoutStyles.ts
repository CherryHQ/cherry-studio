import { workspaceMenuItemClassName, workspaceMenuListClassName } from './workspaceLayoutStyles'

export const settingsSubmenuHeaderClassName = 'flex h-12 shrink-0 items-center border-b border-border-subtle'

export const settingsSubmenuScrollClassName = 'min-h-0 w-(--settings-width) shrink-0 border-border border-r-[0.5px]'

export const settingsSubmenuListClassName = `${workspaceMenuListClassName} pt-1.5`

export const settingsSubmenuItemClassName = workspaceMenuItemClassName

export const settingsSubmenuItemLabelClassName = 'group-data-[active=true]:font-medium'

export const settingsSubmenuSectionTitleClassName =
  'px-2.5 pt-2 pb-0.5 text-xs leading-5 text-muted-foreground first:pt-0'

export const settingsSubmenuDividerClassName = 'my-0 bg-transparent'

export const settingsSelectContentClassName = 'w-(--radix-select-trigger-width) min-w-0'

export const settingsFlatGroupClassName = 'mt-9 border-t-0 px-4 pt-0'
export const settingsFlatDividerClassName = 'my-2 bg-border/70'
export const settingsFlatFieldClassName = 'w-56 max-w-full min-w-0'

export const settingsControlClasses = {
  compact: 'w-32 max-w-full shrink-0',
  field: 'w-full @lg/settings:w-60 max-w-full shrink-0',
  inlineText: `${settingsFlatFieldClassName} shrink-0 @xl/settings:w-80`,
  model: 'w-full @xl/settings:w-80 max-w-full shrink-0',
  select: 'w-auto max-w-full @xl/settings:max-w-80 min-w-0 shrink-0',
  text: 'w-full @xl/settings:w-80 max-w-full min-w-0 shrink-0'
} as const
