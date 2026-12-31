import { application } from '@application'
import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { discoverLocalPlugins } from '@main/features/plugins'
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
  const reset = windows.onWindowRendererReset(onClose)
  const released = windows.onWindowReleasedToPool(onClose)
  try {
    return await run(senderId, controller.signal)
  } finally {
    destroyed.dispose()
    reset.dispose()
    released.dispose()
  }
}

export const pluginHandlers: IpcHandlersFor<typeof pluginRequestSchemas> = {
  'plugin.host.call': (input, ctx) =>
    withSendingWindow(ctx.senderId, (senderId, signal) =>
      application.get('PluginRegistryService').dispatchHostApi(input, {
        senderId,
        signal,
        sendProgress: (callId, progress) =>
          application.get('IpcApiService').send(senderId, 'plugin.host.progress', { callId, progress })
      })
    ),
  'plugin.host.cancel': async ({ callId }, { senderId }) => ({
    cancelled: senderId !== null && application.get('PluginRegistryService').cancelHostApi(senderId, callId)
  }),
  'plugin.rpc.call': (input, ctx) =>
    withSendingWindow(ctx.senderId, (senderId, signal) =>
      application.get('PluginRegistryService').invokeRpc(input, { senderId, signal })
    ),
  'plugin.rpc.cancel': async ({ callId }, { senderId }) => ({
    cancelled: senderId !== null && application.get('PluginRegistryService').cancelRpc(senderId, callId)
  }),
  'plugin.surface.status': ({ pluginId, generation, locale }, { senderId }) =>
    withSendingWindow(senderId, (_windowId, signal) => {
      const registry = application.get('PluginRegistryService')
      const surfaces = registry.getSurfaces(pluginId, generation)
      if (!surfaces?.declaration.setup) throw new IpcError(PluginErrorCode.UNAVAILABLE)
      return registry.runPluginOperation(pluginId, (ctx) => surfaces.readStatus(locale, ctx.signal), signal)
    }),
  'plugin.surface.topics': ({ pluginId, generation, locale }, { senderId }) =>
    withSendingWindow(senderId, (_windowId, signal) => {
      const registry = application.get('PluginRegistryService')
      const surfaces = registry.getSurfaces(pluginId, generation)
      if (!surfaces) throw new IpcError(PluginErrorCode.UNAVAILABLE)
      return registry.runPluginOperation(pluginId, (ctx) => surfaces.readTopics(locale, ctx.signal), signal)
    }),
  'plugin.surface.read': ({ pluginId, generation, instance, scope, demand }, ctx) =>
    withSendingWindow(ctx.senderId, (windowId, signal) => {
      const registry = application.get('PluginRegistryService')
      const surfaces = registry.getSurfaces(pluginId, generation)
      if (!surfaces) throw new IpcError(PluginErrorCode.UNAVAILABLE)
      return registry.runPluginOperation(
        pluginId,
        (ctx) => surfaces.read({ windowId, instance }, scope, ctx.signal, demand),
        signal
      )
    }),
  'plugin.surface.invoke': ({ pluginId, generation, instance, ...input }, { senderId }) =>
    withSendingWindow(senderId, (windowId, signal) => {
      const registry = application.get('PluginRegistryService')
      const surfaces = registry.getSurfaces(pluginId, generation)
      if (!surfaces) throw new IpcError(PluginErrorCode.UNAVAILABLE)
      return registry.runPluginOperation(
        pluginId,
        (ctx) => surfaces.invoke({ windowId, instance }, input, ctx.signal),
        signal
      )
    }),
  'plugin.workspace.list': ({ pluginId, generation, cursor }, { senderId }) =>
    withSendingWindow(senderId, (windowId, signal) => {
      const registry = application.get('PluginRegistryService')
      const workspace = registry.getSurfaces(pluginId, generation)?.workspace
      if (!workspace) throw new IpcError(PluginErrorCode.UNAVAILABLE)
      return registry.runPluginOperation(pluginId, (ctx) => workspace.list(windowId, cursor, ctx.signal), signal)
    }),
  'plugin.workspace.resolve': (input, { senderId }) =>
    withSendingWindow(senderId, (windowId, signal) => {
      const registry = application.get('PluginRegistryService')
      const workspace = registry.getSurfaces(input.pluginId, input.generation)?.workspace
      if (!workspace) throw new IpcError(PluginErrorCode.UNAVAILABLE)
      return registry.runPluginOperation(
        input.pluginId,
        (ctx) =>
          workspace.resolve(windowId, input, ctx.signal, (event) =>
            application.get('IpcApiService').send(windowId, 'plugin.workspace.progress', event)
          ),
        signal
      )
    }),
  'plugin.workspace.cancel': async ({ pluginId, generation, operationId }, { senderId }) => {
    if (senderId)
      application
        .get('PluginRegistryService')
        .getSurfaces(pluginId, generation)
        ?.workspace?.cancel(senderId, operationId)
  },
  'plugin.page.open': (input, { senderId }) =>
    withSendingWindow(senderId, (windowId, signal) =>
      application.get('PluginPageService').open(windowId, input, signal)
    ),
  'plugin.page.decide': (input, { senderId }) =>
    withSendingWindow(senderId, (windowId, signal) =>
      application.get('PluginPageService').decide(windowId, input, signal)
    ),
  'plugin.page.complete': (input, { senderId }) =>
    withSendingWindow(senderId, async (windowId) => application.get('PluginPageService').complete(windowId, input)),
  'plugin.page.close': async ({ id }, { senderId }) => {
    if (senderId) application.get('PluginPageService').close(senderId, id)
  },
  'plugin.surface.release': async ({ pluginId, generation, instance }, { senderId }) => {
    if (senderId)
      application
        .get('PluginRegistryService')
        .getSurfaces(pluginId, generation)
        ?.release({ windowId: senderId, instance })
  },
  'plugin.ui_manifest': async ({ pluginId }) => application.get('PluginManagerService').readUiManifest(pluginId),
  'plugin.list': async () => application.get('PluginManagerService').listPlugins(),
  'plugin.catalog': async () => application.get('PluginManagerService').listCatalog(),
  'plugin.get': async ({ pluginId }) => application.get('PluginManagerService').getCatalogItem(pluginId),
  'plugin.access.get': async ({ pluginId }) => application.get('PluginManagerService').getBuiltinAccess(pluginId),
  'plugin.access.patch': async ({ pluginId, change }) =>
    application.get('PluginManagerService').patchBuiltinAccess(pluginId, change),
  'plugin.set_enabled': async ({ pluginId, enabled }) =>
    application.get('PluginManagerService').setEnabled(pluginId, enabled),
  'plugin.clear_cache': async ({ pluginId }) => application.get('PluginManagerService').clearCache(pluginId),
  'plugin.clear_data': async ({ pluginId, includeSecrets }) =>
    application.get('PluginManagerService').clearData(pluginId, { includeSecrets }),
  'plugin.official.list': async (browse, ctx) =>
    withSendingWindow(ctx.senderId, (_, signal) =>
      application.get('PluginManagerService').listOfficialPlugins(browse, signal)
    ),
  'plugin.official.preview': async ({ pluginId, version }, ctx) =>
    withSendingWindow(ctx.senderId, async (sender, signal) => {
      const { previewId, displayName, capabilityDigest, hostAccess, denied } = await application
        .get('PluginManagerService')
        .previewOfficialInstall(pluginId, version, sender, { signal })
      return { pluginId, version, previewId, displayName, capabilityDigest, hostAccess, denied }
    }),
  'plugin.official.preview_update': async ({ pluginId, version, base }, ctx) =>
    withSendingWindow(ctx.senderId, async (sender, signal) => {
      const { previewId, displayName, capabilityDigest, hostAccess, denied, update } = await application
        .get('PluginManagerService')
        .previewOfficialInstall(pluginId, version, sender, { signal, base })
      return { pluginId, version, previewId, displayName, capabilityDigest, hostAccess, denied, update }
    }),
  'plugin.official.set_access': (input, ctx) =>
    withSendingWindow(ctx.senderId, (_sender, signal) =>
      application.get('PluginManagerService').setOfficialAccess(input, signal)
    ),
  'plugin.official.retry_update': ({ pluginId, version, base }, ctx) =>
    withSendingWindow(ctx.senderId, (_sender, signal) =>
      application.get('PluginManagerService').retryOfficialUpdate(pluginId, version, base, signal)
    ),
  'plugin.official.confirm_update': async ({ previewId, capabilityDigest, acceptAdditionalAccess }, ctx) =>
    withSendingWindow(ctx.senderId, (sender, signal) =>
      application
        .get('PluginManagerService')
        .confirmOfficialInstall(previewId, sender, capabilityDigest, acceptAdditionalAccess, signal)
    ),
  'plugin.official.confirm': async ({ previewId, capabilityDigest }, ctx) =>
    withSendingWindow(ctx.senderId, (sender, signal) =>
      application
        .get('PluginManagerService')
        .confirmOfficialInstall(previewId, sender, capabilityDigest, undefined, signal)
    ),
  'plugin.official.cancel': async ({ previewId }, ctx) =>
    withSendingWindow(ctx.senderId, async (sender) =>
      application.get('PluginManagerService').cancelOfficialInstall(previewId, sender)
    ),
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
    return application.get('PluginRegistryService').getClearToken(pluginId)
  },
  'plugin.settings.get': async ({ pluginId }) => application.get('PluginRegistryService').getPluginSettings(pluginId),
  'plugin.settings.set': async ({ pluginId, key, value, generation }) => {
    application.get('PluginRegistryService').setPluginSetting(pluginId, key, value, generation)
  },
  'plugin.discover_local': async () => discoverLocalPlugins()
}
