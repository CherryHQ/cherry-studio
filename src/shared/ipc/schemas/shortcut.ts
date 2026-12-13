import type { ShortcutPreferenceKey } from '@shared/types/shortcut'

export type ShortcutRegistrationConflictPayload = {
  key: ShortcutPreferenceKey
  accelerator?: string
  hasConflict: boolean
}

/**
 * Shortcut IPC events. Main reports a global shortcut whose registration was refused by the
 * OS (`hasConflict: true`) or later succeeded again (`false`), to main windows only and
 * only on the transition.
 */
export type ShortcutEventSchemas = {
  'shortcut.registration_conflict': ShortcutRegistrationConflictPayload
}
