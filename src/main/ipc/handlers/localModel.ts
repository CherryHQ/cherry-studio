import { shell } from 'electron'

import { application } from '@application'
import { getLocalChatSettings, resolveDownloadSourcePreference, setLocalChatSettings } from '@main/ai/localModel'
import { regionService } from '@main/services/RegionService'
import type { localModelRequestSchemas } from '@shared/ipc/schemas/localModel'
import type { IpcHandlersFor } from '@shared/ipc/types'

/** Thin IPC adapters; bundle lifecycle and shared-artifact cleanup stay in the domain service. */
export const localModelHandlers: IpcHandlersFor<typeof localModelRequestSchemas> = {
  'local_model.load': async ({ id }) => application.get('LlmInferenceService').load(id),
  'local_model.unload': async ({ id }) => application.get('LlmInferenceService').unload(id),
  'local_model.cancel_load': async ({ id }) => application.get('LlmInferenceService').cancelLoad(id),
  'local_model.get_loaded_models': async () => application.get('LlmInferenceService').residency(),
  'local_model.update_runtime': async ({ id }) =>
    application
      .get('LocalModelService')
      .download(id, () => resolveDownloadSourcePreference(regionService), { runtimeOnly: true }),
  'local_model.update_shared_runtime': async ({ id }) =>
    application.get('LocalModelService').updateSharedRuntime(id, () => resolveDownloadSourcePreference(regionService)),
  'local_model.open_folder': async ({ id }, { senderId }) => {
    if (!senderId) throw new Error('Local model folders can only be opened from a managed window')
    const target = application.get('LocalModelService').resolveModelOpenTarget(id)
    if (!target) throw new Error(`Local model is not installed: ${id}`)
    if (target.kind === 'file') {
      shell.showItemInFolder(target.path)
      return
    }
    const errorMessage = await shell.openPath(target.path)
    if (errorMessage) throw new Error(`Failed to open local model folder: ${errorMessage}`)
  },
  'local_model.open_runtime_folder': async ({ id }, { senderId }) => {
    if (!senderId) throw new Error('Runtime folders can only be opened from a managed window')
    const dir = application.get('LocalModelService').resolveRuntimeOpenDir(id)
    if (!dir) throw new Error(`Runtime is not installed: ${id}`)
    const errorMessage = await shell.openPath(dir)
    if (errorMessage) throw new Error(`Failed to open runtime folder: ${errorMessage}`)
  },
  'local_model.get_storage_info': async () => application.get('LocalModelService').getStorageInfo(),
  'local_model.open_models_dir': async (_input, { senderId }) => {
    if (!senderId) throw new Error('Local model folders can only be opened from a managed window')
    const dir = await application.get('LocalModelService').ensureModelsRootDir()
    const errorMessage = await shell.openPath(dir)
    if (errorMessage) throw new Error(`Failed to open local models directory: ${errorMessage}`)
  },
  'local_model.clean_cache': async () => application.get('LocalModelService').cleanCache(),
  'local_model.import_runtime': async ({ id, sourcePath }) =>
    application.get('LocalModelService').importRuntime(id, sourcePath),
  'local_model.get_chat_settings': async ({ id }) => {
    const result = getLocalChatSettings(id)
    const effectiveContextSize = application
      .get('LlmInferenceService')
      .getEffectiveContextSize(id, result.settings.contextSize)
    return effectiveContextSize !== undefined ? { ...result, effectiveContextSize } : result
  },
  'local_model.set_chat_settings': async ({ id, settings }) => {
    await setLocalChatSettings(id, settings)
    if (settings.contextSize !== undefined || settings.memoryMode !== undefined) {
      await application.get('LlmInferenceService').releaseStaleModel(id)
    }
  },
  'local_model.get_monitor': async () => ({
    ...(await application.get('LocalModelService').sampleHardware()),
    recent: application.get('LlmInferenceService').recent
  }),
  'local_model.get_runtime_info': async () => ({
    ...application.get('LocalModelService').getRuntimeInfo(),
    activeChat: application.get('LlmInferenceService').getObservedRuntime()
  }),
  'local_model.list': () => application.get('LocalModelService').listModels(),
  'local_model.get_status': async ({ id }) => application.get('LocalModelService').refreshStatus(id),
  'local_model.download': async ({ id, ...options }) => ({
    result: await application
      .get('LocalModelService')
      .download(id, () => resolveDownloadSourcePreference(regionService), options)
  }),
  'local_model.cancel': async ({ id }) => application.get('LocalModelService').cancel(id),
  'local_model.remove': async ({ id }) => application.get('LocalModelService').remove(id)
}
