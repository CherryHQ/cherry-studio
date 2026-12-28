import { settingsControlClasses, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

export const dataSettingsFirstGroupClassName = cn(settingsFlatGroupClassName, 'mt-6')
export const dataSettingsInputClassName = cn(settingsControlClasses.text, 'ml-auto h-8 text-left')
export const dataSettingsActionsClassName = 'ml-auto max-w-full flex-wrap items-center justify-end gap-2'
export const dataSettingsFieldActionsClassName = cn(
  settingsControlClasses.text,
  dataSettingsActionsClassName,
  'flex-nowrap'
)
export const dataSettingsInlineInputClassName = 'h-8 min-w-0 flex-1 basis-32 text-left'
export const dataSettingsSelectContentClassName =
  'w-(--radix-select-trigger-width) min-w-0 wrap-anywhere [&>[data-radix-select-viewport]]:min-w-0'
