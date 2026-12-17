import { application } from '@application'
import { discoverLocalPlugins } from '@main/features/plugins'
import { hostApiIpcDispatcher } from '@main/services/plugins/host/hostApi'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'
import type { IpcHandlersFor, WindowId } from '@shared/ipc/types'

async function withSendingWindow<T>(
  senderId: WindowId | null,
  run: (senderId: WindowId, signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (!senderId) throw new IpcError(IpcErrorCode.FORBIDDEN_SENDER)
  const windows = application.get('WindowManager')
  if (windows.getWindow(senderId)?.isDestroyed() !== false) throw new IpcError(IpcErrorCode.FORBIDDEN_SENDER)
  const controller = new AbortController()
  const onClose = ({ id }: { id: WindowId }) => {
    if (id === senderId) controller.abort()
  }
  const destroyed = windows.onWindowDestroyed(onClose)
  const released = windows.onWindowReleasedToPool(onClose)
  try {
    return await run(senderId, controller.signal)
  } finally {
    destroyed.dispose()
    released.dispose()
  }
}

export const pluginHandlers: IpcHandlersFor<typeof pluginRequestSchemas> = {
  'plugin.atom.read': async ({ pluginId, key }) => application.get('PluginRegistryService').readAtom(pluginId, key),
  'plugin.atom.write': async ({ pluginId, key, value }) =>
    application.get('PluginRegistryService').writeAtom(pluginId, key, value),
  'plugin.host.call': (input, ctx) =>
    withSendingWindow(ctx.senderId, (senderId, signal) =>
      hostApiIpcDispatcher.dispatch(input, {
        senderId,
        signal,
        resolvePluginCaller: (pluginId, generation) =>
          application.get('PluginRegistryService').resolveTrustedPluginCaller(pluginId, generation),
        sendProgress: (callId, progress) =>
          application.get('IpcApiService').send(senderId, 'plugin.host.progress', { callId, progress })
      })
    ),
  'plugin.host.cancel': async ({ callId }, { senderId }) => ({
    cancelled: senderId !== null && hostApiIpcDispatcher.cancel(senderId, callId)
  }),
  'plugin.rpc.call': (input, ctx) =>
    withSendingWindow(ctx.senderId, (senderId, signal) =>
      application.get('PluginRegistryService').invokeRpc(input, { senderId, signal })
    ),
  'plugin.rpc.cancel': async ({ callId }, { senderId }) => ({
    cancelled: senderId !== null && application.get('PluginRegistryService').cancelRpc(senderId, callId)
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
  'plugin.install.confirm': async ({ previewId, requireSkills }, ctx) =>
    application
      .get('PluginManagerService')
      .confirmInstall(previewId, ctx.senderId, requireSkills ? { minProjectedSkills: 1 } : undefined),
  'plugin.install.cancel': async ({ previewId }, ctx) => {
    await application.get('PluginManagerService').cancelInstall(previewId, ctx.senderId)
  },
  'plugin.uninstall': async ({ pluginId, cleanupOnly }) => {
    await application.get('PluginManagerService').uninstall(pluginId, { cleanupOnly })
  },
  'plugin.settings.get': async ({ pluginId }) => application.get('PluginRegistryService').getPluginSettings(pluginId),
  'plugin.settings.set': async ({ pluginId, key, value, generation }) => {
    application.get('PluginRegistryService').setPluginSetting(pluginId, key, value, generation)
  },
  'plugin.discover_local': async () => discoverLocalPlugins()
}
