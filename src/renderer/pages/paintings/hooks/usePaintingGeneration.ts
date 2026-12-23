import { type Dispatch, type SetStateAction, useCallback } from 'react'

import { cacheService } from '@data/CacheService'
import { useModels } from '@renderer/hooks/useModel'
import { usePaintings } from '@renderer/hooks/usePaintings'
import { uuid } from '@renderer/utils/uuid'
import type { FileEntry } from '@shared/data/types/file'

import { paintingDoctorModel, presentPaintingGenerateError } from '../errors/paintingGenerateError'
import { paintingDataToCreateDto } from '../model/mappers/paintingDataToCreateDto'
import { paintingDataToUpdateDto } from '../model/mappers/paintingDataToUpdateDto'
import {
  abortPaintingGeneration,
  clearPaintingAbortController,
  registerPaintingAbortController
} from '../model/paintingAbortControllerStore'
import { paintingGenerate } from '../model/paintingPipeline'
import type { GenerateInput } from '../model/types/generateInput'
import type { PaintingData } from '../model/types/paintingData'
import { type PaintingGenerationState, paintingGenerationStateToCache } from '../model/utils/paintingGenerationParams'
import { supportsMaskedEditing } from '../utils/paintingMask'
import { usePaintingProviderRuntime } from './usePaintingProviderRuntime'

function hasOutput(painting: PaintingData) {
  return (painting.files?.length ?? 0) > 0
}

interface UsePaintingGenerationInput {
  painting: PaintingData
  model?: GenerateInput['model']
  onPaintingChange: Dispatch<SetStateAction<PaintingData>>
}

export function usePaintingGeneration({ painting, model, onPaintingChange }: UsePaintingGenerationInput) {
  const { createPainting, updatePainting, refresh } = usePaintings()
  const currentProviderId = painting.providerId
  const { provider } = usePaintingProviderRuntime(currentProviderId)
  const { models } = useModels({ providerId: currentProviderId })

  // No unmount-abort: the page-level cache mirror in
  // `painting.generation.${id}` lets a navigated-away generation finish,
  // and the spinner rehydrates when the user returns. Explicit cancel still
  // flows through `cancelGeneration → abortPaintingGeneration`.

  const isGenerating = useCallback((p: Pick<PaintingData, 'generationStatus'>) => {
    return p.generationStatus === 'running'
  }, [])

  const applyIfVisible = useCallback(
    (id: string, updates: Partial<PaintingData>) => {
      onPaintingChange((current) => (current.id === id ? { ...current, ...updates } : current))
    },
    [onPaintingChange]
  )

  const generate = useCallback(
    async (inputFiles: FileEntry[], onPrepared: () => void) => {
      // The in-memory draft is the source of truth for this whole flow.
      // DB writes are bookkeeping for the frozen receipt (prompt + file ids);
      // they're not consulted again to rebuild the live painting. That keeps
      // form-only fields — `mode`, `params`, `inputFiles` — intact end to end
      // without re-stitching them after each persist call.
      //
      // Inputs are materialized to FileEntry[] at send (usePaintingComposerInputFiles)
      // and passed in here; inject them so the pre-generate persist
      // (painting_file_ref role='input') and the pipeline's byte read both see the
      // current draft inputs — nothing was persisted for them during the draft window.
      const base: PaintingData = { ...painting, inputFiles }
      const shouldCreate = hasOutput(base) || !base.persistedAt
      const targetPainting: PaintingData = shouldCreate
        ? { ...base, id: uuid(), files: hasOutput(base) ? [] : base.files, requestedSize: undefined }
        : { ...base, requestedSize: undefined }
      if (
        targetPainting.maskDataUrl &&
        provider.endpointConfigs &&
        model &&
        !supportsMaskedEditing(targetPainting.model, provider, model)
      ) {
        targetPainting.maskDataUrl = undefined
      }

      try {
        const persisted = shouldCreate
          ? await createPainting(paintingDataToCreateDto(targetPainting))
          : await updatePainting(targetPainting.id, { ...paintingDataToUpdateDto(targetPainting), requestedSize: null })
        targetPainting.persistedAt = persisted.createdAt
      } catch (error) {
        presentPaintingGenerateError(error, {
          operation: 'painting.persist',
          providerId: targetPainting.providerId,
          recordId: targetPainting.id
        })
        return
      }

      const generationState: PaintingGenerationState = {
        generationStatus: 'running',
        generationTaskId: null,
        generationError: null,
        generationProgress: 0
      }
      const controller = new AbortController()
      const cacheKey = `painting.generation.${targetPainting.id}` as const

      // Generation state (running/failed/canceled, taskId, progress) is the
      // page's in-memory state plus a Memory-cache mirror keyed by paintingId.
      // The cache mirror outlives this component's unmount, so navigating away
      // and back rehydrates the running spinner.
      onPaintingChange({ ...targetPainting, ...generationState })
      registerPaintingAbortController(targetPainting.id, controller)
      cacheService.set(cacheKey, paintingGenerationStateToCache(generationState))
      onPrepared()

      let generated = false
      try {
        const { files, requestedSize } = await paintingGenerate({
          painting: targetPainting,
          provider,
          model,
          tab: 'default',
          abortController: controller
        })
        generated = true
        await updatePainting(targetPainting.id, {
          requestedSize: requestedSize ?? null,
          files: {
            output: files.map((file) => file.id),
            input: targetPainting.inputFiles?.map((entry) => entry.id) ?? []
          }
        })
        cacheService.set(cacheKey, null)
        applyIfVisible(targetPainting.id, {
          files,
          requestedSize,
          generationStatus: null,
          generationTaskId: null,
          generationError: null,
          generationProgress: null
        })
        await refresh()
      } catch (error) {
        const isCanceled = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
        const failedState: PaintingGenerationState = {
          ...generationState,
          generationStatus: isCanceled ? 'canceled' : 'failed',
          generationError: isCanceled ? null : error instanceof Error ? error.message : String(error)
        }
        cacheService.set(cacheKey, paintingGenerationStateToCache(failedState))
        applyIfVisible(targetPainting.id, failedState)
        // Delete aborts the run before trashing the row, so a canceled run's late output-save failure stays silent.
        if (isCanceled) return
        if (generated) {
          presentPaintingGenerateError(error, {
            operation: 'painting.persist',
            providerId: targetPainting.providerId,
            recordId: targetPainting.id
          })
        } else {
          const doctorModel = paintingDoctorModel(models, targetPainting.model)
          presentPaintingGenerateError(error, {
            operation: 'painting.generate',
            providerId: targetPainting.providerId,
            ...doctorModel,
            recordId: targetPainting.id,
            params: targetPainting.params
          })
        }
      } finally {
        clearPaintingAbortController(targetPainting.id, controller)
      }
    },
    [applyIfVisible, createPainting, model, models, painting, provider, refresh, onPaintingChange, updatePainting]
  )

  const cancel = useCallback((paintingId: string) => {
    abortPaintingGeneration(paintingId)
  }, [])

  return {
    generate,
    cancel,
    generating: isGenerating(painting)
  }
}
