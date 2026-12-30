import {
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore
} from 'react'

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
  const projectedRef = useRef<{ key: K; value: InferUseCacheValue<K> | undefined }>({ key, value: read() })
  if (projectedRef.current.key !== key) projectedRef.current = { key, value: read() }
  const finishCompositionRef = useRef<(() => void) | undefined>(undefined)

  const binding = useMemo(
    () => ({
      isCurrent: () => projectedRef.current.key === key && projectedRef.current.value === read(),
      onCompositionChange(composing: boolean) {
        if (composing) finishCompositionRef.current ??= composerDraftService.beginComposition(key)
        else {
          const finish = finishCompositionRef.current
          finishCompositionRef.current = undefined
          finish?.()
        }
      },
      acknowledge: (stored: InferUseCacheValue<K> | undefined) => {
        projectedRef.current = { key, value: stored }
      }
    }),
    [key, read]
  )
  useLayoutEffect(() => () => binding.onCompositionChange(false), [binding])

  const projectLatest = useEffectEvent(project)
  useLayoutEffect(() => {
    if (!active || (!returningFromEdit && binding.isCurrent())) return
    binding.acknowledge(read())
    projectLatest()
  }, [active, binding, read, returningFromEdit, revision])

  return binding
}
