import { application } from '@application'
import { discoverLocalPlugins } from '@main/features/plugins'
import type { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const pluginHandlers: IpcHandlersFor<typeof pluginRequestSchemas> = {
  'plugin.atom.read': async ({ pluginId, key }) => application.get('PluginRegistryService').readAtom(pluginId, key),
  'plugin.atom.write': async ({ pluginId, key, value }) =>
    application.get('PluginRegistryService').writeAtom(pluginId, key, value),
  'plugin.rpc.call': async (input) => application.get('PluginRegistryService').invokeRpc(input),
  'plugin.rpc.cancel': async ({ callId }) => ({
    cancelled: application.get('PluginRegistryService').cancelRpc(callId)
  }),
  'plugin.ui_manifest': async ({ pluginId }) => application.get('PluginManagerService').readUiManifest(pluginId),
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
  'plugin.install.confirm': async ({ previewId }, ctx) =>
    application.get('PluginManagerService').confirmInstall(previewId, ctx.senderId),
  'plugin.install.cancel': async ({ previewId }, ctx) => {
    await application.get('PluginManagerService').cancelInstall(previewId, ctx.senderId)
  },
  'plugin.uninstall': async ({ pluginId }) => {
    await application.get('PluginManagerService').uninstall(pluginId)
  },
  'plugin.settings.get': async ({ pluginId }) => application.get('PluginRegistryService').getPluginSettings(pluginId),
  'plugin.settings.set': async ({ pluginId, key, value }) => {
    application.get('PluginRegistryService').setPluginSetting(pluginId, key, value)
  },
  'plugin.discover_local': async () => discoverLocalPlugins()
}
