import type { UiPluginModule } from '@cherrystudio/plugin-sdk/ui'

/**
 * Single allowlisted bootstrap entry for first-party built-in UI plugins.
 * All other files under `src/renderer/**` are prohibited by Oxlint from
 * importing concrete `@cherrystudio/plugin-*` packages.
 */
export function getBuiltinUiPlugins(): readonly UiPluginModule[] {
  return []
}
