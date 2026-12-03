import { existsSync } from 'node:fs'
import path from 'node:path'

import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

export interface WorktreeContextInfo {
  branch: string
  baseRef: string
  parentWorkspacePath?: string | null
  hasSubmodules: boolean
}

export function buildWorktreeContextInstructions(info: WorktreeContextInfo): string {
  const lines = [
    '## Isolated Git Worktree',
    `You are running in an isolated Git worktree copy on branch \`${info.branch}\` (based on \`${info.baseRef}\`).`,
    info.parentWorkspacePath
      ? `Do not modify or run destructive commands against the original source checkout (${info.parentWorkspacePath}).`
      : 'Keep all edits scoped to this isolated worktree directory and do not edit any separate source checkout.',
    'Because this is a fresh worktree, untracked dependency directories such as `node_modules` or build artifacts may be absent unless copied via `.worktreeinclude`; install or build locally if needed.'
  ]
  if (info.hasSubmodules) {
    lines.push(
      'This repository defines `.gitmodules`; submodule working trees may not be populated automatically unless initialized in this worktree.'
    )
  }
  return lines.join('\n')
}

export function resolveSessionWorktreeContext(session: AgentSessionEntity): string | undefined {
  if (session.workspace.type !== AGENT_WORKSPACE_TYPE.WORKTREE || !session.worktree) {
    return undefined
  }
  let parentWorkspacePath: string | null = null
  if (session.worktree.parentWorkspaceId) {
    try {
      parentWorkspacePath = agentWorkspaceService.getById(session.worktree.parentWorkspaceId).path
    } catch {
      parentWorkspacePath = null
    }
  }
  return buildWorktreeContextInstructions({
    branch: session.worktree.branch,
    baseRef: session.worktree.baseRef,
    parentWorkspacePath,
    hasSubmodules: existsSync(path.join(session.workspace.path, '.gitmodules'))
  })
}
