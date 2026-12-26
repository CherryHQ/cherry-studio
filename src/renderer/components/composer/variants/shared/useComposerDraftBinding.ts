import { use, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'

import { ActivityLifecycleContext } from '@renderer/components/layout/KeepAliveActivity'
import { type ComposerDraftKey, composerDraftService } from '@renderer/services/ComposerDraftService'
import type { InferUseCacheValue } from '@shared/data/cache/cacheSchemas'

export function useComposerDraftSnapshot<K extends ComposerDraftKey>(key: K) {
  const subscribe = useCallback((notify: () => void) => composerDraftService.subscribe(key, notify), [key])
  const read = useCallback(() => composerDraftService.read(key), [key])
  return useSyncExternalStore(subscribe, read)
}

export function useComposerDraftBinding<K extends ComposerDraftKey>(
  key: K,
  revision: InferUseCacheValue<K> | undefined,
  active: boolean,
  returningFromEdit: boolean,
  project: () => void
) {
  const activity = use(ActivityLifecycleContext)
  useEffect(() => {
    const release = composerDraftService.retain(key)
    return () => {
      // On resume the new binding retains first, then the Activity releases suspended bindings.
      if (activity?.isHidden()) activity.onSuspendedCleanup(release)
      else release()
    }
  }, [activity, key])

  const read = useCallback(() => composerDraftService.read(key), [key])
  const binding = useMemo(() => {
    let projected = read()
    let finishComposition: (() => void) | undefined
    return {
      isCurrent: () => projected === read(),
      onCompositionChange(composing: boolean) {
        if (composing) finishComposition ??= composerDraftService.beginComposition(key)
        else {
          const finish = finishComposition
          finishComposition = undefined
          finish?.()
        }
      },
      acknowledge: (stored: InferUseCacheValue<K> | undefined) => {
        projected = stored
      }
    }
  }, [key, read])
  useLayoutEffect(() => () => binding.onCompositionChange(false), [binding])

  const projectLatest = useEffectEvent(project)
  useLayoutEffect(() => {
    if (!active || (!returningFromEdit && binding.isCurrent())) return
    binding.acknowledge(read())
    projectLatest()
  }, [active, binding, read, returningFromEdit, revision])

  return binding
}
