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

export const GitHubItemTargetSchema = ExpectedGitHubRepoSchema.extend({ number: z.int().positive() })
export type GitHubItemTarget = z.infer<typeof GitHubItemTargetSchema>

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
export type PullRequestState = z.infer<typeof PullRequestStateSchema>
export const ReviewDecisionSchema = z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']).nullable()
export type ReviewDecision = z.infer<typeof ReviewDecisionSchema>
export const CheckConclusionSchema = z.enum(['SUCCESS', 'FAILURE', 'PENDING', 'SKIPPED', 'CANCELLED', 'NEUTRAL'])

export const AccountPrCategorySchema = z.enum(['authored', 'review_requested', 'assigned', 'mentioned', 'other'])
export type AccountPrCategory = z.infer<typeof AccountPrCategorySchema>
export const AccountPrFilterSchema = z.enum(['all', 'authored', 'review_requested', 'assigned', 'mentioned'])
export type AccountPrFilter = z.infer<typeof AccountPrFilterSchema>
export const AccountPrStateFilterSchema = z.enum(['OPEN', 'MERGED', 'CLOSED', 'ALL'])
export type AccountPrStateFilter = z.infer<typeof AccountPrStateFilterSchema>
export const AccountPrSortSchema = z.enum(['updated', 'created', 'comments'])
export type AccountPrSort = z.infer<typeof AccountPrSortSchema>
export const AccountPrDraftFilterSchema = z.enum(['all', 'only', 'hide'])
export const AccountPrReviewFilterSchema = z.enum(['all', 'APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', 'NONE'])
export const AccountPrChecksFilterSchema = z.enum(['all', 'SUCCESS', 'FAILURE', 'PENDING'])

export const PrLabelSchema = z.object({
  name: z.string(),
  color: z.string()
})
export type PrLabel = z.infer<typeof PrLabelSchema>

export const PrReactionContentSchema = z.enum([
  'THUMBS_UP',
  'THUMBS_DOWN',
  'LAUGH',
  'HOORAY',
  'CONFUSED',
  'HEART',
  'ROCKET',
  'EYES'
])
export type PrReactionContent = z.infer<typeof PrReactionContentSchema>

export const PrReactionGroupSchema = z.object({
  content: PrReactionContentSchema,
  count: z.number().int().nonnegative(),
  viewerHasReacted: z.boolean()
})
export type PrReactionGroup = z.infer<typeof PrReactionGroupSchema>

export const PrDiffSideSchema = z.enum(['LEFT', 'RIGHT'])
export type PrDiffSide = z.infer<typeof PrDiffSideSchema>

export const PrFileViewedStateSchema = z.enum(['VIEWED', 'UNVIEWED', 'DISMISSED'])
export type PrFileViewedState = z.infer<typeof PrFileViewedStateSchema>

export const PrReviewerSchema = z.object({
  login: z.string(),
  avatarUrl: z.string().nullable(),
  state: z.string().nullable()
})
export type PrReviewer = z.infer<typeof PrReviewerSchema>

export const PrChangedFileSchema = z.object({
  path: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changeType: z.string(),
  viewerViewedState: PrFileViewedStateSchema.optional()
})
export type PrChangedFile = z.infer<typeof PrChangedFileSchema>

const ChecksStateSchema = z.enum(['SUCCESS', 'FAILURE', 'PENDING', 'NONE'])

export const PullRequestSummarySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: PullRequestStateSchema,
  isDraft: z.boolean(),
  mergeable: z.string().optional(),
  mergeStateStatus: z.string().optional(),
  isInMergeQueue: z.boolean().optional(),
  url: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  reviewDecision: ReviewDecisionSchema,
  checksState: ChecksStateSchema.optional(),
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
  targetBranch: z.string().nullable().optional(),
  isDefaultBranch: z.boolean(),
  hasUpstream: z.boolean(),
  publishedBranch: z.boolean().optional(),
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
  workflowName: z.string().nullable(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
  description: z.string().nullable().optional()
})
export type PullRequestCheck = z.infer<typeof PullRequestCheckSchema>

