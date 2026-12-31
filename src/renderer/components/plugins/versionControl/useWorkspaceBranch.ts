import { useCallback, useEffect, useRef, useState } from 'react'

import type { VersionControlContract, PluginEventToken } from '@cherrystudio/plugin-sdk'
import type { VcsBranchQuery } from '@cherrystudio/protocol/domain/version-control'
import { usePluginEventSubscriber, usePluginRpcClient } from '@renderer/hooks/plugins/pluginScope'

export type ChangeEvent = PluginEventToken<{ workspacePath: string }>

export const REF_PAGE_SIZE = 100

export type PickerReadMode = NonNullable<VcsBranchQuery['readMode']>

/** The server decides whether this observation needs a fresh read. */
export async function readPickerSnapshot<TSnapshot extends object>(
  signal: AbortSignal,
  read: (mode: PickerReadMode) => Promise<(TSnapshot & { shouldRevalidate?: true }) | null>,
  publish: (result: TSnapshot & { shouldRevalidate?: true }, mode: PickerReadMode) => void
) {
  const first = await read('prefer-cache')
  if (signal.aborted) return
  if (first) publish(first, 'prefer-cache')
  if (!first || first.shouldRevalidate) {
    const fresh = await read('refresh')
    if (!signal.aborted && fresh) publish(fresh, 'refresh')
  }
}

export function useWorkspaceBranch(workspacePath: string, shouldPreload: boolean, changeEvent?: ChangeEvent) {
  const subscribe = usePluginEventSubscriber()
  const rpc = usePluginRpcClient<VersionControlContract>()
  const [branch, setBranch] = useState<string | null>(null)
  const pending = useRef<AbortController | null>(null)

  const load = useCallback(() => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    void readPickerSnapshot(
      signal,
      (readMode) =>
        rpc.refs.getCurrentBranch(
          { workspacePath, readMode, preloadLimit: shouldPreload ? REF_PAGE_SIZE : undefined },
          { signal }
        ),
      (result) => setBranch(result.branch)
    ).catch(() => {
      // A transient refresh failure should not erase a previously displayed branch.
    })
  }, [rpc, shouldPreload, workspacePath])

  useEffect(() => {
    setBranch(null)
    load()
    return () => pending.current?.abort()
  }, [load])
  useEffect(() => {
    if (!changeEvent) return
    return subscribe(changeEvent, (payload) => {
      if (payload?.workspacePath === workspacePath) load()
    })
  }, [changeEvent, load, subscribe, workspacePath])

  const updateBranch = useCallback((next: string | null, mode?: PickerReadMode) => {
    // Cached rows can update the label, but only a switch or a live read supersedes the initial HEAD probe.
    if (mode !== 'prefer-cache') pending.current?.abort()
    setBranch(next)
  }, [])

  return [branch, updateBranch] as const
}
