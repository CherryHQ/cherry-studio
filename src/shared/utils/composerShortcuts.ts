import type { ShortcutBinding } from '@shared/utils/shortcut'

export const PORTABLE_COMPOSER_SHORTCUTS = [
  ['Enter'],
  ['Shift', 'Enter'],
  ['CommandOrControl', 'Enter'],
  ['Alt', 'Enter']
] as const satisfies readonly ShortcutBinding[]
