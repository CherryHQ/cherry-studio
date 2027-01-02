import { summarizeChecks } from '../../review'
import type { ReviewModel } from '../../server/pageContract'
import type {
  AccountIssueDetail,
  AccountIssueOverview,
  AccountPullRequestChecks,
  AccountPullRequestDetail,
  AccountPullRequestFiles,
  AccountPullRequestItem,
  AccountPullRequestOverview,
  AccountPullRequestTimeline,
  PrMergeMethod
} from '../../server/rpcContract'

export function reviewModel(
  overrides: Partial<AccountPullRequestDetail> = {},
  prDefaultMergeMethod: PrMergeMethod = 'squash'
): ReviewModel {
  const host = overrides.host ?? 'github.com'
  const owner = overrides.owner ?? 'CherryHQ'
  const repo = overrides.repo ?? 'cherry-studio'
  const number = overrides.number ?? 50
  const pullRequest = makePrDetail(number, {
    host,
    owner,
    repo,
    nameWithOwner: owner + '/' + repo,
    headRefOid: 'a'.repeat(40),
    baseRefOid: 'b'.repeat(40),
    title: 'Test PR',
    url: 'https://' + host + '/' + owner + '/' + repo + '/pull/' + number,
    headRefName: 'feat/ui',
    allowedMergeMethods: ['squash', 'rebase'],
    checks: [
      {
        id: '100:200:0',
        name: 'test',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        normalizedState: 'FAILURE',
        detailsUrl: 'https://github.com/CherryHQ/cherry-studio/actions/runs/100/job/200',
        runId: '100',
        jobId: '200',
        workflowName: 'CI'
      }
    ],
    reviews: [],
    reviewThreads: [],
    comments: [],

    ...overrides
  })
  return {
    host,
    owner,
    repo,
    number,
    pullRequest,
    headRefOid: pullRequest.headRefOid,
    baseRefOid: pullRequest.baseRefOid,
    files: [],
    truncated: false,
    prDefaultMergeMethod
  }
}

export function makePrItem(number: number, overrides?: Partial<AccountPullRequestItem>): AccountPullRequestItem {
  return {
    id: `PR_${number}`,
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    nameWithOwner: 'CherryHQ/cherry-studio',
    number,
    title: `Pull Request ${number}`,
    url: `https://github.com/CherryHQ/cherry-studio/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    baseRefName: 'main',
    headRefName: `feat/${number}`,
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    author: 'alice',
    authorAvatarUrl: null,
    reviewDecision: null,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    labels: [],
    requestedReviewers: [],
    checksState: 'SUCCESS',
    checksTotal: 1,
    checksPassed: 1,
    checksFailed: 0,
    checksPending: 0,
    commentsCount: 0,
    categories: ['authored'],
    ...overrides
  }
}

export function makePrDetail(number: number, overrides?: Partial<AccountPullRequestDetail>): AccountPullRequestDetail {
  return {
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    nameWithOwner: 'CherryHQ/cherry-studio',
    number,
    title: `Pull Request ${number}`,
    body: '',
    state: 'OPEN',
    isDraft: false,
    url: `https://github.com/CherryHQ/cherry-studio/pull/${number}`,
    headRefName: `feat/${number}`,
    baseRefName: 'main',
    author: 'alice',
    authorAvatarUrl: null,
    updatedAt: '2026-12-02T00:00:00Z',
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    labels: [],
    reviewers: [],
    requestedReviewers: [],
    files: [{ path: 'src/a.ts', additions: 5, deletions: 1, changeType: 'MODIFIED', viewerViewedState: 'UNVIEWED' }],
    commits: [
      { oid: '1'.repeat(40), messageHeadline: 'feat: initial', committedDate: '2026-12-02T00:00:00Z', author: 'alice' }
    ],
    checks: [
      {
        id: 'chk-1',
        name: 'ci',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        normalizedState: 'SUCCESS',
        detailsUrl: null,
        runId: null,
        workflowName: null
      }
    ],
    reviews: [],
    reviewThreads: [],
    comments: [],
    id: `PR_${number}`,
    baseRefOid: '0'.repeat(40),
    headRefOid: '1'.repeat(40),
    headRefExists: true,
    isCrossRepository: false,
    viewerLogin: 'alice',
    viewerCanWrite: true,
    viewerCanUpdate: true,
    viewerCanUpdateBranch: false,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    autoMerge: null,
    allowedMergeMethods: ['squash', 'merge', 'rebase'],
    ...overrides
  }
}

