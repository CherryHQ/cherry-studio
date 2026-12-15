import { assertValidPluginId, PLUGIN_ID_PATTERN, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { defineServerPlugin, type ServerPluginModule } from '@cherrystudio/plugin-sdk/server'
import { vcsServerPlugin } from '@cherrystudio/plugin-vcs/server'
import { createPluginManifestSchema } from '@shared/utils/pluginManifest'

const pluginManifestSchema = createPluginManifestSchema(PLUGIN_ID_PATTERN)

export function parseServerPluginManifest(source: unknown) {
  const manifest = pluginManifestSchema.parse(source)
  assertValidPluginId(manifest.id)
  return manifest
}

export function loadServerPluginManifest(source: unknown, setup?: ServerPluginModule['setup']): ServerPluginModule {
  const manifest = parseServerPluginManifest(source)
  if (setup && manifest.execution !== 'trusted-worker') throw new PluginError(PluginErrorCode.PERMISSION_DENIED)
  return defineServerPlugin({
    id: manifest.id,
    execution: manifest.execution,
    setup,
    hooks: manifest.execution === 'trusted-worker' ? manifest.contributes.hooks : undefined
  })
}

/**
 * Single allowlisted bootstrap entry for first-party built-in server plugins.
 * All other files under `src/main/**` are prohibited by Oxlint from importing
 * concrete `@cherrystudio/plugin-*` packages.
 */
export function getBuiltinServerPlugins(): readonly ServerPluginModule[] {
  return [vcsServerPlugin]
}
