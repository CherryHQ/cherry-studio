export const settingsSubmenuHeaderClassName = 'flex h-12 shrink-0 items-center border-b border-border-subtle'

export const settingsSubmenuScrollClassName =
  'h-[calc(100vh-var(--navbar-height))] w-(--settings-width) border-border border-r-[0.5px]'

export const settingsSubmenuListClassName = 'flex flex-col gap-0.5 px-2.5 pt-2 pb-2.5 [box-sizing:border-box]'

export const settingsSubmenuItemClassName =
  'h-8 rounded-[10px] border-transparent px-2.5 font-normal text-foreground text-sm hover:!bg-muted data-[active=true]:!border-transparent data-[active=true]:!bg-muted data-[active=true]:!font-medium data-[active=true]:!text-foreground [&_svg]:size-4 [&_svg]:text-foreground'

export const settingsSubmenuItemLabelClassName = 'group-data-[active=true]:font-medium'

export const settingsSubmenuSectionTitleClassName =
  'px-2.5 pt-2 pb-0.5 font-normal text-foreground-tertiary text-xs first:pt-0'

export const settingsSubmenuDividerClassName = 'my-0 bg-transparent'

export const settingsSelectContentClassName = 'w-(--radix-select-trigger-width) min-w-0'

export const settingsFlatGroupClassName = 'mt-12 border-t-0 px-4 pt-0'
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
