import type { ServerPluginModule } from '@cherrystudio/plugin-sdk/server'

/**
 * Single allowlisted bootstrap entry for first-party built-in server plugins.
 * All other files under `src/main/**` are prohibited by Oxlint from importing
 * concrete `@cherrystudio/plugin-*` packages.
 */
export function getBuiltinServerPlugins(): readonly ServerPluginModule[] {
  return []
}
