import { application } from '@application'
import { getLocalChatSettings, resolveDownloadSourcePreference, setLocalChatSettings } from '@main/ai/localModel'
import { regionService } from '@main/services/RegionService'
import type { localModelRequestSchemas } from '@shared/ipc/schemas/localModel'
import type { IpcHandlersFor } from '@shared/ipc/types'

/** Thin IPC adapters; bundle lifecycle and shared-artifact cleanup stay in the domain service. */
export const localModelHandlers: IpcHandlersFor<typeof localModelRequestSchemas> = {
  'local_model.get_chat_settings': async ({ id }) => {
    const result = getLocalChatSettings(id)
    const effectiveContextSize = application
      .get('LlmInferenceService')
      .getEffectiveContextSize(id, result.settings.contextSize)
    return effectiveContextSize !== undefined ? { ...result, effectiveContextSize } : result
  },
  'local_model.set_chat_settings': async ({ id, settings }) => setLocalChatSettings(id, settings),
  'local_model.get_available_memory': async () => process.availableMemory(),
  'local_model.get_runtime_info': async () => application.get('LocalModelService').getRuntimeInfo(),
  'local_model.list': () => application.get('LocalModelService').listModels(),
  'local_model.get_status': async ({ id }) => application.get('LocalModelService').refreshStatus(id),
  'local_model.download': async ({ id }) => ({
    result: await application
      .get('LocalModelService')
      .download(id, () => resolveDownloadSourcePreference(regionService))
  }),
  'local_model.cancel': async ({ id }) => application.get('LocalModelService').cancel(id),
  'local_model.remove': async ({ id }) => application.get('LocalModelService').remove(id)
}
