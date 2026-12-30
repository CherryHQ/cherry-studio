import { useEffect, useEffectEvent, useState } from 'react'

import type { PluginEventToken } from '@cherrystudio/plugin-sdk'
import { usePluginEventSubscriber } from '@renderer/hooks/plugins/pluginScope'

export type ChangeEvent = PluginEventToken<{ workspacePath: string }>

/** Only the mounted control's presentation lives here. Shared reads belong to the provider. */
export function useVcsChanges<T>(
  workspacePath: string | null,
  event: ChangeEvent | undefined,
  read: (workspacePath: string, signal: AbortSignal) => Promise<T>
) {
  const subscribe = usePluginEventSubscriber()
  const load = useEffectEvent(read)
  const [snapshot, setSnapshot] = useState<{ workspacePath: string; subscribe: typeof subscribe; data?: T }>()

  useEffect(() => {
    if (!workspacePath) return
    let pending: AbortController | undefined
    const refresh = async () => {
      pending?.abort()
      pending = new AbortController()
      const { signal } = pending
      try {
        const data = await load(workspacePath, signal)
        if (!signal.aborted) setSnapshot({ workspacePath, subscribe, data })
      } catch {
        if (!signal.aborted) setSnapshot({ workspacePath, subscribe })
      } finally {
        if (!signal.aborted) pending = undefined
      }
    }
    const resume = () => {
      if (!pending && !document.hidden) void refresh()
    }
    const unsubscribe =
      event &&
      subscribe(event, (payload) => {
        if (payload?.workspacePath === workspacePath) void refresh()
      })
    window.addEventListener('focus', resume)
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    void refresh()
    return () => {
      unsubscribe?.()
      pending?.abort()
      window.removeEventListener('focus', resume)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [workspacePath, event, subscribe])

  return snapshot?.workspacePath === workspacePath && snapshot?.subscribe === subscribe ? snapshot.data : undefined
}
