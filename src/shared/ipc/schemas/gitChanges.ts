import * as z from 'zod'

import { defineRoute } from '../define'

export const GitChangedFileKindSchema = z.enum([
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'untracked',
  'unmerged'
])
export type GitChangedFileKind = z.infer<typeof GitChangedFileKindSchema>

export const GitUndoStrategySchema = z.enum(['restore_head', 'unstage_and_trash', 'trash_untracked'])
export type GitUndoStrategy = z.infer<typeof GitUndoStrategySchema>

export const GitChangedFileSchema = z.strictObject({
  path: z.string().min(1),
  oldPath: z.string().min(1).optional(),
  indexStatus: z.string().length(1),
  worktreeStatus: z.string().length(1),
  kind: GitChangedFileKindSchema,
  hasStagedChanges: z.boolean(),
  hasUnstagedChanges: z.boolean(),
  hasMixedChanges: z.boolean(),
  undoStrategy: GitUndoStrategySchema
})
export type GitChangedFile = z.infer<typeof GitChangedFileSchema>

export const GitBranchInfoSchema = z.strictObject({
  name: z.string().min(1),
  fullRef: z.string().min(1),
  isCurrent: z.boolean(),
  isRemote: z.boolean(),
  checkedOutInOtherWorktree: z.boolean().optional()
})
export type GitBranchInfo = z.infer<typeof GitBranchInfoSchema>

export const GitStashEntrySchema = z.strictObject({
  ref: z.string().min(1),
  message: z.string(),
  createdAt: z.string().optional()
})
export type GitStashEntry = z.infer<typeof GitStashEntrySchema>

export const GitStashActionResultSchema = z.strictObject({
  ref: z.string().min(1)
})
export type GitStashActionResult = z.infer<typeof GitStashActionResultSchema>

export const GitChangesStatusSchema = z.strictObject({
  isGitRepo: z.boolean(),
  gitAvailable: z.boolean(),
  unavailableReason: z.enum(['not_found', 'macos_clt_missing']).optional(),
  repoRoot: z.string().optional(),
  kind: z.enum(['main', 'worktree']).optional(),
  branch: z.string().nullable(),
  headOid: z.string().nullable(),
  isUnborn: z.boolean(),
  isDetached: z.boolean(),
  upstream: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  mergeInProgress: z.boolean(),
  rebaseInProgress: z.boolean(),
  hasRemote: z.boolean(),
  defaultRemote: z.string().nullable(),
  files: z.array(GitChangedFileSchema),
  branches: z.array(GitBranchInfoSchema),
  stashes: z.array(GitStashEntrySchema).optional()
})
export type GitChangesStatus = z.infer<typeof GitChangesStatusSchema>

export const GitDiffSummaryReasonSchema = z.enum(['binary', 'too_large', 'too_many_lines', 'deleted_binary', 'missing'])
export type GitDiffSummaryReason = z.infer<typeof GitDiffSummaryReasonSchema>

export const GitFileDiffSchema = z.strictObject({
  path: z.string().min(1),
  oldPath: z.string().min(1).optional(),
  summaryOnly: z.boolean(),
  summaryReason: GitDiffSummaryReasonSchema.optional(),
  fileSizeBytes: z.number().int().nonnegative().optional(),
  lineCount: z.number().int().nonnegative().optional(),
  isUntracked: z.boolean(),
  isUnbornHead: z.boolean(),
  patch: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative()
})
export type GitFileDiff = z.infer<typeof GitFileDiffSchema>

export const GitPathSelectionSchema = z.strictObject({
  path: z.string().min(1),
  oldPath: z.string().min(1).optional()
})
export type GitPathSelection = z.infer<typeof GitPathSelectionSchema>

export const GitUndoResultSchema = z.strictObject({
  path: z.string().min(1),
  strategy: GitUndoStrategySchema,
  trashedPaths: z.array(z.string())
})
export type GitUndoResult = z.infer<typeof GitUndoResultSchema>

export const GitCommitResultSchema = z.strictObject({
  commitHash: z.string().min(1),
  shortHash: z.string().min(1),
  branch: z.string().nullable(),
  committedPaths: z.array(z.string())
})
export type GitCommitResult = z.infer<typeof GitCommitResultSchema>

export const GitPushResultSchema = z.strictObject({
  remote: z.string().min(1),
  branch: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string()
})
export type GitPushResult = z.infer<typeof GitPushResultSchema>

export const GitGenerateCommitMessageResultSchema = z.strictObject({
  message: z.string().min(1),
  truncated: z.boolean()
})
export type GitGenerateCommitMessageResult = z.infer<typeof GitGenerateCommitMessageResultSchema>

export const GitBranchSwitchDirtyStrategySchema = z.enum(['reject', 'carry', 'stash'])
export type GitBranchSwitchDirtyStrategy = z.infer<typeof GitBranchSwitchDirtyStrategySchema>

export const GitSwitchBranchResultSchema = z.strictObject({
  branch: z.string().min(1),
  created: z.boolean(),
  stashed: z.boolean().optional()
})
export type GitSwitchBranchResult = z.infer<typeof GitSwitchBranchResultSchema>

/** Main↔Renderer RPC routes for local Git status, diff, three-way undo, commit, push, and branch switching. */
export const gitChangesRequestSchemas = {
  'git.changes.status': defineRoute({
    input: z.strictObject({ workspaceId: z.string().min(1) }),
    output: GitChangesStatusSchema
  }),
  'git.changes.diff': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      path: z.string().min(1),
      oldPath: z.string().min(1).optional()
    }),
    output: GitFileDiffSchema
  }),
  'git.changes.undo': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      path: z.string().min(1),
      oldPath: z.string().min(1).optional()
    }),
    output: GitUndoResultSchema
  }),
  'git.changes.commit': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      message: z.string(),
      paths: z.array(GitPathSelectionSchema).min(1),
      allowMixedStaged: z.boolean().optional()
    }),
    output: GitCommitResultSchema
  }),
  'git.changes.push': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      remote: z.string().min(1).optional()
    }),
    output: GitPushResultSchema
  }),
  'git.changes.generate_commit_message': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      paths: z.array(GitPathSelectionSchema).min(1),
      modelId: z.string().min(1).optional()
    }),
    output: GitGenerateCommitMessageResultSchema
  }),
  'git.changes.switch_branch': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      branch: z.string().min(1),
      create: z.boolean().optional(),
      baseRef: z.string().min(1).optional(),
      dirtyStrategy: GitBranchSwitchDirtyStrategySchema.optional()
    }),
    output: GitSwitchBranchResultSchema
  }),
  'git.changes.stash_pop': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      ref: z.string().min(1)
    }),
    output: GitStashActionResultSchema
  }),
  'git.changes.stash_drop': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      ref: z.string().min(1)
    }),
    output: GitStashActionResultSchema
  })
}
