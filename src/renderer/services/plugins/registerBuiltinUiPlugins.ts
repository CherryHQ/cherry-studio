import { githubUiPlugin } from '@cherrystudio/plugin-github/ui'
import type { UiPluginModule } from '@cherrystudio/plugin-sdk/ui'
import { vcsUiPlugin } from '@cherrystudio/plugin-vcs/ui'

/**
 * Single allowlisted bootstrap entry for first-party built-in UI plugins.
 * All other files under `src/renderer/**` are prohibited by Oxlint from
 * importing concrete `@cherrystudio/plugin-*` packages.
 */
export function getBuiltinUiPlugins(): readonly UiPluginModule[] {
  return githubUiPlugin ? [vcsUiPlugin, githubUiPlugin] : [vcsUiPlugin]
}
