import { githubServerPlugin } from '@cherrystudio/plugin-github/server'
import type { ServerPluginModule } from '@cherrystudio/plugin-sdk/server'
import { vcsServerPlugin } from '@cherrystudio/plugin-vcs/server'

/**
 * Single allowlisted bootstrap entry for first-party built-in server plugins.
 * All other files under `src/main/**` are prohibited by Oxlint from importing
 * concrete `@cherrystudio/plugin-*` packages.
 */
export function getBuiltinServerPlugins(): readonly ServerPluginModule[] {
  return [vcsServerPlugin, githubServerPlugin]
}
