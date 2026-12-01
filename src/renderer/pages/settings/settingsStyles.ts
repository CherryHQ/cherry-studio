export const settingsSubmenuScrollClassName =
  'h-[calc(100vh-var(--navbar-height))] w-(--settings-width) border-border border-r-[0.5px]'

// The list's top padding keeps the first item's halo inside the scroll clip; the scroll area's margin cancels it.
export const settingsSubmenuScrollAreaClassName = '-mt-[3px] min-h-0 flex-1'

export const settingsSubmenuListClassName = 'flex flex-col gap-0.5 px-2.5 pt-[3px] pb-2.5 [box-sizing:border-box]'

export const settingsSubmenuItemClassName =
  'h-8 rounded-[10px] border-transparent px-2.5 font-normal text-foreground text-sm hover:!bg-muted data-[active=true]:!border-transparent data-[active=true]:!bg-muted data-[active=true]:!font-medium data-[active=true]:!text-foreground [&_svg]:size-4 [&_svg]:text-foreground'

export const settingsSubmenuItemLabelClassName = 'group-data-[active=true]:font-medium'

export const settingsSubmenuSectionTitleClassName =
  'px-2.5 pt-2 pb-0.5 font-normal text-foreground-tertiary text-xs first:pt-0'

export const settingsSubmenuDividerClassName = 'my-0 bg-transparent'

export const settingsContentScrollClassName = 'flex-1 min-h-0 min-w-0 overflow-x-hidden'

export const settingsContentHeaderClassName = 'mb-5'

export const settingsControlClasses = {
  field: 'w-60 max-w-full shrink-0',
  model: 'w-80 max-w-full shrink-0',
  text: 'w-80 max-w-full min-w-0 shrink-0'
} as const

export const settingsContentHeaderTitleClassName = 'font-semibold text-foreground text-[15px]'
