import { isEqual, omit, pick } from 'es-toolkit'
import { type SetStateAction, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { cacheService } from '@data/CacheService'
import { useCurrentTabId } from '@renderer/hooks/tab'
import { getPaintingDraftCacheKey, paintingDraftTransferService } from '@renderer/services/PaintingDraftTransferService'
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
    return cached?.sent ? undefined : cached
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
  useLayoutEffect(() => {
    getUnsentDraftRef.current = getUnsentDraft
  }, [getUnsentDraft])
  const keptDraftRef = useRef<CachePaintingDraft>(undefined)

  useEffect(() => {
    if (!tabId) return
    const unregister = paintingDraftTransferService.register(tabId, () => getUnsentDraftRef.current())
    return () => {
      unregister()
      const key = getPaintingDraftCacheKey(tabId)
      const draft = getUnsentDraftRef.current()
      keptDraftRef.current = draft
      if (!draft) cacheService.delete(key)
      // The record can arrive while the restored draft is shown; unchanged, it was sent and stays so.
      else if (!isEqual(cacheService.get(key), { ...draft, sent: true })) cacheService.set(key, draft, IDLE_TTL)
    }
  }, [tabId])

  const setCurrentPainting = useCallback(
    (next: SetStateAction<PaintingData>) => {
      // A submitted draft can get its record after the page is gone; it is no longer unsent then.
      // A draft edited since then is a new one and stays.
      if (tabId && keptDraftRef.current && typeof next !== 'function' && next.persistedAt) {
        const key = getPaintingDraftCacheKey(tabId)
        if (isEqual(cacheService.get(key), keptDraftRef.current))
          cacheService.set(key, { ...keptDraftRef.current, sent: true }, IDLE_TTL)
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
