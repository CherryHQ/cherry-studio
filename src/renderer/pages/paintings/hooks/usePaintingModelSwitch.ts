import { useCallback } from 'react'

import { loggerService } from '@logger'
import { useModels } from '@renderer/hooks/useModel'
import type { Model } from '@shared/data/types/model'
import { isEditImageModel } from '@shared/utils/model'

import { presentPaintingGenerateError } from '../errors/paintingGenerateError'
import { createDefaultPainting } from '../model/paintingPipeline'
import type { PaintingData } from '../model/types/paintingData'
import type { ModelOption } from '../model/types/paintingModel'
import { readPersistedPaintingParams } from '../model/utils/persistedPaintingParams'
import { computeModelFieldReset, resolvePaintingModeForModel } from '../utils/computeModelFieldReset'
import { tabToImageGenerationMode } from '../utils/paintingProviderMode'

const logger = loggerService.withContext('paintings/usePaintingModelSwitch')

interface UsePaintingModelSwitchInput {
  painting: PaintingData
  sourceModelId?: string
  onPaintingChange: (updates: Partial<PaintingData>) => void
  ensureProviderCatalog: (providerId: string) => Promise<ModelOption[]>
}

export type PaintingModelSelection = { providerId: string; modelId: string }

function resolveTargetModel(
  catalog: ModelOption[],
  models: readonly Model[],
  providerId: string,
  modelId: string
): Model | undefined {
  const raw = catalog.find((option) => option.value === modelId)?.raw
  if (raw && typeof raw === 'object' && 'capabilities' in raw) {
    return raw as Model
  }
  return models.find((model) => model.providerId === providerId && model.apiModelId === modelId)
}

export function usePaintingModelSwitch({
  painting,
  sourceModelId,
  onPaintingChange,
  ensureProviderCatalog
}: UsePaintingModelSwitchInput) {
  const currentProviderId = painting.providerId
  const effectiveModelId = sourceModelId ?? painting.model
  const { models } = useModels()

  return useCallback(
    async ({ providerId, modelId }: PaintingModelSelection) => {
      // A mask is drawn for one model's edit flow; never carry it to another model.
      const clearMask = painting.maskDataUrl ? { maskDataUrl: undefined } : {}

      if (providerId === currentProviderId) {
        const mode = await resolvePaintingModeForModel({ providerId, modelId, mode: painting.mode })
        const persistedParams = readPersistedPaintingParams(providerId, modelId)
        const baseParams = persistedParams ?? painting.params ?? {}
        // Reset stale fields the old model wrote but the new one doesn't
        // accept — the form writes into `painting.params`, so the reset
        // patch lives there too. Form-hiding is driven by the new model's
        // registry block; this brings the underlying values in sync.
        // Returns `{}` when either model is unknown to the registry, so
        // custom-id paintings stay untouched.
        const resetPatch = await computeModelFieldReset({
          oldProviderId: persistedParams ? undefined : currentProviderId,
          newProviderId: currentProviderId,
          oldModelId: persistedParams ? undefined : effectiveModelId,
          newModelId: modelId,
          mode: tabToImageGenerationMode(mode),
          oldMode: persistedParams ? undefined : tabToImageGenerationMode(painting.mode),
          currentValues: baseParams
        })
        // Drop attached input images when the target model can't accept them:
        // the prompt-bar upload UI is gated on `isEditImageModel`, so a hidden
        // attachment left over from an edit model would otherwise still be
        // sent to a generate-only model. `onPaintingChange` merges, so the
        // clear must be explicit.
        const nextModel = models.find((model) => model.providerId === currentProviderId && model.apiModelId === modelId)
        const keepInputFiles = nextModel ? isEditImageModel(nextModel) : false
        onPaintingChange({
          params: { ...baseParams, ...resetPatch },
          model: modelId,
          ...(mode !== painting.mode && { mode }),
          ...clearMask,
          ...(keepInputFiles ? {} : { inputFiles: [] })
        })
        return
      }

      let targetCatalog: ModelOption[]
      try {
        targetCatalog = await ensureProviderCatalog(providerId)
      } catch (error) {
        // Cold-cache + DB/IPC failure must not silently revert the dropdown —
        // surface it like the generate path instead of swallowing the switch.
        logger.error('Failed to load provider catalog on model switch', error as Error)
        presentPaintingGenerateError(error)
        return
      }

      // Same apiModelId served by a different provider: the user changed
      // where the model runs, not the model itself. Preserve compatible
      // params (diffed across both providers' registry blocks), keep the
      // current mode, and keep input files unless the target model
      // positively can't accept them.
      if (effectiveModelId !== undefined && effectiveModelId === modelId) {
        const mode = await resolvePaintingModeForModel({ providerId, modelId, mode: painting.mode })
        const persistedParams = readPersistedPaintingParams(providerId, modelId)
        const baseParams = persistedParams ?? painting.params ?? {}
        const resetPatch = await computeModelFieldReset({
          oldProviderId: persistedParams ? undefined : currentProviderId,
          newProviderId: providerId,
          oldModelId: persistedParams ? undefined : effectiveModelId,
          newModelId: modelId,
          mode: tabToImageGenerationMode(mode),
          oldMode: persistedParams ? undefined : tabToImageGenerationMode(painting.mode),
          currentValues: baseParams
        })
        const targetModel = resolveTargetModel(targetCatalog, models, providerId, modelId)
        // Unknown target model: preserve attachments rather than wipe them —
        // the ids match, so the target almost certainly accepts what the
        // source accepted. Only clear on positive non-edit evidence.
        const keepInputFiles = targetModel ? isEditImageModel(targetModel) : true
        onPaintingChange({
          params: { ...baseParams, ...resetPatch },
          providerId,
          model: modelId,
          ...(mode !== painting.mode && { mode }),
          ...clearMask,
          ...(keepInputFiles ? {} : { inputFiles: [] })
        })
        return
      }

      const persistedParams = readPersistedPaintingParams(providerId, modelId)
      const restoredParams = persistedParams
        ? {
            ...persistedParams,
            ...(await computeModelFieldReset({
              oldProviderId: undefined,
              newProviderId: providerId,
              oldModelId: undefined,
              newModelId: modelId,
              mode: 'generate',
              currentValues: persistedParams
            }))
          }
        : undefined
      const targetPainting = createDefaultPainting({ providerId, ...(restoredParams && { params: restoredParams }) })

      onPaintingChange({
        ...targetPainting,
        id: painting.id,
        files: painting.files,
        prompt: painting.prompt,
        providerId,
        mode: 'generate',
        model: modelId,
        ...clearMask,
        // Switching providers resets the form context; never carry input
        // images across to a different provider's model.
        inputFiles: []
      })
    },
    [currentProviderId, effectiveModelId, ensureProviderCatalog, models, onPaintingChange, painting]
  )
}
