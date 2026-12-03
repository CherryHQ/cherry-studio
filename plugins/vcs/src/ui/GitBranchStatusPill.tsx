import { GitBranch } from 'lucide-react'
import { useEffect, useState } from 'react'

import { usePluginRpcClient } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceInlineStatusProps } from '@cherrystudio/plugin-sdk/ui/agent'

import type { VcsRpcContract } from '../server/rpcContract'

/** Shows the active Git branch in the inline empty-session workspace bar. */
export function GitBranchStatusPill({ workspacePath }: AgentWorkspaceInlineStatusProps) {
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [branch, setBranch] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    rpc.worktree
      .getCurrentBranch({ workspacePath }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setBranch(res.branch)
      })
      .catch(() => {
        if (!controller.signal.aborted) setBranch(null)
      })
    return () => controller.abort()
  }, [rpc, workspacePath])

  if (!branch) return null

  return (
    <span className="inline-flex h-7 max-w-52 items-center gap-1.5 px-2 text-xs text-muted-foreground">
      <GitBranch className="size-3.5 shrink-0" />
      <span className="truncate">{branch}</span>
    </span>
  )
}
