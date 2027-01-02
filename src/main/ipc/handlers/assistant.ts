import { assistantDataService } from '@data/services/AssistantService'
import { assistantAvatarService } from '@main/services/AssistantAvatarService'
import type { assistantRequestSchemas } from '@shared/ipc/schemas/assistant'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const assistantHandlers: IpcHandlersFor<typeof assistantRequestSchemas> = {
  'assistant.generation_sync.review': async ({ assistantId }) =>
    assistantDataService.getGenerationConflict(assistantId),
  'assistant.generation_sync.resolve': async ({ assistantId, version, choice }) =>
    assistantDataService.resolveGenerationConflict(assistantId, version, choice),
  'assistant.sync.review': async ({ assistantId }) => assistantDataService.getAssistantSyncReview(assistantId),
  'assistant.sync.apply': async ({ assistantId, version, changes }) => {
    const { prompt, modelId, modelName } = assistantDataService.applyAssistantSyncReview(assistantId, version, changes)
    return { instructions: prompt, model: modelId, modelName }
  },
  'assistant.set_avatar': (input) => assistantAvatarService.apply(input)
}
