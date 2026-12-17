import { application } from '@application'
import { githubServerPlugin } from '@cherrystudio/plugin-github/server'
import { assertValidPluginId, PLUGIN_ID_PATTERN } from '@cherrystudio/plugin-sdk'
import { defineServerPlugin, type ServerPluginModule } from '@cherrystudio/plugin-sdk/server'
import { vcsServerPlugin } from '@cherrystudio/plugin-vcs/server'
import { createPluginManifestSchema } from '@shared/utils/pluginManifest'

const pluginManifestSchema = createPluginManifestSchema(PLUGIN_ID_PATTERN)

export function parseServerPluginManifest(source: unknown) {
  const manifest = pluginManifestSchema.parse(source)
  assertValidPluginId(manifest.id)
  return manifest
}

// Keep existing user checkouts outside disposable plugin data and private plugin storage.
function withAssetDirectory(plugin: ServerPluginModule, directory: string): ServerPluginModule {
  return defineServerPlugin({
    ...plugin,
    setup(ctx) {
      return plugin.setup?.({
        ...ctx,
        paths: { ...ctx.paths, userAssets: application.getPath('cherry.home', directory) }
      })
    }
  })
}
const builtins = [withAssetDirectory(vcsServerPlugin, 'worktrees'), withAssetDirectory(githubServerPlugin, 'repos')]

/**
 * Single allowlisted bootstrap entry for first-party built-in server plugins.
 * All other files under `src/main/**` are prohibited by Oxlint from importing
 * concrete `@cherrystudio/plugin-*` packages.
 */
export function getBuiltinServerPlugins(): readonly ServerPluginModule[] {
  return builtins
}
