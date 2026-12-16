import * as z from 'zod'

import { oc } from '@cherrystudio/plugin-sdk/server'

export const PrMergeMethodSchema = z.enum(['squash', 'merge', 'rebase'])
export type PrMergeMethod = z.infer<typeof PrMergeMethodSchema>
export const StackedActionKindSchema = z.enum(['commit', 'push', 'commit_push', 'commit_push_pr'])
export const ReviewEventSchema = z.enum(['APPROVE', 'COMMENT', 'REQUEST_CHANGES'])

export const ExpectedGitHubRepoSchema = z.object({
  host: z.string().min(1),
  owner: z.string().min(1),
  repo: z.string().min(1)
})
export type ExpectedGitHubRepo = z.infer<typeof ExpectedGitHubRepoSchema>

export const GhAuthStatusSchema = z.object({
  installed: z.boolean(),
  authenticated: z.boolean(),
  binaryPath: z.string().nullable(),
  version: z.string().nullable(),
  host: z.string(),
  username: z.string().nullable(),
  error: z.string().optional()
})
export type GhAuthStatus = z.infer<typeof GhAuthStatusSchema>

export const PullRequestStateSchema = z.enum(['OPEN', 'CLOSED', 'MERGED'])
export const ReviewDecisionSchema = z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']).nullable()
export const CheckConclusionSchema = z.enum(['SUCCESS', 'FAILURE', 'PENDING', 'SKIPPED', 'CANCELLED', 'NEUTRAL'])

export const PullRequestSummarySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: PullRequestStateSchema,
  isDraft: z.boolean(),
  url: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  reviewDecision: ReviewDecisionSchema,
  checksTotal: z.number().int().nonnegative(),
  checksPassed: z.number().int().nonnegative(),
  checksFailed: z.number().int().nonnegative(),
  checksPending: z.number().int().nonnegative()
})
export type PullRequestSummary = z.infer<typeof PullRequestSummarySchema>

export const WorkspaceGitHubStatusSchema = z.object({
  isGitRepo: z.boolean(),
  isGitHubRepo: z.boolean(),
  host: z.string().optional(),
  owner: z.string().optional(),
  repo: z.string().optional(),
  branch: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  isDefaultBranch: z.boolean(),
  hasUpstream: z.boolean(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  dirtyCount: z.number().int().nonnegative(),
  workingTreeClean: z.boolean(),
  hasConflicts: z.boolean(),
  ghInstalled: z.boolean(),
  ghAuthenticated: z.boolean(),
  authError: z.string().optional(),
  prError: z.string().optional(),
  prDefaultDraft: z.boolean().optional(),
  prDefaultMergeMethod: PrMergeMethodSchema.optional(),
  pr: PullRequestSummarySchema.nullable()
})
export type WorkspaceGitHubStatus = z.infer<typeof WorkspaceGitHubStatusSchema>

export const PullRequestCheckSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  normalizedState: CheckConclusionSchema,
  detailsUrl: z.string().nullable(),
  runId: z.string().nullable(),
  jobId: z.string().optional(),
  workflowName: z.string().nullable()
})
export type PullRequestCheck = z.infer<typeof PullRequestCheckSchema>

export const PullRequestCommentSchema = z.object({
  id: z.string(),
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string().optional()
})
export type PullRequestComment = z.infer<typeof PullRequestCommentSchema>

export const PullRequestReviewSchema = z.object({
  id: z.string(),
  author: z.string(),
  state: z.string(),
  body: z.string(),
  submittedAt: z.string().optional()
})
export type PullRequestReview = z.infer<typeof PullRequestReviewSchema>

export const PullRequestThreadCommentSchema = z.object({
  id: z.string(),
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  diffHunk: z.string().optional(),
  url: z.string().optional()
})
export type PullRequestThreadComment = z.infer<typeof PullRequestThreadCommentSchema>

