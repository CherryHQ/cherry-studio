import { omit, pick } from 'es-toolkit'
import { type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'

import { cacheService } from '@data/CacheService'
import { useCurrentTabId } from '@renderer/hooks/tab'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import type { CachePaintingDraft } from '@shared/data/cache/cacheValueTypes'

import { createDefaultPainting, type PaintingDraftDefaults } from '../model/paintingPipeline'
import type { PaintingData } from '../model/types/paintingData'

const IDLE_TTL = 24 * 60 * 60 * 1000

const getDraftCacheKey = (tabId: string) => `painting.draft.${tabId}` as const

function toCachedDraft(
  painting: PaintingData,
  attachments: ComposerAttachment[],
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
  return {
    ...pick(painting, ['id', 'mode', 'prompt', 'params', 'requestTimeoutMs', 'maskDataUrl']),
    ...(painting.model && pick(painting, ['providerId', 'model'])),
    attachments
  }
}

/**
 * Owns the painting shown on the page. A draft that was never generated exists only here, so it is
 * kept in renderer memory while its tab shows another page and restored when the tab returns.
 */
export function usePaintingDraft(draftDefaults: PaintingDraftDefaults) {
  const tabId = useCurrentTabId()
  const [restored] = useState(() => (tabId ? cacheService.get(getDraftCacheKey(tabId)) : undefined))
  const [currentPainting, setPainting] = useState<PaintingData>(() => ({
    ...createDefaultPainting(draftDefaults),
    ...(restored && omit(restored, ['attachments']))
  }))
  const attachmentsRef = useRef<ComposerAttachment[]>(restored?.attachments ?? [])
  const getUnsentDraft = () => toCachedDraft(currentPainting, attachmentsRef.current, draftDefaults)
  const getUnsentDraftRef = useRef(getUnsentDraft)
  getUnsentDraftRef.current = getUnsentDraft

  useEffect(() => {
    if (!tabId) return
    return () => {
      const draft = getUnsentDraftRef.current()
      if (draft) cacheService.set(getDraftCacheKey(tabId), draft, IDLE_TTL)
      else cacheService.delete(getDraftCacheKey(tabId))
    }
  }, [tabId])

  const setCurrentPainting = useCallback(
    (next: SetStateAction<PaintingData>) => {
      // A submitted draft can get its record after the page is gone; it is no longer unsent then.
      if (tabId && typeof next !== 'function' && next.persistedAt) cacheService.delete(getDraftCacheKey(tabId))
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
    setAttachments
  }
}
