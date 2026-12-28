import { application } from '@application'
import { assertValidPluginId, PLUGIN_ID_PATTERN } from '@cherrystudio/plugin-sdk'
import { defineServerPlugin, type ServerPluginModule } from '@cherrystudio/plugin-sdk/server'
import { createVcsServerPlugin } from '@cherrystudio/plugin-vcs/server'
import { builtinAgentPlugins } from '@main/services/plugins/builtinAgentPlugins'
import { createPluginManifestSchema } from '@shared/utils/pluginManifest'

const pluginManifestSchema = createPluginManifestSchema(PLUGIN_ID_PATTERN)

export function parseServerPluginManifest(source: unknown) {
  const manifest = pluginManifestSchema.parse(source)
  assertValidPluginId(manifest.id)
  return manifest
}

const builtins = [
  ...builtinAgentPlugins.map(({ id }) => defineServerPlugin({ id })),
  createVcsServerPlugin({ getReposDir: () => application.getPath('feature.plugins.user_assets.repos') })
]

/**
 * Single allowlisted bootstrap entry for first-party built-in server plugins.
 * All other files under `src/main/**` are prohibited by Oxlint from importing
 * concrete `@cherrystudio/plugin-*` packages.
 */
export function getBuiltinServerPlugins(): readonly ServerPluginModule[] {
  return builtins
}