export const PullRequestReviewThreadSchema = z.object({
  id: z.string(),
  path: z.string(),
  line: z.number().int().positive().nullable(),
  startLine: z.number().int().positive().nullable(),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  comments: z.array(PullRequestThreadCommentSchema),
  commentsTruncated: z.boolean().optional()
})
export type PullRequestReviewThread = z.infer<typeof PullRequestReviewThreadSchema>

export const PullRequestDetailSchema = z.object({
  host: z.string().optional(),
  owner: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string(),
  state: PullRequestStateSchema,
  isDraft: z.boolean(),
  url: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  author: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  reviewDecision: ReviewDecisionSchema,
  checks: z.array(PullRequestCheckSchema),
  reviews: z.array(PullRequestReviewSchema),
  reviewThreads: z.array(PullRequestReviewThreadSchema),
  reviewThreadsError: z.string().optional(),
  reviewThreadsTruncated: z.boolean().optional(),
  allowedMergeMethods: z.array(PrMergeMethodSchema).optional(),
  comments: z.array(PullRequestCommentSchema)
})
export type PullRequestDetail = z.infer<typeof PullRequestDetailSchema>

export const MergePullRequestOutputSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['merged', 'queued', 'accepted']),
  branchDeleted: z.boolean().optional(),
  cleanupWarning: z.string().optional()
})
export type MergePullRequestOutput = z.infer<typeof MergePullRequestOutputSchema>

export const StackedActionOutputSchema = z.object({
  ok: z.boolean(),
  branch: z.string(),
  createdBranch: z.string().optional(),
  committed: z.boolean(),
  pushed: z.boolean(),
  prUrl: z.string().optional(),
  prNumber: z.number().int().positive().optional(),
  summary: z.string()
})
export type StackedActionOutput = z.infer<typeof StackedActionOutputSchema>

export const githubRpcContract = {
  auth: {
    status: oc.input(z.object({})).output(GhAuthStatusSchema)
  },
  workspace: {
    status: oc
      .input(
        z.object({
          workspacePath: z.string().min(1)
        })
      )
      .output(WorkspaceGitHubStatusSchema)
  },
  pr: {
    detail: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          number: z.number().int().positive().optional()
        })
      )
      .output(PullRequestDetailSchema.nullable()),
    checkLog: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          runId: z.string().min(1),
          jobId: z.string().min(1).optional(),
          jobName: z.string().optional()
        })
      )
      .output(
        z.object({
          log: z.string(),
          truncated: z.boolean(),
          scope: z.enum(['job', 'run'])
        })
      ),
    review: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          number: z.number().int().positive(),
          event: ReviewEventSchema,
          body: z.string().optional(),
          expectedRepo: ExpectedGitHubRepoSchema.optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    comment: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          number: z.number().int().positive(),
          body: z.string().trim().min(1),
          expectedRepo: ExpectedGitHubRepoSchema.optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    replyThread: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          number: z.number().int().positive(),
          threadId: z.string().min(1),
          body: z.string().trim().min(1),
          expectedRepo: ExpectedGitHubRepoSchema.optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    resolveThread: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          threadId: z.string().min(1),
          resolved: z.boolean(),
          expectedRepo: ExpectedGitHubRepoSchema.optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    merge: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          number: z.number().int().positive(),
          method: PrMergeMethodSchema,
          deleteBranch: z.boolean().optional(),
          expectedRepo: ExpectedGitHubRepoSchema.optional()
        })
      )
      .output(MergePullRequestOutputSchema)
  },
  action: {
    runStacked: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          action: StackedActionKindSchema,
          expectedBranch: z.string().optional(),
          commitMessage: z.string().optional(),
          prTitle: z.string().optional(),
          prBody: z.string().optional(),
          draft: z.boolean().optional(),
          baseBranch: z.string().optional(),
          featureBranch: z.boolean().optional(),
          branchPrefix: z.string().optional()
        })
      )
      .output(StackedActionOutputSchema),
    pull: oc
      .input(
        z.object({
          workspacePath: z.string().min(1)
        })
      )
      .output(
        z.object({
          ok: z.boolean(),
          summary: z.string()
        })
      )
  }
}

export type GitHubRpcContract = typeof githubRpcContract
