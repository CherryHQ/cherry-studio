import { assertValidPluginId, PLUGIN_ID_PATTERN } from '@cherrystudio/plugin-sdk'
import { defineServerPlugin, type ServerPluginModule } from '@cherrystudio/plugin-sdk/server'
import { builtinAgentPlugins } from '@main/services/plugins/builtinAgentPlugins'
import { createPluginManifestSchema } from '@shared/utils/pluginManifest'

const pluginManifestSchema = createPluginManifestSchema(PLUGIN_ID_PATTERN)

export function parseServerPluginManifest(source: unknown) {
  const manifest = pluginManifestSchema.parse(source)
  assertValidPluginId(manifest.id)
  return manifest
}

const builtins = builtinAgentPlugins.map(({ id }) => defineServerPlugin({ id }))

export function getBuiltinServerPlugins(): readonly ServerPluginModule[] {
  return builtins
}
