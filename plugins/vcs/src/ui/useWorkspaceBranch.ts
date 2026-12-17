import { useCallback, useEffect, useRef, useState } from 'react'

import { usePluginRpcClient } from '@cherrystudio/plugin-sdk/ui'

import type { CurrentBranchInput, VcsRpcContract } from '../server/rpcContract'
import { REF_LIST_LIMIT } from '../shared/refList'

export type PickerReadMode = NonNullable<CurrentBranchInput['readMode']>

/** The server decides whether this observation needs a fresh read. */
export async function readPickerSnapshot<TSnapshot extends object>(
  signal: AbortSignal,
  read: (mode: PickerReadMode) => Promise<(TSnapshot & { shouldRevalidate?: true }) | null>,
  publish: (result: TSnapshot & { shouldRevalidate?: true }, mode: PickerReadMode) => void,
  onMiss?: () => void
) {
  const first = await read('prefer-cache')
  if (signal.aborted) return
  if (first) publish(first, 'prefer-cache')
  else onMiss?.()
  if (!first || first.shouldRevalidate) {
    const fresh = await read('refresh')
    if (!signal.aborted && fresh) publish(fresh, 'refresh')
  }
}

export function useWorkspaceBranch(workspacePath: string, shouldPreload: boolean) {
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [branch, setBranch] = useState<string | null>(null)
  const pending = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    void readPickerSnapshot(
      signal,
      (readMode) =>
        rpc.worktree.getCurrentBranch(
          { workspacePath, readMode, preloadLimit: shouldPreload ? REF_LIST_LIMIT : undefined },
          { signal }
        ),
      (result) => setBranch(result.branch)
    ).catch(() => {
      // A transient refresh failure should not erase a previously displayed branch.
    })
    return () => controller.abort()
  }, [rpc, shouldPreload, workspacePath])

  const updateBranch = useCallback((next: string | null, mode?: PickerReadMode) => {
    // Cached rows can update the label, but only a switch or a live read supersedes the initial HEAD probe.
    if (mode !== 'prefer-cache') pending.current?.abort()
    setBranch(next)
  }, [])

  return [branch, updateBranch] as const
}