export const PullRequestCommentSchema = z.object({
  id: z.string(),
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string().optional(),
  authorAvatarUrl: z.string().nullable().optional(),
  isBot: z.boolean().optional(),
  viewerCanUpdate: z.boolean().optional(),
  reactions: z.array(PrReactionGroupSchema).optional()
})
export type PullRequestComment = z.infer<typeof PullRequestCommentSchema>

export const PullRequestReviewSchema = z.object({
  id: z.string(),
  author: z.string(),
  state: z.string(),
  body: z.string(),
  submittedAt: z.string().nullable().optional(),
  authorAvatarUrl: z.string().nullable().optional(),
  isBot: z.boolean().optional()
})
export type PullRequestReview = z.infer<typeof PullRequestReviewSchema>

export const PullRequestThreadCommentSchema = z.object({
  id: z.string(),
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  diffHunk: z.string().optional(),
  url: z.string().optional(),
  authorAvatarUrl: z.string().nullable().optional(),
  isBot: z.boolean().optional(),
  viewerCanUpdate: z.boolean().optional(),
  reactions: z.array(PrReactionGroupSchema).optional()
})
export type PullRequestThreadComment = z.infer<typeof PullRequestThreadCommentSchema>

export const PullRequestReviewThreadSchema = z.object({
  id: z.string(),
  path: z.string(),
  line: z.number().int().positive().nullable(),
  startLine: z.number().int().positive().nullable(),
  side: PrDiffSideSchema.optional(),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  comments: z.array(PullRequestThreadCommentSchema),
  commentsTruncated: z.boolean().optional()
})
export type PullRequestReviewThread = z.infer<typeof PullRequestReviewThreadSchema>

const PrArtifactsInputSchema = z.strictObject({
  ...ExpectedGitHubRepoSchema.shape,
  credential: z.string().min(1),
  number: z.number().int().positive(),
  headRefOid: z
    .string()
    .regex(/^[0-9a-f]{40}$/i)
    .optional()
})
export type PrArtifactsInput = z.infer<typeof PrArtifactsInputSchema>

const PrArtifactSchema = z.object({
  number: z.number().int().positive(),
  name: z.string(),
  type: z.string(),
  body: z.string(),
  commitOid: z.string().nullable(),
  author: z.string().nullable()
})
export type PrArtifact = z.infer<typeof PrArtifactSchema>

const PrArtifactsResultSchema = z.object({
  reports: z.array(PrArtifactSchema),
  failedQuery: z.enum(['revision', 'all']).optional()
})
export type PrArtifactsResult = z.infer<typeof PrArtifactsResultSchema>

