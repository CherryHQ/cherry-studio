import { application } from '@application'
import { discoverLocalPlugins } from '@main/features/plugins'
import type { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const pluginHandlers: IpcHandlersFor<typeof pluginRequestSchemas> = {
  'plugin.rpc.call': async (input) => application.get('PluginRegistryService').invokeRpc(input),
  'plugin.rpc.cancel': async ({ callId }) => ({
    cancelled: application.get('PluginRegistryService').cancelRpc(callId)
  }),
  'plugin.list': async () => application.get('PluginManagerService').listPlugins(),
  'plugin.catalog': async () => application.get('PluginManagerService').listCatalog(),
  'plugin.get': async ({ pluginId }) => application.get('PluginManagerService').getCatalogItem(pluginId),
  'plugin.set_enabled': async ({ pluginId, enabled }) =>
    application.get('PluginManagerService').setEnabled(pluginId, enabled),
  'plugin.clear_cache': async ({ pluginId }) => {
    application.get('PluginManagerService').clearCache(pluginId)
  },
  'plugin.clear_data': async ({ pluginId, includeSecrets }) => {
    await application.get('PluginManagerService').clearData(pluginId, { includeSecrets })
  },
  'plugin.install.preview': async (input, ctx) =>
    application.get('PluginManagerService').previewInstall(input, ctx.senderId),
  'plugin.install.preview_archive': async ({ buffer, fileName }, ctx) =>
    application.get('PluginManagerService').previewInstallArchiveBuffer(buffer, fileName, ctx.senderId),
  'plugin.install.confirm': async ({ previewId, requireSkills }, ctx) =>
    application
      .get('PluginManagerService')
      .confirmInstall(previewId, ctx.senderId, requireSkills ? { minProjectedSkills: 1 } : undefined),
  'plugin.install.cancel': async ({ previewId }, ctx) => {
    await application.get('PluginManagerService').cancelInstall(previewId, ctx.senderId)
  },
  'plugin.uninstall': async ({ pluginId }) => {
    await application.get('PluginManagerService').uninstall(pluginId)
  },
  'plugin.settings.get': async ({ pluginId }) => application.get('PluginRegistryService').getPluginSettings(pluginId),
  'plugin.settings.set': async ({ pluginId, key, value, generation }) => {
    application.get('PluginRegistryService').setPluginSetting(pluginId, key, value, generation)
  },
  'plugin.discover_local': async () => discoverLocalPlugins()
}
