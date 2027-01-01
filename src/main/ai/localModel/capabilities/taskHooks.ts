import { application } from '@application'
import type { ModelTask } from '@cherrystudio/provider-registry'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { loggerService } from '@logger'
import type { UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'
import { LOCAL_EMBEDDING_UNIQUE_MODEL_ID } from '@shared/data/presets/localEmbedding'
import type { LocalModelBundleId, LocalModelRemovalBlocker } from '@shared/data/presets/localModel'
import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

interface TaskHooks {
  /** Keeps a model that something depends on. `blocker` names what that is. */
  removalGuard?: { blocker: LocalModelRemovalBlocker; acquire: () => (() => void) | undefined }
  terminateRuntimeThen: <T>(after: () => Promise<T>) => Promise<T>
  afterRemove?: () => Promise<void>
}

const logger = loggerService.withContext('localModelTaskHooks')

const TASK_HOOKS: Record<ModelTask, (modelId: LocalModelBundleId) => TaskHooks> = {
  embedding: (modelId) => ({
    removalGuard: {
      blocker: 'knowledge_base',
      acquire: () => knowledgeBaseService.acquireEmbeddingModelRemovalGuard(LOCAL_EMBEDDING_UNIQUE_MODEL_ID)
    },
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
    removalGuard: {
      blocker: 'recognition',
      acquire: () => application.get('AsrInferenceService').acquireRemovalGuard(modelId)
    },
    terminateRuntimeThen: (after) => application.get('AsrInferenceService').removeModelThen(modelId, after)
  }),
  llm: (modelId) => ({
    removalGuard: {
      blocker: 'chat',
      acquire: () => application.get('LlmInferenceService').acquireRemovalGuard(modelId)
    },
    terminateRuntimeThen: (after) => application.get('LlmInferenceService').removeModelThen(modelId, after)
  }),
  redaction: (modelId) => ({
    terminateRuntimeThen: (after) => application.get('RedactionInferenceService').removeModelThen(modelId, after),
    afterRemove: demoteRedactionLocalModel
  }),
  translation: (modelId) => ({
    removalGuard: {
      blocker: 'translation',
      acquire: () => application.get('TranslationInferenceService').acquireRemovalGuard(modelId)
    },
    terminateRuntimeThen: (after) => application.get('TranslationInferenceService').removeModelThen(modelId, after)
  }),
  diarization: (modelId) => ({
    removalGuard: {
      blocker: 'interpretation',
      acquire: () => application.get('DiarizationInferenceService').acquireRemovalGuard(modelId)
    },
    terminateRuntimeThen: (after) => application.get('DiarizationInferenceService').removeModelThen(modelId, after)
  })
}

export function taskHooksFor(task: ModelTask, modelId: LocalModelBundleId): TaskHooks {
  return TASK_HOOKS[task](modelId)
}

async function demoteRedactionLocalModel(): Promise<void> {
  try {
    const preference = application.get('PreferenceService')
    const current = preference.get('feature.redaction.settings') ?? DEFAULT_REDACTION_SETTINGS
    if (!current.layers.localModel) return
    await preference.set('feature.redaction.settings', {
      ...current,
      layers: { ...current.layers, localModel: false }
    })
  } catch (error) {
    logger.warn('failed to disable local redaction model layer on removal', { error: String(error) })
  }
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
