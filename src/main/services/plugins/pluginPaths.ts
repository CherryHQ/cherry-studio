import { application } from '@application'
import type { ServerPluginContext } from '@cherrystudio/plugin-sdk/server'

// User-owned checkouts predate plugin storage and must survive uninstall.
function userAssets(pluginId: string) {
  if (pluginId === 'builtin.vcs') return application.getPath('feature.plugins.user_assets.worktrees')
  if (pluginId === 'cherry.github') return application.getPath('feature.plugins.user_assets.repos')
  return application.getPath('feature.plugins.user_assets', pluginId)
}

export function pluginPaths(pluginId: string): ServerPluginContext['paths'] {
  return {
    cache: application.getPath('feature.plugins.cache', pluginId),
    data: application.getPath('feature.plugins.data', pluginId),
    userAssets: userAssets(pluginId)
  }
}
