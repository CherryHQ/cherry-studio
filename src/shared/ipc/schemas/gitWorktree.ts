import * as z from 'zod'

import { AgentSessionEntitySchema, SessionNameEntitySchema } from '../../data/api/schemas/agentSessions'
import { WorktreeWorkspaceSourceSchema } from '../../data/api/schemas/agentWorkspaces'
import { defineRoute } from '../define'

export const GitWorktreeBranchSchema = z.strictObject({
  name: z.string().min(1),
  fullRef: z.string().min(1),
  isCurrent: z.boolean(),
  isRemote: z.boolean()
})
export type GitWorktreeBranch = z.infer<typeof GitWorktreeBranchSchema>

export const GitWorktreeUnavailableReasonSchema = z.enum(['not_found', 'macos_clt_missing'])

export const GitWorktreeWorkspaceInfoSchema = z.strictObject({
  isGitRepo: z.boolean(),
  gitAvailable: z.boolean(),
  unavailableReason: GitWorktreeUnavailableReasonSchema.optional(),
  repoRoot: z.string().optional(),
  repoCommonDir: z.string().optional(),
  kind: z.enum(['main', 'worktree']).optional(),
  hasCommits: z.boolean(),
  currentBranch: z.string().nullable(),
  defaultBaseRef: z.string().nullable(),
  defaultBranchName: z.string(),
  defaultStoragePath: z.string().optional(),
  branches: z.array(GitWorktreeBranchSchema)
})
export type GitWorktreeWorkspaceInfo = z.infer<typeof GitWorktreeWorkspaceInfoSchema>

export const GitWorktreeRemovalInspectionSchema = z.strictObject({
  workspaceId: z.string().min(1),
  workspacePath: z.string().min(1),
  branch: z.string().min(1),
  baseRef: z.string().min(1),
  branchCreatedByCherry: z.boolean(),
  alreadyRemoved: z.boolean(),
  directoryExists: z.boolean(),
  containedInManagedRoot: z.boolean(),
  activeSessionIds: z.array(z.string()),
  dirtyCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  unpushedCount: z.number().int().nonnegative(),
  hasUpstream: z.boolean(),
  isClean: z.boolean(),
  isPushedOrMerged: z.boolean(),
  canRemoveWithoutForce: z.boolean(),
  defaultDeleteBranch: z.boolean()
})
export type GitWorktreeRemovalInspection = z.infer<typeof GitWorktreeRemovalInspectionSchema>

export const GitWorktreeRemovalResultSchema = z.strictObject({
  workspaceId: z.string().min(1),
  removed: z.boolean(),
  branchDeleted: z.boolean(),
  branchDeleteWarning: z.string().optional()
})
export type GitWorktreeRemovalResult = z.infer<typeof GitWorktreeRemovalResultSchema>

export const GitWorktreeReconcileResultSchema = z.strictObject({
  markedRemovedWorkspaceIds: z.array(z.string()),
  prunedRepoCount: z.number().int().nonnegative()
})
export type GitWorktreeReconcileResult = z.infer<typeof GitWorktreeReconcileResultSchema>

export const GitWorktreeBulkCleanResultSchema = z.strictObject({
  removedWorkspaceIds: z.array(z.string()),
  keptCount: z.number().int().nonnegative()
})
export type GitWorktreeBulkCleanResult = z.infer<typeof GitWorktreeBulkCleanResultSchema>

export const GitWorktreeManagedItemSchema = z.strictObject({
  workspaceId: z.string().min(1),
  workspaceName: z.string(),
  workspacePath: z.string().min(1),
  parentWorkspaceId: z.string().nullable(),
  parentWorkspaceName: z.string(),
  parentWorkspacePath: z.string(),
  branch: z.string().min(1),
  baseRef: z.string().min(1),
  branchCreatedByCherry: z.boolean(),
  existsOnDisk: z.boolean(),
  createdAt: z.number().int()
})
export type GitWorktreeManagedItem = z.infer<typeof GitWorktreeManagedItemSchema>

export const GitWorktreeOverviewSchema = z.strictObject({
  gitAvailable: z.boolean(),
  gitExecutablePath: z.string().optional(),
  gitVersion: z.string().optional(),
  unavailableReason: GitWorktreeUnavailableReasonSchema.optional(),
  worktreesRoot: z.string().min(1),
  worktrees: z.array(GitWorktreeManagedItemSchema)
})
export type GitWorktreeOverview = z.infer<typeof GitWorktreeOverviewSchema>

export type GitWorktreeCreateProgressStage =
  | 'probing'
  | 'creating_worktree'
  | 'copying_includes'
  | 'saving_session'
  | 'rolling_back'
  | 'completed'
  | 'cancelled'
  | 'failed'

export interface GitWorktreeCreateProgressEvent {
  operationId: string
  stage: GitWorktreeCreateProgressStage
  detail?: string
}

export type GitWorktreeEventSchemas = {
  'git.worktree.create_progress': GitWorktreeCreateProgressEvent
}

/** Main↔Renderer RPC routes for Git worktree discovery, cancellation, removal, and reconciliation. */
export const gitWorktreeRequestSchemas = {
  'git.worktree.inspect_workspace': defineRoute({
    input: z.strictObject({ workspaceId: z.string().min(1) }),
    output: GitWorktreeWorkspaceInfoSchema
  }),
  'git.worktree.create_session': defineRoute({
    input: z.strictObject({
      agentId: z.string().min(1),
      name: SessionNameEntitySchema,
      workspace: WorktreeWorkspaceSourceSchema
    }),
    output: AgentSessionEntitySchema
  }),
  'git.worktree.cancel_create': defineRoute({
    input: z.strictObject({ operationId: z.string().min(1) }),
    output: z.strictObject({ cancelled: z.boolean() })
  }),
  'git.worktree.inspect_removal': defineRoute({
    input: z.strictObject({ workspaceId: z.string().min(1) }),
    output: GitWorktreeRemovalInspectionSchema
  }),
  'git.worktree.remove': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      force: z.boolean().optional(),
      deleteBranch: z.boolean().optional()
    }),
    output: GitWorktreeRemovalResultSchema
  }),
  'git.worktree.reconcile': defineRoute({
    input: z.void(),
    output: GitWorktreeReconcileResultSchema
  }),
  'git.worktree.clean_safe': defineRoute({
    input: z.void(),
    output: GitWorktreeBulkCleanResultSchema
  }),
  'git.worktree.overview': defineRoute({
    input: z.void(),
    output: GitWorktreeOverviewSchema
  })
}
