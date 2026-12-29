import { application } from '@application'
import type { ModelTask } from '@cherrystudio/provider-registry'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { loggerService } from '@logger'
import type { UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'
import { LOCAL_EMBEDDING_PROVIDER_ID, localEmbeddingPresetForBundleId } from '@shared/data/presets/localEmbedding'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'
import { createUniqueModelId } from '@shared/data/types/model'

interface TaskHooks {
  acquireRemovalGuard?: () => (() => void) | undefined
  terminateRuntimeThen: <T>(after: () => Promise<T>) => Promise<T>
  afterRemove?: () => Promise<void>
}

const logger = loggerService.withContext('localModelTaskHooks')

const TASK_HOOKS: Record<ModelTask, (modelId: LocalModelBundleId) => TaskHooks> = {
  embedding: (modelId) => ({
    acquireRemovalGuard: () =>
      knowledgeBaseService.acquireEmbeddingModelRemovalGuard(
        // The preset's seeded `user_model` id, not the bundle id: the two match today
        // but only the former is what knowledge bases reference.
        localEmbeddingPresetForBundleId(modelId)?.uniqueModelId ??
          createUniqueModelId(LOCAL_EMBEDDING_PROVIDER_ID, modelId)
      ),
    terminateRuntimeThen: (after) => application.get('EmbeddingInferenceService').removeModelThen(modelId, after)
  }),
  ocr: (modelId) => ({
    terminateRuntimeThen: (after) => application.get('OcrInferenceService').removeModelThen(modelId, after),
    afterRemove: demoteOcrDefaults
  }),
  tts: (modelId) => ({
    terminateRuntimeThen: (after) => application.get('TtsInferenceService').removeModelThen(modelId, after)
  }),
  asr: (modelId) => ({
    terminateRuntimeThen: (after) => application.get('AsrInferenceService').removeModelThen(modelId, after)
  }),
  llm: (modelId) => ({
    terminateRuntimeThen: (after) => application.get('LlmInferenceService').removeModelThen(modelId, after)
  })
}

export function taskHooksFor(task: ModelTask, modelId: LocalModelBundleId): TaskHooks {
  return TASK_HOOKS[task](modelId)
}

async function demoteOcrDefaults(): Promise<void> {
  try {
    const preference = application.get('PreferenceService')
    const updates: Partial<UnifiedPreferenceType> = {}
    if (preference.get('feature.file_processing.default_image_to_text') === 'local-paddleocr') {
      updates['feature.file_processing.default_image_to_text'] = null
    }
    if (preference.get('feature.file_processing.default_document_to_markdown') === 'local-document') {
      updates['feature.file_processing.default_document_to_markdown'] = null
    }
    if (Object.keys(updates).length > 0) {
      await preference.setMultiple(updates)
    }
  } catch (error) {
    logger.warn('failed to reset default processors on OCR model removal', { error: String(error) })
  }
}
