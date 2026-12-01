import { useCallback } from 'react'

import { resolveImageCapability } from '@cherrystudio/provider-registry'
import { loggerService } from '@logger'
import { useModels } from '@renderer/hooks/useModel'

import { presentPaintingGenerateError } from '../errors/paintingGenerateError'
import { createDefaultPainting } from '../model/paintingPipeline'
import type { PaintingData } from '../model/types/paintingData'
import type { ModelOption } from '../model/types/paintingModel'
import { computeModelFieldReset } from '../utils/computeModelFieldReset'
import { paintingOperation } from '../utils/paintingProviderMode'

const logger = loggerService.withContext('paintings/usePaintingModelSwitch')

interface UsePaintingModelSwitchInput {
  painting: PaintingData
  onPaintingChange: (updates: Partial<PaintingData>) => void
  ensureProviderCatalog: (providerId: string) => Promise<ModelOption[]>
}

export type PaintingModelSelection = { providerId: string; modelId: string; hasImages: boolean }

export function usePaintingModelSwitch({
  painting,
  onPaintingChange,
  ensureProviderCatalog
}: UsePaintingModelSwitchInput) {
  const currentProviderId = painting.providerId
  const { models } = useModels(currentProviderId ? { providerId: currentProviderId } : undefined)

  return useCallback(
    async ({ providerId, modelId, hasImages }: PaintingModelSelection) => {
      try {
        if (providerId === currentProviderId) {
          const currentOp = paintingOperation(painting.mode)
          const nextModel = models.find((model) => model.apiModelId === modelId)
          const nextSupport = nextModel?.imageGeneration ?? undefined
          let nextOp = currentOp
          let resolution = resolveImageCapability(nextSupport, nextOp, hasImages)
          if (resolution.kind === 'unsupported' && nextOp !== 'generate') {
            nextOp = 'generate'
            resolution = resolveImageCapability(nextSupport, nextOp, hasImages)
          }
          const acceptsImages =
            resolution.kind === 'unconfigured' ||
            (resolution.kind === 'supported' &&
              (resolution.capability.inputs.images.max.kind !== 'known' ||
                resolution.capability.inputs.images.max.value > 0))
          const keepInputFiles = !hasImages || acceptsImages
          const nextHasImages = keepInputFiles ? hasImages : false
          const resetPatch = await computeModelFieldReset({
            providerId: currentProviderId,
            oldModelId: painting.model,
            newModelId: modelId,
            operation: nextOp,
            currentValues: painting.params ?? {},
            hasImages: nextHasImages
          })
          onPaintingChange({
            params: { ...painting.params, ...resetPatch },
            model: modelId,
            mode: nextOp,
            ...(keepInputFiles ? {} : { inputFiles: [] })
          })
          return
        }

        await ensureProviderCatalog(providerId)
        const targetPainting = createDefaultPainting({ providerId })
        const params = await computeModelFieldReset({
          providerId,
          oldModelId: undefined,
          newModelId: modelId,
          operation: 'generate',
          hasImages: false
        })

        onPaintingChange({
          ...targetPainting,
          id: painting.id,
          files: painting.files,
          prompt: painting.prompt,
          providerId,
          mode: 'generate',
          params,
          model: modelId,
          // Switching providers resets the form context; never carry input
          // images across to a different provider's model.
          inputFiles: []
        })
      } catch (error) {
        logger.error('Failed to prepare painting model switch', error as Error)
        presentPaintingGenerateError(error)
      }
    },
    [currentProviderId, ensureProviderCatalog, models, onPaintingChange, painting]
  )
}