export function makeIssueDetail(number: number, overrides?: Partial<AccountIssueDetail>): AccountIssueDetail {
  return {
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    nameWithOwner: 'CherryHQ/cherry-studio',
    number,
    title: `Issue ${number}`,
    body: 'Issue body',
    url: `https://github.com/CherryHQ/cherry-studio/issues/${number}`,
    state: 'OPEN',
    stateReason: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    author: 'alice',
    authorAvatarUrl: null,
    assignees: [],
    labels: [],
    comments: [],
    ...overrides
  }
}

export function toPrOverview(detail: AccountPullRequestDetail): AccountPullRequestOverview {
  const checksSummary =
    detail.checksSummary ??
    (() => {
      const s = summarizeChecks(detail.checks)
      return { state: s.overallState, total: s.total, passed: s.passed, failed: s.failed, pending: s.pending }
    })()
  return {
    host: detail.host,
    owner: detail.owner,
    repo: detail.repo,
    nameWithOwner: detail.nameWithOwner,
    number: detail.number,
    title: detail.title,
    body: detail.body,
    state: detail.state,
    isDraft: detail.isDraft,
    isInMergeQueue: detail.isInMergeQueue,
    url: detail.url,
    headRefName: detail.headRefName,
    baseRefName: detail.baseRefName,
    author: detail.author,
    authorAvatarUrl: detail.authorAvatarUrl,
    updatedAt: detail.updatedAt,
    additions: detail.additions,
    deletions: detail.deletions,
    changedFiles: detail.changedFiles,
    mergeable: detail.mergeable,
    mergeStateStatus: detail.mergeStateStatus,
    reviewDecision: detail.reviewDecision,
    labels: detail.labels,
    reviewers: detail.reviewers,
    requestedReviewers: detail.requestedReviewers,
    checksSummary,
    commentsCount: detail.comments.length,
    reviewsCount: detail.reviews.length,
    reviewThreadsCount: detail.reviewThreads.length,
    unresolvedReviewThreadsCount: detail.reviewThreads.filter((t) => !t.isResolved).length,
    commitsCount: detail.commits.length,
    id: detail.id,
    baseRefOid: detail.baseRefOid,
    headRefOid: detail.headRefOid,
    headRefExists: detail.headRefExists,
    isCrossRepository: detail.isCrossRepository,
    viewerLogin: detail.viewerLogin,
    viewerCanWrite: detail.viewerCanWrite,
    viewerIsAdmin: detail.viewerIsAdmin,
    viewerCanUpdate: detail.viewerCanUpdate,
    viewerCanUpdateBranch: detail.viewerCanUpdateBranch,
    viewerCanEnableAutoMerge: detail.viewerCanEnableAutoMerge,
    viewerCanDisableAutoMerge: detail.viewerCanDisableAutoMerge,
    autoMerge: detail.autoMerge,
    allowedMergeMethods: detail.allowedMergeMethods
  }
}

export function toPrTimeline(detail: AccountPullRequestDetail): AccountPullRequestTimeline {
  return {
    host: detail.host,
    owner: detail.owner,
    repo: detail.repo,
    number: detail.number,
    viewerLogin: detail.viewerLogin,
    commits: detail.commits,
    reviews: detail.reviews,
    comments: detail.comments,
    reviewThreads: detail.reviewThreads
  }
}

export function toPrChecks(detail: AccountPullRequestDetail): AccountPullRequestChecks {
  return {
    host: detail.host,
    owner: detail.owner,
    repo: detail.repo,
    number: detail.number,
    checks: detail.checks,
    checksSummary: detail.checksSummary
  }
}

export function toPrFiles(detail: AccountPullRequestDetail): AccountPullRequestFiles {
  return {
    host: detail.host,
    owner: detail.owner,
    repo: detail.repo,
    number: detail.number,
    baseRefOid: detail.baseRefOid,
    headRefOid: detail.headRefOid,
    files: detail.files
  }
}

export function toIssueOverview(
  detail: AccountIssueDetail,
  pagination?: { commentsCount?: number; commentsHasNextPage?: boolean; commentsEndCursor?: string | null }
): AccountIssueOverview {
  return {
    ...detail,
    commentsCount: pagination?.commentsCount ?? detail.comments.length,
    commentsHasNextPage: pagination?.commentsHasNextPage ?? false,
    commentsEndCursor: pagination?.commentsEndCursor ?? null
  }
}