export const PullRequestDetailSchema = z.object({
  host: z.string().optional(),
  owner: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string(),
  state: PullRequestStateSchema,
  isDraft: z.boolean(),
  isInMergeQueue: z.boolean().optional(),
  url: z.string(),
  headRefName: z.string(),
  headRefOid: z.string().optional(),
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
  viewerIsAdmin: z.boolean().optional(),
  viewerLogin: z.string().nullable().optional(),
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

export const AccountPullRequestItemSchema = z.object({
  id: z.string(),
  owner: z.string(),
  repo: z.string(),
  nameWithOwner: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: PullRequestStateSchema,
  isDraft: z.boolean(),
  isInMergeQueue: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  baseRefName: z.string(),
  headRefName: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  reviewDecision: ReviewDecisionSchema,
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  labels: z.array(PrLabelSchema),
  requestedReviewers: z.array(PrReviewerSchema),
  checksState: ChecksStateSchema,
  checksTotal: z.number().int().nonnegative(),
  checksPassed: z.number().int().nonnegative(),
  checksFailed: z.number().int().nonnegative(),
  checksPending: z.number().int().nonnegative(),
  commentsCount: z.number().int().nonnegative().default(0),
  categories: z.array(AccountPrCategorySchema)
})
export type AccountPullRequestItem = z.infer<typeof AccountPullRequestItemSchema>

export const AccountPullRequestInboxSchema = z.object({
  viewerLogin: z.string().nullable(),
  viewerAvatarUrl: z.string().nullable(),
  repositories: z.array(z.string()).default([]),
  items: z.array(AccountPullRequestItemSchema),
  totalCount: z.number().int().nonnegative().optional(),
  hasNextPage: z.boolean().default(false),
  endCursor: z.string().nullable().default(null),
  partialFailures: z.array(z.object({ category: AccountPrCategorySchema, message: z.string() })).optional(),
  counts: z.object({
    authored: z.number().int().nonnegative(),
    review_requested: z.number().int().nonnegative(),
    assigned: z.number().int().nonnegative(),
    mentioned: z.number().int().nonnegative()
  })
})
export type AccountPullRequestInbox = z.infer<typeof AccountPullRequestInboxSchema>

export const PrCommitSummarySchema = z.object({
  oid: z.string(),
  messageHeadline: z.string(),
  committedDate: z.string(),
  author: z.string()
})
export type PrCommitSummary = z.infer<typeof PrCommitSummarySchema>

export const PrChecksSummarySchema = z.object({
  state: ChecksStateSchema,
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  truncated: z.boolean().optional()
})
export type PrChecksSummary = z.infer<typeof PrChecksSummarySchema>

export const PrDetailSeedSchema = z.object({
  title: z.string(),
  state: PullRequestStateSchema,
  isDraft: z.boolean(),
  isInMergeQueue: z.boolean().optional(),
  url: z.string().optional(),
  headRefName: z.string().optional(),
  baseRefName: z.string().optional(),
  author: z.string().optional(),
  authorAvatarUrl: z.string().nullable().optional(),
  updatedAt: z.string().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  changedFiles: z.number().int().nonnegative().optional(),
  mergeable: z.string().optional(),
  mergeStateStatus: z.string().optional(),
  reviewDecision: ReviewDecisionSchema.optional(),
  labels: z.array(PrLabelSchema).optional(),
  checksSummary: PrChecksSummarySchema.optional()
})
export type PrDetailSeed = z.infer<typeof PrDetailSeedSchema>

export const AccountPullRequestOverviewSchema = z.object({
  host: z.string().optional(),
  owner: z.string(),
  repo: z.string(),
  nameWithOwner: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string(),
  state: PullRequestStateSchema,
  isDraft: z.boolean(),
  isInMergeQueue: z.boolean().optional(),
  url: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  updatedAt: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  reviewDecision: ReviewDecisionSchema,
  labels: z.array(PrLabelSchema),
  reviewers: z.array(PrReviewerSchema),
  requestedReviewers: z.array(PrReviewerSchema).default([]),
  checksSummary: PrChecksSummarySchema.optional(),
  commentsCount: z.number().int().nonnegative().default(0),
  reviewsCount: z.number().int().nonnegative().default(0),
  reviewThreadsCount: z.number().int().nonnegative().default(0),
  unresolvedReviewThreadsCount: z.number().int().nonnegative().default(0),
  commitsCount: z.number().int().nonnegative().default(0),
  id: z.string().default(''),
  baseRefOid: z.string().default(''),
  headRefOid: z.string().default(''),
  headRefExists: z.boolean().default(true),
  isCrossRepository: z.boolean().default(false),
  viewerLogin: z.string().nullable().default(null),
  viewerCanWrite: z.boolean().default(false),
  viewerIsAdmin: z.boolean().optional(),
  viewerCanUpdate: z.boolean().default(false),
  viewerCanUpdateBranch: z.boolean().default(false),
  viewerCanEnableAutoMerge: z.boolean().default(false),
  viewerCanDisableAutoMerge: z.boolean().default(false),
  autoMerge: z
    .object({
      method: PrMergeMethodSchema.nullable(),
      enabledBy: z.string().nullable()
    })
    .nullable()
    .default(null),
  allowedMergeMethods: z.array(PrMergeMethodSchema).default(['merge', 'squash', 'rebase'])
})
export type AccountPullRequestOverview = z.infer<typeof AccountPullRequestOverviewSchema>

export const AccountPullRequestTimelineSchema = z.object({
  host: z.string().optional(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  viewerLogin: z.string().nullable().optional(),
  commits: z.array(PrCommitSummarySchema),
  reviews: z.array(PullRequestReviewSchema),
  comments: z.array(PullRequestCommentSchema),
  reviewThreads: z.array(PullRequestReviewThreadSchema)
})
export type AccountPullRequestTimeline = z.infer<typeof AccountPullRequestTimelineSchema>

export const AccountPullRequestChecksSchema = z.object({
  host: z.string().optional(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  checks: z.array(PullRequestCheckSchema),
  checksSummary: PrChecksSummarySchema.optional()
})
export type AccountPullRequestChecks = z.infer<typeof AccountPullRequestChecksSchema>

export const AccountPullRequestFilesSchema = z.object({
  host: z.string().optional(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  baseRefOid: z.string(),
  headRefOid: z.string(),
  files: z.array(PrChangedFileSchema)
})
export type AccountPullRequestFiles = z.infer<typeof AccountPullRequestFilesSchema>

export const AccountPullRequestDetailSchema = PullRequestDetailSchema.extend({
  owner: z.string(),
  repo: z.string(),
  nameWithOwner: z.string(),
  authorAvatarUrl: z.string().nullable(),
  updatedAt: z.string(),
  labels: z.array(PrLabelSchema),
  reviewers: z.array(PrReviewerSchema),
  requestedReviewers: z.array(PrReviewerSchema).default([]),
  checksSummary: PrChecksSummarySchema.optional(),
  files: z.array(PrChangedFileSchema),
  commits: z.array(PrCommitSummarySchema).default([]),
  id: z.string().default(''),
  baseRefOid: z.string().default(''),
  headRefOid: z.string().default(''),
  headRefExists: z.boolean().default(true),
  isCrossRepository: z.boolean().default(false),
  viewerLogin: z.string().nullable().default(null),
  viewerCanWrite: z.boolean().default(false),
  viewerCanUpdate: z.boolean().default(false),
  viewerCanUpdateBranch: z.boolean().default(false),
  viewerCanEnableAutoMerge: z.boolean().default(false),
  viewerCanDisableAutoMerge: z.boolean().default(false),
  autoMerge: z
    .object({
      method: PrMergeMethodSchema.nullable(),
      enabledBy: z.string().nullable()
    })
    .nullable()
    .default(null),
  allowedMergeMethods: z.array(PrMergeMethodSchema).default(['merge', 'squash', 'rebase'])
})
export type AccountPullRequestDetail = z.infer<typeof AccountPullRequestDetailSchema>

export const PrUserCandidateSchema = z.object({
  login: z.string(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable()
})
export type PrUserCandidate = z.infer<typeof PrUserCandidateSchema>

export const PrLabelCandidateSchema = PrLabelSchema.extend({
  description: z.string().nullable()
})
export type PrLabelCandidate = z.infer<typeof PrLabelCandidateSchema>

export const PrDraftReviewCommentSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  side: PrDiffSideSchema,
  startLine: z.number().int().positive().optional(),
  startSide: PrDiffSideSchema.optional(),
  body: z.string().trim().min(1)
})
export type PrDraftReviewComment = z.infer<typeof PrDraftReviewCommentSchema>

const GITHUB_NODE_ID = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_=-]+$/)

export const AccountIssueScopeSchema = z.enum(['involves', 'assigned', 'authored', 'mentioned', 'repo'])
export type AccountIssueScope = z.infer<typeof AccountIssueScopeSchema>
export const AccountIssueStateFilterSchema = z.enum(['OPEN', 'CLOSED', 'ALL'])
export type AccountIssueStateFilter = z.infer<typeof AccountIssueStateFilterSchema>
export const AccountIssueSortSchema = z.enum(['updated', 'created', 'comments'])
export type AccountIssueSort = z.infer<typeof AccountIssueSortSchema>

export const IssueAssigneeSchema = z.object({
  login: z.string(),
  avatarUrl: z.string().nullable()
})
export type IssueAssignee = z.infer<typeof IssueAssigneeSchema>

export const AccountIssueItemSchema = z.object({
  id: z.string(),
  owner: z.string(),
  repo: z.string(),
  nameWithOwner: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED']),
  stateReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  assignees: z.array(IssueAssigneeSchema),
  labels: z.array(PrLabelSchema),
  commentsCount: z.number().int().nonnegative()
})
export type AccountIssueItem = z.infer<typeof AccountIssueItemSchema>

export const AccountIssueListSchema = z.object({
  viewerLogin: z.string().nullable(),
  viewerAvatarUrl: z.string().nullable(),
  repositories: z.array(z.string()),
  totalCount: z.number().int().nonnegative(),
  items: z.array(AccountIssueItemSchema)
})
export type AccountIssueList = z.infer<typeof AccountIssueListSchema>

export const IssueCommentSchema = z.object({
  id: z.string(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string().optional()
})
export type IssueComment = z.infer<typeof IssueCommentSchema>

export const AccountIssueDetailSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  nameWithOwner: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED']),
  stateReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  assignees: z.array(IssueAssigneeSchema),
  labels: z.array(PrLabelSchema),
  comments: z.array(IssueCommentSchema)
})
export type AccountIssueDetail = z.infer<typeof AccountIssueDetailSchema>

export const AccountIssueOverviewSchema = AccountIssueDetailSchema.extend({
  commentsCount: z.number().int().nonnegative(),
  commentsHasNextPage: z.boolean(),
  commentsEndCursor: z.string().nullable()
})
export type AccountIssueOverview = z.infer<typeof AccountIssueOverviewSchema>

export const AccountIssueCommentsPageSchema = z.object({
  comments: z.array(IssueCommentSchema),
  totalCount: z.number().int().nonnegative(),
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable()
})
export type AccountIssueCommentsPage = z.infer<typeof AccountIssueCommentsPageSchema>

export const AccountRepoItemSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  nameWithOwner: z.string(),
  ownerAvatarUrl: z.string().nullable().optional(),
  description: z.string().nullable(),
  isPrivate: z.boolean(),
  isArchived: z.boolean(),
  defaultBranch: z.string().nullable(),
  pushedAt: z.string().nullable(),
  url: z.string(),
  localPath: z.string(),
  isCloned: z.boolean()
})
export type AccountRepoItem = z.infer<typeof AccountRepoItemSchema>

