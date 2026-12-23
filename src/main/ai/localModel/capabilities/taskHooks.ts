import { application } from '@application'
import type { ModelTask } from '@cherrystudio/provider-registry'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { modelService } from '@data/services/ModelService'
import { loggerService } from '@logger'
import type { UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'
import { LOCAL_EMBEDDING_UNIQUE_MODEL_ID } from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

import type { TaskHooks } from '../installation/BundleInstaller'
import { resolveLocalLlmModel } from './llm/chatSettings'

const logger = loggerService.withContext('localModelTaskHooks')

const TASK_HOOKS: Record<ModelTask, (modelId: LocalModelBundleId) => TaskHooks> = {
  embedding: (modelId) => ({
    acquireRemovalGuard: () => knowledgeBaseService.acquireEmbeddingModelRemovalGuard(LOCAL_EMBEDDING_UNIQUE_MODEL_ID),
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
    terminateRuntimeThen: (after) => application.get('LlmInferenceService').removeModelThen(modelId, after),
    // The seeded model-selector row lists the model only while it can run; dynamic cloud
    // models have no seeded row until installed and are created on demand.
    syncInstallState: async (installed) => {
      try {
        const existing = modelService.getByKey(LOCAL_LLM_PROVIDER_ID, modelId)
        if (existing.isEnabled === installed) return
        modelService.update(LOCAL_LLM_PROVIDER_ID, modelId, { isEnabled: installed })
        notifyDataApiDataChange([{ endpoint: '/models', kind: 'membership' }])
        return
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        if (code !== 'NOT_FOUND') throw error
      }
      if (!installed) return
      const model = resolveLocalLlmModel(modelId)
      if (!model) return
      const [created] = modelService.create([
        {
          dto: {
            providerId: LOCAL_LLM_PROVIDER_ID,
            modelId: model.bundleId,
            name: model.name,
            group: model.group,
            capabilities: [
              MODEL_CAPABILITY.FUNCTION_CALL,
              ...(model.thinkingToggle ? [MODEL_CAPABILITY.REASONING] : []),
              ...(model.inputModalities.includes('image') ? [MODEL_CAPABILITY.IMAGE_RECOGNITION] : []),
              ...(model.inputModalities.includes('audio') ? [MODEL_CAPABILITY.AUDIO_RECOGNITION] : []),
              ...(model.inputModalities.includes('video') ? [MODEL_CAPABILITY.VIDEO_RECOGNITION] : [])
            ],
            inputModalities: [...model.inputModalities],
            outputModalities: ['text'],
            contextWindow: model.contextWindow,
            supportsStreaming: true
          }
        }
      ])
      if (created && !created.isEnabled) {
        modelService.update(LOCAL_LLM_PROVIDER_ID, modelId, { isEnabled: true })
      }
      notifyDataApiDataChange([{ endpoint: '/models', kind: 'membership' }])
    }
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
