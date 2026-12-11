import { application } from '@application'
import type { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const pluginHandlers: IpcHandlersFor<typeof pluginRequestSchemas> = {
  'plugin.rpc.call': async (input) => application.get('PluginRegistryService').invokeRpc(input),
  'plugin.rpc.cancel': async ({ callId }) => ({
    cancelled: application.get('PluginRegistryService').cancelRpc(callId)
  }),
  'plugin.list': async () => application.get('PluginRegistryService').listPlugins(),
  'plugin.set_enabled': async ({ pluginId, enabled }) =>
    enabled
      ? application.get('PluginRegistryService').enablePlugin(pluginId)
      : application.get('PluginRegistryService').disablePlugin(pluginId),
  'plugin.clear_cache': async ({ pluginId }) => {
    application.get('PluginRegistryService').clearPluginCache(pluginId)
  },
  'plugin.clear_data': async ({ pluginId, includeSecrets }) => {
    await application.get('PluginRegistryService').clearPluginData(pluginId, { includeSecrets })
  },
  'plugin.settings.get': async ({ pluginId }) => application.get('PluginRegistryService').getPluginSettings(pluginId),
  'plugin.settings.set': async ({ pluginId, key, value }) => {
    application.get('PluginRegistryService').setPluginSetting(pluginId, key, value)
  }
}
