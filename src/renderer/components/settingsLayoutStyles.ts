export const settingsFlatGroupClassName = 'mt-12 border-t-0 px-4 pt-0'
export const settingsFlatDividerClassName = 'my-2 bg-border/70'
export const settingsFlatFieldClassName = 'w-56 max-w-full min-w-0'
export const settingsSelectContentClassName = 'w-(--radix-select-trigger-width) min-w-0'

export const settingsControlClasses = {
  compact: 'w-32 max-w-full shrink-0',
  field: 'w-full @lg/settings:w-60 max-w-full shrink-0',
  inlineText: `${settingsFlatFieldClassName} shrink-0 @xl/settings:w-80`,
  model: 'w-full @xl/settings:w-80 max-w-full shrink-0',
  select: 'w-auto max-w-full @xl/settings:max-w-80 min-w-0 shrink-0',
  text: 'w-full @xl/settings:w-80 max-w-full min-w-0 shrink-0'
} as const
