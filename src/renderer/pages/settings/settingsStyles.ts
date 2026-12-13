import { workspaceMenuItemClassName, workspaceMenuListClassName } from '@renderer/components/workspaceLayoutStyles'

export const settingsSubmenuScrollClassName = 'min-h-0 w-(--settings-width) shrink-0 border-border border-r-[0.5px]'

export const settingsSubmenuListClassName = `${workspaceMenuListClassName} pt-1.5`

export const settingsSubmenuItemClassName = workspaceMenuItemClassName

export const settingsSubmenuSectionTitleClassName =
  'px-2.5 pt-2 pb-0.5 text-xs leading-5 text-muted-foreground first:pt-0'

export const settingsSubmenuDividerClassName = 'my-0 bg-transparent'

export const settingsSelectContentClassName = 'w-(--radix-select-trigger-width) min-w-0'

export {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsFlatGroupClassName
} from '@renderer/components/settingsLayoutStyles'
