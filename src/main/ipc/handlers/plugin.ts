import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const pluginHandlers: IpcHandlersFor<typeof pluginRequestSchemas> = {
  'plugin.rpc.call': async ({ entityScopes, ...input }, ctx) => {
    if (entityScopes !== undefined && !ctx.senderId) {
      throw new IpcError(IpcErrorCode.FORBIDDEN_SENDER, 'Entity scopes require a managed application window')
    }
    return application.get('PluginRegistryService').invokeRpc(input, entityScopes ? { entityScopes } : undefined)
  },
  'plugin.rpc.cancel': async ({ callId }) => ({
    cancelled: application.get('PluginRegistryService').cancelRpc(callId)
  }),
  'plugin.list': async () => application.get('PluginManagerService').listPlugins(),
  'plugin.catalog': async () => application.get('PluginManagerService').listCatalog(),
  'plugin.set_enabled': async ({ pluginId, enabled }) =>
    application.get('PluginManagerService').setEnabled(pluginId, enabled),
  'plugin.retry': async ({ pluginId }) => application.get('PluginManagerService').retryPlugin(pluginId),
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
  'plugin.install.confirm': async ({ previewId, ...options }, ctx) =>
    application.get('PluginManagerService').confirmInstall(previewId, ctx.senderId, options),
  'plugin.grants.set': async ({ pluginId, permissions, networkHosts }) =>
    application.get('PluginManagerService').setGrants(pluginId, { permissions, networkHosts }),
  'plugin.grants.revoke': async ({ pluginId, permissions, networkHosts }) =>
    application.get('PluginManagerService').revokeGrants(pluginId, { permissions, networkHosts }),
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
  'plugin.tls.inspect_ca_file': async ({ filePath }) => {
    try {
      const inspected = application.get('PluginHostService').inspectCustomCaFile(filePath)
      return {
        filePath: inspected.filePath,
        certificates: inspected.certificates.map(({ subject, issuer, validTo, fingerprint256, isCa }) => ({
          subject,
          issuer,
          validTo,
          fingerprint256,
          isCa
        }))
      }
    } catch (err) {
      if (err instanceof PluginError) {
        const ipcCode =
          err.code === PluginErrorCode.INVALID_ARGUMENT || err.code === PluginErrorCode.NOT_FOUND
            ? IpcErrorCode.VALIDATION_FAILED
            : IpcErrorCode.INTERNAL
        throw new IpcError(ipcCode, err.message)
      }
      throw new IpcError(IpcErrorCode.INTERNAL, err instanceof Error ? err.message : String(err))
    }
  }
}
