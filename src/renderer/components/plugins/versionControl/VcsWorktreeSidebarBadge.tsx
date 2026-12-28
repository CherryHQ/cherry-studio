import { GitBranch } from 'lucide-react'

import { type AgentSessionScope, formatWorkspaceEnvironmentName } from '@cherrystudio/plugin-sdk/ui/agent'

/**
 * Compact sidebar badge showing the active Git worktree name for sessions
 * provisioned inside a VCS worktree environment.
 */
export function VcsWorktreeSidebarBadge({
  scope,
  pluginId,
  provisionerId
}: {
  readonly scope: AgentSessionScope
  readonly pluginId: string
  readonly provisionerId: string
}) {
  const env = scope.environment
  if (!env || env.pluginId !== pluginId || env.provisionerId !== provisionerId || !env.name) {
    return null
  }

  const label = formatWorkspaceEnvironmentName(env.name)

  return (
    <span
      data-testid="vcs-worktree-sidebar-badge"
      title={label}
      className="inline-flex min-w-0 max-w-40 shrink-0 items-center gap-0.5 rounded bg-secondary px-1 py-0 text-[10.5px] leading-4 text-secondary-foreground">
      <GitBranch className="size-2.5 shrink-0" />
      <span className="truncate">{label}</span>
    </span>
  )
}
