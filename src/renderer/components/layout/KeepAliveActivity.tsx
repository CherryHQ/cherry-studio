import { Activity, createContext, type ReactNode, use, useEffect, useLayoutEffect, useState } from 'react'

type Cleanup = () => void

export interface ActivityLifecycleController {
  isHidden: () => boolean
  onSuspendedCleanup: (cleanup: Cleanup) => Cleanup
}

export const ActivityLifecycleContext = createContext<ActivityLifecycleController | null>(null)

function createLifecycle(parent: ActivityLifecycleController | null) {
  let hidden = false
  const suspended = new Set<Cleanup>()
  let cancelParent: Cleanup | undefined

  function flushSuspended() {
    for (const cleanup of suspended) cleanup()
    suspended.clear()
  }

  return {
    isHidden: () => hidden || !!parent?.isHidden(),
    setLocalHidden(value: boolean) {
      hidden = value
    },
    onSuspendedCleanup(cleanup: Cleanup) {
      suspended.add(cleanup)
      return () => {
        suspended.delete(cleanup)
      }
    },
    resume() {
      cancelParent?.()
      cancelParent = undefined
      // Descendant passive effects have reclaimed every resource still in use.
      if (!hidden) flushSuspended()
    },
    disconnect() {
      // An outer Activity disconnects this host too, even if the inner slot was already hidden.
      if (parent?.isHidden()) cancelParent = parent.onSuspendedCleanup(flushSuspended)
      else flushSuspended()
    }
  }
}

export function KeepAliveActivity({ mode, children }: { mode: 'visible' | 'hidden'; children: ReactNode }) {
  const parent = use(ActivityLifecycleContext)
  const [lifecycle] = useState(() => createLifecycle(parent))

  // Publish committed visibility before descendant passive cleanups run.
  useLayoutEffect(() => {
    lifecycle.setLocalHidden(mode === 'hidden')
  }, [lifecycle, mode])
  useEffect(() => {
    lifecycle.resume()
  }, [lifecycle, mode])
  useEffect(() => lifecycle.disconnect, [lifecycle])

  return (
    <ActivityLifecycleContext value={lifecycle}>
      <Activity mode={mode}>{children}</Activity>
    </ActivityLifecycleContext>
  )
}
