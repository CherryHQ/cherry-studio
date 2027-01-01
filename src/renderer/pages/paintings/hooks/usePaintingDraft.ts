import { isEqual, omit, pick } from 'es-toolkit'
import { type SetStateAction, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { cacheService } from '@data/CacheService'
import { useCurrentTabId } from '@renderer/hooks/tab'
import {
  getPaintingDraftCacheKey,
  getPaintingDraftSentKey,
  paintingDraftTransferService
} from '@renderer/services/PaintingDraftTransferService'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import type { CachePaintingDraft } from '@shared/data/cache/cacheValueTypes'

import { createDefaultPainting, type PaintingDraftDefaults } from '../model/paintingPipeline'
import type { PaintingData } from '../model/types/paintingData'

const IDLE_TTL = 24 * 60 * 60 * 1000

type ShownModel = Pick<PaintingData, 'id' | 'providerId'> & { model: string }

function toCachedDraft(
  painting: PaintingData,
  attachments: ComposerAttachment[],
  shown: ShownModel | undefined,
  defaults: PaintingDraftDefaults
): CachePaintingDraft | undefined {
  if (painting.persistedAt) return undefined
  const choseModel =
    !!painting.model && (painting.model !== defaults.modelId || painting.providerId !== defaults.providerId)
  const edited =
    choseModel ||
    !!painting.prompt ||
    attachments.length > 0 ||
    painting.mode !== 'generate' ||
    painting.requestTimeoutMs !== undefined ||
    Object.keys(painting.params ?? {}).length > 0
  if (!edited) return undefined
  const wasShown = shown?.id === painting.id && shown.providerId === painting.providerId
  const model = painting.model || (wasShown ? shown.model : undefined)
  return {
    ...pick(painting, ['id', 'mode', 'prompt', 'params', 'requestTimeoutMs', 'maskDataUrl']),
    ...(model && { providerId: painting.providerId, model }),
    attachments
  }
}

/**
 * Owns the painting shown on the page. A draft that was never generated exists only here, so it is
 * kept in renderer memory while its tab shows another page and restored when the tab returns.
 */
export function usePaintingDraft(draftDefaults: PaintingDraftDefaults) {
  const tabId = useCurrentTabId()
  const [restored] = useState(() => {
    const cached = tabId ? cacheService.get(getPaintingDraftCacheKey(tabId)) : undefined
    return !cached || paintingDraftTransferService.isSent(cached) ? undefined : cached
  })
  const [currentPainting, setPainting] = useState<PaintingData>(() => ({
    ...createDefaultPainting(draftDefaults),
    ...(restored && omit(restored, ['attachments']))
  }))
  const attachmentsRef = useRef<ComposerAttachment[]>(restored?.attachments ?? [])
  // The composer shows a catalog model while the painting has none. The draft, images included, was
  // written for that provider, so the page reports it here; it stays when the catalog loses the model.
  const shownModelRef = useRef<ShownModel>(undefined)
  const getUnsentDraft = useCallback(
    () => toCachedDraft(currentPainting, attachmentsRef.current, shownModelRef.current, draftDefaults),
    [currentPainting, draftDefaults]
  )
  const getUnsentDraftRef = useRef(getUnsentDraft)
  const draftDefaultsRef = useRef(draftDefaults)
  useLayoutEffect(() => {
    getUnsentDraftRef.current = getUnsentDraft
    draftDefaultsRef.current = draftDefaults
  }, [getUnsentDraft, draftDefaults])
  const keptDraftRef = useRef<CachePaintingDraft>(undefined)
  const markingSentRef = useRef(false)

  useEffect(() => {
    if (!tabId) return
    keptDraftRef.current = undefined
    const unregister = paintingDraftTransferService.register(tabId, () => getUnsentDraftRef.current())
    return () => {
      unregister()
      const key = getPaintingDraftCacheKey(tabId)
      const draft = getUnsentDraftRef.current()
      keptDraftRef.current = draft
      // The record can arrive while the restored draft is shown or in another window; unchanged, it stays dropped.
      if (!draft || paintingDraftTransferService.isSent(draft, cacheService.get(key))) cacheService.delete(key)
      else cacheService.set(key, draft, IDLE_TTL)
    }
  }, [tabId])

  const isUnsent = !currentPainting.persistedAt
  const currentPaintingId = currentPainting.id

  useEffect(() => {
    if (!isUnsent) return
    const clearIfSent = () => {
      if (markingSentRef.current) return
      const activeDraft = getUnsentDraftRef.current()
      if (!activeDraft || activeDraft.id !== currentPaintingId) return
      if (!paintingDraftTransferService.isSent(activeDraft)) return
      if (tabId) cacheService.delete(getPaintingDraftCacheKey(tabId))
      attachmentsRef.current = []
      setPainting(createDefaultPainting(draftDefaultsRef.current))
    }
    clearIfSent()
    return cacheService.subscribe(getPaintingDraftSentKey(currentPaintingId), clearIfSent)
  }, [currentPaintingId, isUnsent, tabId])

  const setCurrentPainting = useCallback(
    (next: SetStateAction<PaintingData>) => {
      // A submitted draft can get its record after the page unmounts or between snapshot and teardown.
      // A draft edited since then produces a different fingerprint and stays.
      if (typeof next !== 'function' && next.persistedAt) {
        const activeDraft =
          keptDraftRef.current ?? (next.generationStatus === 'running' ? getUnsentDraftRef.current() : undefined)
        if (activeDraft) {
          if (tabId) {
            const key = getPaintingDraftCacheKey(tabId)
            if (isEqual(cacheService.get(key), activeDraft))
              cacheService.set(key, { ...activeDraft, sent: true }, IDLE_TTL)
          }
          markingSentRef.current = true
          try {
            paintingDraftTransferService.markSent(activeDraft)
          } finally {
            markingSentRef.current = false
          }
        }
      }
      setPainting(next)
    },
    [tabId]
  )

  const setAttachments = useCallback((attachments: ComposerAttachment[]) => {
    attachmentsRef.current = attachments
  }, [])

  return {
    currentPainting,
    setCurrentPainting,
    restoredAttachments: restored?.id === currentPainting.id ? restored.attachments : undefined,
    setAttachments,
    shownModelRef
  }
}
