import { useCallback, useMemo } from 'react'
import useSWRImmutable from 'swr/immutable'

import { usePersistCache } from '@data/hooks/useCache'
import {
  type ExternalOpenTargetPathKind,
  externalOpenTargetService,
  getExternalOpenTargetScope
} from '@renderer/services/externalOpenTargetService'
import type { ExternalOpenTarget, ExternalOpenTargetResult } from '@shared/types/externalApp'

export function useExternalOpenTargets(
  targetPath: string,
  pathKind: ExternalOpenTargetPathKind,
  options?: { enabled?: boolean }
) {
  const loadTargets = useMemo(() => {
    // A cold click can await the same request that populates the menu.
    let pending: Promise<ExternalOpenTargetResult> | undefined
    return () =>
      (pending ??= externalOpenTargetService.list(targetPath, pathKind).finally(() => {
        pending = undefined
      }))
  }, [targetPath, pathKind])
  const query = useSWRImmutable(
    options?.enabled === false ? null : ['external-open-targets', pathKind, targetPath],
    loadTargets,
    { shouldRetryOnError: false }
  )
  const resolvedPathKind = query.data?.pathKind ?? pathKind

  const openTarget = useCallback(
    (target: ExternalOpenTarget) => externalOpenTargetService.open(targetPath, resolvedPathKind, target.id),
    [resolvedPathKind, targetPath]
  )

  return {
    ...query,
    targets: query.data?.targets ?? [],
    openTarget,
    loadTargets
  }
}

export function selectPreferredExternalOpenTarget(
  targets: readonly ExternalOpenTarget[],
  preferredTargetId: string | undefined,
  recommendedTargetId: string | undefined
): ExternalOpenTarget | undefined {
  return (
    targets.find((target) => target.id === preferredTargetId) ??
    targets.find((target) => target.id === recommendedTargetId) ??
    targets[0]
  )
}

export function usePreferredExternalOpenTarget(targetPath: string, pathKind: ExternalOpenTargetPathKind) {
  const query = useExternalOpenTargets(targetPath, pathKind)
  const [preferences, setPreferences] = usePersistCache('external_app.target.preferences')
  const resolvedPathKind = query.data?.pathKind ?? pathKind
  const preferenceScope = getExternalOpenTargetScope(targetPath, resolvedPathKind)
  const selectedTarget = selectPreferredExternalOpenTarget(
    query.targets,
    preferences[preferenceScope],
    query.data?.recommendedTargetId
  )

  const selectTarget = useCallback(
    (target: ExternalOpenTarget) => setPreferences((previous) => ({ ...previous, [preferenceScope]: target.id })),
    [preferenceScope, setPreferences]
  )

  return { ...query, selectedTarget, selectTarget }
}