export const AccountRepoListSchema = z.object({
  viewerLogin: z.string().nullable(),
  host: z.string(),
  reposRoot: z.string(),
  items: z.array(AccountRepoItemSchema),
  hasMore: z.boolean().optional(),
  endCursor: z.string().nullable().optional(),
  stale: z.boolean().optional()
})
export type AccountRepoList = z.infer<typeof AccountRepoListSchema>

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

export const inboxDetailInput = z.strictObject({
  host: z.string().min(1).optional(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  number: z.number().int().positive()
})

export const githubRpcContract = {
  auth: {
    status: oc.input(z.strictObject({})).output(GhAuthStatusSchema)
  },
  workspace: {
    status: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          sessionId: z.string().optional(),
          force: z.boolean().optional()
        })
      )
      .output(WorkspaceGitHubStatusSchema)
  },
  pr: {
    detail: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          number: z.number().int().positive().optional(),
          sessionId: z.string().optional(),
          expectedRepo: ExpectedGitHubRepoSchema.optional(),
          force: z.boolean().optional()
        })
      )
      .output(PullRequestDetailSchema.nullable()),
    overview: oc.input(inboxDetailInput).output(AccountPullRequestOverviewSchema.nullable()),
    timeline: oc.input(inboxDetailInput).output(AccountPullRequestTimelineSchema.nullable()),
    checks: oc.input(inboxDetailInput).output(AccountPullRequestChecksSchema.nullable()),
    files: oc.input(inboxDetailInput).output(AccountPullRequestFilesSchema.nullable()),
    artifactCredential: oc.input(z.object({ host: z.string().min(1) })).output(z.string()),
    artifacts: oc.input(PrArtifactsInputSchema).output(PrArtifactsResultSchema),
    checkLog: oc
      .input(
        z.object({
          workspacePath: z.string().min(1).optional(),
          host: z.string().min(1).optional(),
          owner: z.string().min(1).optional(),
          repo: z.string().min(1).optional(),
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
          expectedRepo: ExpectedGitHubRepoSchema.optional(),
          bypassBranchProtection: z.boolean().optional()
        })
      )
      .output(MergePullRequestOutputSchema)
  },
  action: {
    runStacked: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          sessionId: z.string().optional(),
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
  },
  inbox: {
    list: oc
      .input(
        z.strictObject({
          query: z.string().optional(),
          filter: AccountPrFilterSchema.optional(),
          state: AccountPrStateFilterSchema.optional(),
          sort: AccountPrSortSchema.optional(),
          repo: z.string().optional(),
          author: z.string().optional(),
          labels: z.array(z.string()).max(10).optional(),
          draft: AccountPrDraftFilterSchema.optional(),
          review: AccountPrReviewFilterSchema.optional(),
          checks: AccountPrChecksFilterSchema.optional(),
          limit: z.number().int().min(1).max(50).optional(),
          cursor: z.string().optional()
        })
      )
      .output(AccountPullRequestInboxSchema),
    detail: oc.input(inboxDetailInput).output(AccountPullRequestDetailSchema.nullable()),
    diff: oc
      .input(
        z.strictObject({
          host: z.string().min(1).optional(),
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          commitOid: z
            .string()
            .regex(/^[0-9a-f]{7,40}$/i)
            .optional(),
          baseRefOid: z
            .string()
            .regex(/^[0-9a-f]{40}$/i)
            .optional(),
          headRefOid: z
            .string()
            .regex(/^[0-9a-f]{40}$/i)
            .optional()
        })
      )
      .output(
        z.object({
          diff: z.string(),
          truncated: z.boolean(),
          commitOid: z.string().optional()
        })
      ),
    review: oc
      .input(
        z.object({
          host: z.string().min(1).optional(),
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          event: ReviewEventSchema,
          body: z.string().optional(),
          comments: z.array(PrDraftReviewCommentSchema).max(100).optional(),
          commitId: z
            .string()
            .regex(/^[0-9a-f]{40}$/i)
            .optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    comment: oc
      .input(
        z.object({
          host: z.string().min(1).optional(),
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          body: z.string().trim().min(1)
        })
      )
      .output(z.object({ ok: z.boolean() })),
    replyThread: oc
      .input(
        z.object({
          host: z.string().min(1).optional(),
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          threadId: z.string().min(1),
          body: z.string().trim().min(1)
        })
      )
      .output(z.object({ ok: z.boolean() })),
    resolveThread: oc
      .input(
        z.object({
          host: z.string().min(1).optional(),
          threadId: z.string().min(1),
          resolved: z.boolean()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    update: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          title: z.string().trim().min(1).max(256).optional(),
          body: z.string().max(65_536).optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    setReviewer: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          login: z.string().min(1),
          requested: z.boolean()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    setLabel: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          label: z.string().min(1),
          added: z.boolean()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    reviewerCandidates: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          query: z.string().max(100).optional()
        })
      )
      .output(z.array(PrUserCandidateSchema)),
    labelCandidates: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1)
        })
      )
      .output(z.array(PrLabelCandidateSchema)),
    updateBranch: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          method: z.enum(['MERGE', 'REBASE'])
        })
      )
      .output(z.object({ ok: z.boolean() })),
    setAutoMerge: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          enabled: z.boolean(),
          method: PrMergeMethodSchema.optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    revert: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive()
        })
      )
      .output(z.object({ number: z.number().int().positive(), url: z.string() })),
    deleteBranch: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          headRefName: z.string().min(1)
        })
      )
      .output(z.object({ ok: z.boolean() })),
    editComment: oc
      .input(
        z.object({
          commentId: GITHUB_NODE_ID,
          kind: z.enum(['issue', 'review']),
          body: z.string().trim().min(1).max(65_536)
        })
      )
      .output(z.object({ ok: z.boolean() })),
    react: oc
      .input(
        z.object({
          subjectId: GITHUB_NODE_ID,
          content: PrReactionContentSchema,
          add: z.boolean()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    setFileViewed: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          path: z.string().min(1),
          viewed: z.boolean()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    merge: oc
      .input(
        z.object({
          host: z.string().min(1).optional(),
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          method: PrMergeMethodSchema,
          deleteBranch: z.boolean().optional(),
          headRefName: z.string().optional(),
          headRefOid: z
            .string()
            .regex(/^[0-9a-f]{40}$/i)
            .optional(),
          bypassBranchProtection: z.boolean().optional()
        })
      )
      .output(MergePullRequestOutputSchema),
    setDraft: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          draft: z.boolean()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    setState: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          state: z.enum(['OPEN', 'CLOSED']),
          comment: z.string().trim().min(1).optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    matchLocalWorkspaces: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          workspacePaths: z.array(z.string().min(1)).max(200)
        })
      )
      .output(
        z.object({
          matches: z.array(z.object({ path: z.string(), remoteName: z.string() }))
        })
      ),
    cloneRepo: oc
      .input(z.object({ owner: z.string().min(1), repo: z.string().min(1), operationId: z.string().min(1).optional() }))
      .output(z.object({ path: z.string(), reused: z.boolean() }))
  },
  repos: {
    list: oc
      .input(
        z.object({
          query: z.string().optional(),
          limit: z.number().int().min(1).max(100).optional(),
          cursor: z.string().min(1).optional(),
          force: z.boolean().optional()
        })
      )
      .output(AccountRepoListSchema),
    preflightClone: oc
      .input(z.object({ owner: z.string().min(1), repo: z.string().min(1) }))
      .output(
        z.discriminatedUnion('status', [
          z.object({ status: z.literal('ready'), path: z.string() }),
          z.object({ status: z.literal('clone'), targetPath: z.string() })
        ])
      ),
    clone: oc
      .input(z.object({ owner: z.string().min(1), repo: z.string().min(1), operationId: z.string().min(1).optional() }))
      .output(z.object({ path: z.string(), reused: z.boolean() }))
  },
  issues: {
    list: oc
      .input(
        z.strictObject({
          query: z.string().optional(),
          scope: AccountIssueScopeSchema.optional(),
          repo: z.string().optional(),
          state: AccountIssueStateFilterSchema.optional(),
          sort: AccountIssueSortSchema.optional(),
          label: z.string().optional(),
          limit: z.number().int().min(1).max(50).optional(),
          cursor: z.string().optional()
        })
      )
      .output(AccountIssueListSchema),
    detail: oc
      .input(
        z.strictObject({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive()
        })
      )
      .output(AccountIssueDetailSchema.nullable()),
    overview: oc
      .input(
        z.strictObject({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive()
        })
      )
      .output(AccountIssueOverviewSchema.nullable()),
    comments: oc
      .input(
        z.strictObject({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          after: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(100).optional()
        })
      )
      .output(AccountIssueCommentsPageSchema),
    comment: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          body: z.string().trim().min(1)
        })
      )
      .output(z.object({ ok: z.boolean() })),
    setState: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          state: z.enum(['OPEN', 'CLOSED']),
          reason: z.enum(['completed', 'not_planned']).optional()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    toggleAssignee: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          login: z.string().min(1),
          assigned: z.boolean()
        })
      )
      .output(z.object({ ok: z.boolean() })),
    toggleLabel: oc
      .input(
        z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          label: z.string().min(1),
          added: z.boolean()
        })
      )
      .output(z.object({ ok: z.boolean() }))
  }
}

export type GitHubRpcContract = typeof githubRpcContract
