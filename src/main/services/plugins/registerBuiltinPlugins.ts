import { application } from '@application'
import { githubServerPlugin } from '@cherrystudio/plugin-github/server'
import { assertValidPluginId, PLUGIN_ID_PATTERN } from '@cherrystudio/plugin-sdk'
import { defineServerPlugin, type ServerPluginModule } from '@cherrystudio/plugin-sdk/server'
import { createVcsServerPlugin } from '@cherrystudio/plugin-vcs/server'
import type { PathKey } from '@main/core/paths/pathRegistry'
import { builtinAgentPlugins } from '@main/services/plugins/builtinAgentPlugins'
import { createPluginManifestSchema } from '@shared/utils/pluginManifest'

const pluginManifestSchema = createPluginManifestSchema(PLUGIN_ID_PATTERN)

export function parseServerPluginManifest(source: unknown) {
  const manifest = pluginManifestSchema.parse(source)
  assertValidPluginId(manifest.id)
  return manifest
}

type BuiltinUserAssetsPathKey = Extract<PathKey, `feature.plugins.user_assets.${string}`>

// Keep existing user checkouts outside disposable plugin data and private plugin storage.
function withAssetDirectory(plugin: ServerPluginModule, pathKey: BuiltinUserAssetsPathKey): ServerPluginModule {
  return defineServerPlugin({
    ...plugin,
    setup(ctx) {
      return plugin.setup?.({
        ...ctx,
        paths: { ...ctx.paths, userAssets: application.getPath(pathKey) }
      })
    }
  })
}
const builtins = [
  ...builtinAgentPlugins.map(({ id }) => defineServerPlugin({ id })),
  withAssetDirectory(
    createVcsServerPlugin({ getReposDir: () => application.getPath('feature.plugins.user_assets.repos') }),
    'feature.plugins.user_assets.worktrees'
  )
]
if (githubServerPlugin) builtins.push(withAssetDirectory(githubServerPlugin, 'feature.plugins.user_assets.repos'))

/**
 * Single allowlisted bootstrap entry for first-party built-in server plugins.
 * All other files under `src/main/**` are prohibited by Oxlint from importing
 * concrete `@cherrystudio/plugin-*` packages.
 */
export function getBuiltinServerPlugins(): readonly ServerPluginModule[] {
  return builtins
}

export function officialServerBinding(id: string, registered: readonly ServerPluginModule[]) {
  if (id !== 'cherry.github') return (mod: ServerPluginModule) => mod
  if (githubServerPlugin && registered.some((mod) => mod.id === githubServerPlugin.id))
    throw new Error('Built-in plugin still registered')
  return (mod: ServerPluginModule) => withAssetDirectory(mod, 'feature.plugins.user_assets.repos')
}
