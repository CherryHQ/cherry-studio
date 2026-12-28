import path from 'node:path'

import { application } from '@application'
import type { ServerPluginContext } from '@cherrystudio/plugin-sdk/server'

// User-owned checkouts predate plugin storage and must survive uninstall.
export function pluginPaths(pluginId: string): ServerPluginContext['paths'] {
  const storage = {
    cache: application.getPath('feature.plugins.cache', pluginId),
    data: application.getPath('feature.plugins.data', pluginId)
  }
  if (pluginId === 'cherry.git') {
    return {
      ...storage,
      userAssets: application.getPath('feature.plugins.user_assets.worktrees'),
      repositories: application.getPath('feature.plugins.user_assets.repos'),
      legacyWorktrees: path.join(application.getPath('feature.plugins.data', 'builtin.vcs'), 'worktrees')
    }
  }
  return {
    ...storage,
    userAssets:
      pluginId === 'cherry.github'
        ? application.getPath('feature.plugins.user_assets.repos')
        : application.getPath('feature.plugins.user_assets', pluginId)
  }
}
