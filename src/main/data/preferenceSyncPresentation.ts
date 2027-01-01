import * as z from 'zod'

import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import { SIDEBAR_FAVORITES } from '@shared/data/preference/preferenceTypes'
import { PORTABLE_COMPOSER_SHORTCUTS } from '@shared/utils/composerShortcuts'

const themeName = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/i)
const fontFamily = z
  .string()
  .max(96)
  .regex(/^(?:[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*)?$/u)
const appOrder = z
  .array(z.enum(SIDEBAR_FAVORITES))
  .max(SIDEBAR_FAVORITES.length)
  .refine((ids) => new Set(ids).size === ids.length)

export const presentationPreferenceSchemas = [
  z.object({ key: z.literal('chat.code.editor.theme_dark'), value: themeName }),
  z.object({ key: z.literal('chat.code.editor.theme_light'), value: themeName }),
  z.object({ key: z.literal('chat.code.viewer.theme_dark'), value: themeName }),
  z.object({ key: z.literal('chat.code.viewer.theme_light'), value: themeName }),
  z.object({ key: z.literal('ui.theme_user.font_family'), value: fontFamily }),
  z.object({ key: z.literal('ui.theme_user.code_font_family'), value: fontFamily }),
  z.object({ key: z.literal('ui.launchpad.app_order'), value: appOrder })
] as const

export const composerPreferenceKeys = [
  'chat.input.send_message_shortcut',
  'chat.input.newline_shortcut',
  'chat.input.steer_shortcut'
] as const
type ComposerPreferenceKey = (typeof composerPreferenceKeys)[number]
export const composerPreferenceDefaults = {
  'chat.input.send_message_shortcut': DefaultPreferences.default['chat.input.send_message_shortcut'],
  'chat.input.newline_shortcut': DefaultPreferences.default['chat.input.newline_shortcut'],
  'chat.input.steer_shortcut': DefaultPreferences.default['chat.input.steer_shortcut']
}
export const composerSyncKey = z.literal('chat.input.composer_shortcuts')

export function isComposerPreferenceKey(key: string): key is ComposerPreferenceKey {
  return Object.hasOwn(composerPreferenceDefaults, key)
}

type PortableBinding = (typeof PORTABLE_COMPOSER_SHORTCUTS)[number]
const portableShortcut = z.custom<PortableBinding>(
  (value) =>
    Array.isArray(value) &&
    PORTABLE_COMPOSER_SHORTCUTS.some(
      (binding) => value.length === binding.length && binding.every((token, index) => token === value[index])
    )
)
export const syncComposerShortcuts = z.strictObject({
  key: composerSyncKey,
  value: z
    .strictObject({
      'chat.input.send_message_shortcut': portableShortcut,
      'chat.input.newline_shortcut': portableShortcut.nullable(),
      'chat.input.steer_shortcut': portableShortcut.nullable()
    })
    .refine((value) => {
      const explicit = Object.values(value).flatMap((binding) => (binding ? [binding.join('+')] : []))
      return new Set(explicit).size === explicit.length
    })
})
export type SyncComposerShortcuts = z.infer<typeof syncComposerShortcuts>
