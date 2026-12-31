import { useEffect, useRef } from 'react'

import type { PaintingDraftDefaults } from '../model/paintingPipeline'
import type { PaintingData } from '../model/types/paintingData'
import { readPersistedPaintingParams } from '../model/utils/persistedPaintingParams'

interface UsePaintingInitialDraftInput {
  currentPainting: PaintingData
  draftDefaults: PaintingDraftDefaults
  setCurrentPainting: (painting: PaintingData) => void
  /** True when `currentPainting.params` was auto-hydrated (not edited by the user). */
  isParamsAutoHydrated?: boolean
}

function isUntouchedDraft(painting: PaintingData, ignoreParams: boolean) {
  return (
    !painting.persistedAt &&
    !painting.model &&
    !painting.prompt &&
    painting.files.length === 0 &&
    (painting.inputFiles?.length ?? 0) === 0 &&
    (ignoreParams || Object.keys(painting.params ?? {}).length === 0) &&
    !painting.generationStatus
  )
}

/**
 * Keep the page's initial empty draft aligned with the resolved draft defaults.
 *
 * The mount-time draft pins the fallback provider because `providerOptions` is
 * still `[]` then. Apply resolved defaults without replacing the editing session,
 * unless the user has already edited or replaced the draft.
 */
export function usePaintingInitialDraft({
  currentPainting,
  draftDefaults,
  setCurrentPainting,
  isParamsAutoHydrated = false
}: UsePaintingInitialDraftInput): void {
  const bootstrapDraftIdRef = useRef(currentPainting.id)

  useEffect(() => {
    if (currentPainting.id !== bootstrapDraftIdRef.current) return
    if (currentPainting.persistedAt || !isUntouchedDraft(currentPainting, isParamsAutoHydrated)) return

    if (
      draftDefaults.providerId &&
      (currentPainting.providerId !== draftDefaults.providerId || currentPainting.model !== draftDefaults.modelId)
    ) {
      const persistedParams = readPersistedPaintingParams(draftDefaults.providerId, draftDefaults.modelId)
      setCurrentPainting({
        ...currentPainting,
        providerId: draftDefaults.providerId,
        model: draftDefaults.modelId,
        params: persistedParams ?? {}
      })
    }
  }, [currentPainting, draftDefaults, isParamsAutoHydrated, setCurrentPainting])
}
