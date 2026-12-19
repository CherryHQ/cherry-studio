import { type Dispatch, type SetStateAction, useCallback } from 'react'

import { cacheService } from '@data/CacheService'
import { usePaintings } from '@renderer/hooks/usePaintings'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { uuid } from '@renderer/utils/uuid'
import { PaintingGenerateError } from '@shared/ai/paintingGenerateError'
import type { FileEntry } from '@shared/data/types/file'

import { presentPaintingGenerateError } from '../errors/paintingGenerateError'
import { paintingDataToCreateDto } from '../model/mappers/paintingDataToCreateDto'
import { paintingDataToUpdateDto } from '../model/mappers/paintingDataToUpdateDto'
import {
  abortPaintingGeneration,
  clearPaintingAbortController,
  getPaintingAbortController,
  registerPaintingAbortController
} from '../model/paintingAbortControllerStore'
import { paintingGenerate } from '../model/paintingPipeline'
import type { GenerateInput } from '../model/types/generateInput'
import type { PaintingData } from '../model/types/paintingData'
import { type PaintingGenerationState, paintingGenerationStateToCache } from '../model/utils/paintingGenerationParams'
import { fileEntryToMetadata } from '../utils/fileEntryAdapter'
import { supportsMaskedEditing } from '../utils/paintingMask'
import { usePaintingProviderRuntime } from './usePaintingProviderRuntime'

function buildDownloadSource(target: PaintingData, requestedSize?: string) {
  return {
    providerId: target.providerId,
    modelId: target.model,
    inputFileIds: target.inputFiles?.map((entry) => entry.id) ?? [],
    ...(requestedSize && { requestedSize })
  }
}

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

  const finishDownload = useCallback(
    async (
      target: PaintingData,
      files: PaintingData['files'],
      requestedSize: string | undefined,
      failedDownloads: PaintingData['failedDownloads']
    ) => {
      const effectiveRequestedSize = requestedSize ?? target.downloadSource?.requestedSize
      if (files.length > target.files.length) {
        const input = target.downloadSource?.inputFileIds ?? target.inputFiles?.map((entry) => entry.id) ?? []
        await updatePainting(target.id, {
          requestedSize: effectiveRequestedSize ?? null,
          files: { output: files.map((file) => file.id), input }
        })
      }
      const remaining = failedDownloads?.length ? failedDownloads : null
      const failed = remaining || !files.length
      const state: PaintingGenerationState = {
        generationStatus: failed ? 'failed' : null,
        generationTaskId: null,
        generationProgress: null,
        generationError: failed
          ? i18n.t(files.length ? 'paintings.partial_download_failed' : 'paintings.image_download_failed')
          : null,
        failedDownloads: remaining,
        downloadSource: remaining
          ? (target.downloadSource ?? buildDownloadSource(target, effectiveRequestedSize))
          : null
      }
      cacheService.set(`painting.generation.${target.id}`, paintingGenerationStateToCache(state))
      applyIfVisible(target.id, { files, requestedSize: effectiveRequestedSize, ...state })
    },
    [applyIfVisible, updatePainting]
  )

  const retryDownload = useCallback(async () => {
    const { id, failedDownloads } = painting
    if (!failedDownloads?.length || getPaintingAbortController(id)) return
    const controller = new AbortController()
    const requestId = uuid()
    const abort = () => void ipcApi.request('ai.image.abort', { requestId })
    const key = `painting.generation.${id}` as const
    const running: PaintingGenerationState = {
      generationStatus: 'running',
      failedDownloads,
      downloadSource: painting.downloadSource
    }
    registerPaintingAbortController(id, controller)
    controller.signal.addEventListener('abort', abort, { once: true })
    cacheService.set(key, paintingGenerationStateToCache(running))
    applyIfVisible(id, running)
    try {
      const source = painting.downloadSource ?? { providerId: painting.providerId, modelId: painting.model }
      const recovered: PaintingData['files'] = []
      const remaining: NonNullable<PaintingData['failedDownloads']> = []
      for (let offset = 0; offset < failedDownloads.length; offset += 10) {
        controller.signal.throwIfAborted()
        const result = await ipcApi.request('ai.image.download', {
          requestId,
          urls: failedDownloads.slice(offset, offset + 10).map((item) => item.url),
          ...(source.providerId && { providerId: source.providerId }),
          ...(source.modelId && { modelId: source.modelId }),
          cleanupPolicy: 'delete_when_unreferenced'
        })
        remaining.push(...(result.failedDownloads ?? []))
        recovered.push(...(await Promise.all(result.files.map(fileEntryToMetadata))))
      }
      controller.signal.throwIfAborted()
      if (!cacheService.get(key)) return
      await finishDownload(
        painting,
        [...painting.files, ...recovered],
        painting.downloadSource?.requestedSize ?? painting.requestedSize,
        remaining
      )
      if (!recovered.length && !remaining.length) {
        presentPaintingGenerateError(new Error(i18n.t('paintings.image_download_failed')))
      }
    } catch (error) {
      if (!cacheService.get(key)) return
      const failed: PaintingGenerationState = {
        ...running,
        generationStatus: 'failed',
        generationError: controller.signal.aborted
          ? painting.generationError
          : error instanceof Error
            ? error.message
            : i18n.t('paintings.image_download_failed')
      }
      cacheService.set(key, paintingGenerationStateToCache(failed))
      applyIfVisible(id, failed)
    } finally {
      controller.signal.removeEventListener('abort', abort)
      clearPaintingAbortController(id, controller)
    }
    await refresh().catch(presentPaintingGenerateError)
  }, [painting, applyIfVisible, finishDownload, refresh])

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
      const base: PaintingData = { ...painting, inputFiles, failedDownloads: null, downloadSource: null }
      const shouldCreate = hasOutput(base) || painting.failedDownloads?.length || !base.persistedAt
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
        presentPaintingGenerateError(error)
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

      try {
        const { files, requestedSize, failedDownloads } = await paintingGenerate({
          painting: targetPainting,
          provider,
          model,
          tab: 'default',
          abortController: controller
        })
        await finishDownload(targetPainting, files, requestedSize, failedDownloads)
        await refresh().catch(presentPaintingGenerateError)
      } catch (error) {
        const isCanceled = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
        const recovery = !isCanceled && error instanceof PaintingGenerateError ? error.data : undefined
        const failedDownloads = recovery?.failedDownloads
        const failedState: PaintingGenerationState = {
          ...generationState,
          ...(failedDownloads?.length && {
            failedDownloads,
            downloadSource: buildDownloadSource(targetPainting, recovery?.requestedSize)
          }),
          generationStatus: isCanceled ? 'canceled' : 'failed',
          generationError: isCanceled ? null : error instanceof Error ? error.message : String(error)
        }
        cacheService.set(cacheKey, paintingGenerationStateToCache(failedState))
        applyIfVisible(targetPainting.id, failedState)
        if (!isCanceled && !failedDownloads?.length) {
          presentPaintingGenerateError(error)
        }
      } finally {
        clearPaintingAbortController(targetPainting.id, controller)
      }
    },
    [
      applyIfVisible,
      finishDownload,
      createPainting,
      model,
      painting,
      provider,
      refresh,
      onPaintingChange,
      updatePainting
    ]
  )

  const cancel = useCallback((paintingId: string) => {
    abortPaintingGeneration(paintingId)
  }, [])

  return {
    generate,
    retryDownload,
    cancel,
    generating: isGenerating(painting)
  }
}
