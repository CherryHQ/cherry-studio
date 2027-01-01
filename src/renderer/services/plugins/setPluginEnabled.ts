import { ipcApi } from '@renderer/ipc'

import { uiPluginRegistry, type UiPluginRegistry } from './uiPluginRegistry'

/** Turns a plugin on or off in main, then mirrors the result in this window's UI registry. */
export async function setPluginEnabled(
  pluginId: string,
  enabled: boolean,
  registry: UiPluginRegistry = uiPluginRegistry
) {
  const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled })
  if (enabled) registry.enablePlugin(pluginId)
  else registry.disablePlugin(pluginId)
  return updated
}
