import { omit } from 'es-toolkit'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { dataApiService } from '@renderer/data/DataApiService'
import { usePaintings } from '@renderer/hooks/usePaintings'
import { showRecycleBinUndo } from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import { isDataApiNotFoundError } from '@shared/data/api/errors'

import { presentPaintingGenerateError } from '../errors/paintingGenerateError'
import { paintingDataToUpdateDto } from '../model/mappers/paintingDataToUpdateDto'
import { createDefaultPainting, type PaintingDraftDefaults } from '../model/paintingPipeline'
import type { PaintingData } from '../model/types/paintingData'
import { readPersistedPaintingParams } from '../model/utils/persistedPaintingParams'

function hydratePaintingParams(target: PaintingData): PaintingData {
  if (Object.keys(target.params ?? {}).length > 0) return target
  const persisted = readPersistedPaintingParams(target.providerId, target.model)
  return persisted ? { ...target, params: persisted } : target
}

const logger = loggerService.withContext('paintings/usePaintingList')

interface UsePaintingListInput {
  painting: PaintingData
  setCurrentPainting: (painting: PaintingData) => void
  draftDefaults: PaintingDraftDefaults
  historyItems: PaintingData[]
  cancelGeneration: (paintingId: string) => void
}

/**
 * Owns the painting list-item write-side lifecycle: add / remove.
 *
 * - `add()` saves the current edits, then seeds a fresh draft. The draft is NOT
 *   persisted — like the page's mount-time draft, it only reaches DataApi when
 *   the user generates (`usePaintingGeneration` creates the row for an unsaved
 *   draft). This keeps blank paintings from piling up in the strip on every click.
 * - `remove(painting)` cancels any in-flight generation, deletes attached files,
 *   removes the DB record, and (if the deleted item is the current one) selects
 *   the next available painting or falls back to a fresh draft without saving the deleted record.
 *
 * Selection saves the current record before opening the target.
 */
export function usePaintingList({
  painting,
  setCurrentPainting,
  draftDefaults,
  historyItems,
  cancelGeneration
}: UsePaintingListInput) {
  const { t } = useTranslation()
  const { updatePainting, deletePainting, restorePainting, refresh } = usePaintings()
  const historyItemsRef = useRef<PaintingData[]>([])
  const paintingRef = useRef(painting)
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)
  historyItemsRef.current = historyItems
  paintingRef.current = painting

  const saveCurrent = useCallback(async () => {
    const current = paintingRef.current
    if (!current.persistedAt) {
      return true
    }

    try {
      const dto = paintingDataToUpdateDto(current)
      // The record's model attributes its existing output; generation rewrites it.
      await updatePainting(
        current.id,
        current.files.length > 0 ? omit(dto, ['files', 'providerId', 'modelId']) : omit(dto, ['files'])
      )
      return true
    } catch (error) {
      presentPaintingGenerateError(error)
      return false
    }
  }, [updatePainting])

  const select = useCallback(
    async (target: PaintingData) => {
      const current = paintingRef.current
      if (target.id === current.id) return
      if (!(await saveCurrent())) return
      setCurrentPainting(hydratePaintingParams(target))
    },
    [saveCurrent, setCurrentPainting]
  )

  const resetDraft = useCallback(() => {
    const params = readPersistedPaintingParams(draftDefaults.providerId, draftDefaults.modelId)
    setCurrentPainting(createDefaultPainting({ ...draftDefaults, ...(params && { params }) }))
  }, [draftDefaults, setCurrentPainting])

  const add = useCallback(async () => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      if (await saveCurrent()) resetDraft()
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [resetDraft, saveCurrent])

  const selectNextAfterDelete = useCallback(
    (deletedId: string) => {
      const currentItems = historyItemsRef.current
      const deletedIndex = currentItems.findIndex((item) => item.id === deletedId)
      const nextPainting =
        deletedIndex >= 0
          ? (currentItems[deletedIndex + 1] ?? currentItems[deletedIndex - 1])
          : currentItems.find((item) => item.id !== deletedId)

      if (nextPainting) {
        setCurrentPainting(hydratePaintingParams(nextPainting))
        return
      }
      resetDraft()
    },
    [resetDraft, setCurrentPainting]
  )

  const remove = useCallback(
    async (target: PaintingData) => {
      cancelGeneration(target.id)
      try {
        await deletePainting(target.id)
      } catch (error) {
        if (isDataApiNotFoundError(error)) {
          if (target.id === paintingRef.current.id) {
            selectNextAfterDelete(target.id)
          }
          try {
            await refresh()
          } catch (refreshError) {
            logger.warn('Failed to refresh paintings after stale deletion', refreshError as Error)
          }
          toast.info(t('recycle_bin.already_moved'))
          return
        }
        // A rejected DELETE (SQLITE_BUSY / FK / IPC) must surface like the
        // sibling write paths — otherwise the row silently reappears on the
        // next refresh with no toast or log.
        logger.error('Failed to delete painting', error as Error)
        presentPaintingGenerateError(error)
        return
      }
      if (target.id === paintingRef.current.id) {
        selectNextAfterDelete(target.id)
      }
      try {
        await refresh()
      } catch (error) {
        logger.warn('Failed to refresh paintings after deletion', error as Error)
      }

      showRecycleBinUndo({
        itemName: target.prompt.trim() || target.id,
        onUndo: async () => {
          try {
            await restorePainting(target.id)
          } catch (error) {
            if (!isDataApiNotFoundError(error)) throw error
            try {
              await refresh()
            } catch (refreshError) {
              logger.warn('Failed to refresh paintings after restore', refreshError as Error)
            }
            try {
              await dataApiService.get(`/paintings/${target.id}`)
              return
            } catch {
              throw error
            }
          }
          try {
            await refresh()
          } catch (error) {
            logger.warn('Failed to refresh paintings after restore', error as Error)
          }
        }
      })
    },
    [cancelGeneration, deletePainting, refresh, restorePainting, selectNextAfterDelete, t]
  )

  return { add, remove, select, saveCurrent, saving }
}
