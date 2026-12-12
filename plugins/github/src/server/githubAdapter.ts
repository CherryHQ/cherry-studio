import { mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { VcsProvider } from '@cherrystudio/plugin-vcs/contract'

import { CliBinaryUnavailableError, CliCommandError, type GhCliRunner } from './cli'
import type {
  AccountIssueDetail,
  AccountIssueItem,
  AccountIssueList,
  AccountIssueScope,
  AccountIssueSort,
  AccountIssueStateFilter,
  AccountPrCategory,
  AccountPrFilter,
  AccountPrSort,
  AccountPrStateFilter,
  AccountPullRequestDetail,
  AccountPullRequestInbox,
  AccountPullRequestItem,
  GhAuthStatus,
  IssueAssignee,
  IssueComment,
  PrChangedFile,
  PrCommitSummary,
  PrDraftReviewComment,
  PrFileViewedState,
  PrLabel,
  PrLabelCandidate,
  PrMergeMethod,
  PrReactionContent,
  PrReactionGroup,
  PrReviewer,
  PrUserCandidate,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  PullRequestReview,
  PullRequestReviewThread,
  PullRequestSummary,
  StackedActionOutput,
  WorkspaceGitHubStatus
} from './rpcContract'
import { DEFAULT_GITHUB_SETTINGS, type GitHubPluginSettings, normalizeGitHubHost } from './settings'

export function extractPrNumberFromBranch(branch: string | null | undefined): number | null {
  if (!branch) return null
  const match = /^pr\/(\d+)(?:[-/]|$)/i.exec(branch.trim())
  if (!match) return null
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

export interface GitHubRemoteInfo {
  readonly host: string
  readonly owner: string
  readonly repo: string
}

export interface StackedActionInput {
  readonly workspacePath: string
  readonly action: 'commit' | 'commit_push' | 'commit_push_pr'
  readonly commitMessage?: string
  readonly prTitle?: string
  readonly prBody?: string
  readonly draft?: boolean
  readonly baseBranch?: string
  readonly featureBranch?: boolean
  readonly branchPrefix?: string
}

export interface AccountInboxQuery {
  readonly query?: string
  readonly filter?: AccountPrFilter
  readonly state?: AccountPrStateFilter
  readonly sort?: AccountPrSort
  readonly repo?: string
  readonly author?: string
  readonly labels?: readonly string[]
  readonly draft?: 'all' | 'only' | 'hide'
  readonly review?: 'all' | 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NONE'
  readonly checks?: 'all' | 'SUCCESS' | 'FAILURE' | 'PENDING'
  readonly limit?: number
  readonly cursor?: string
  readonly force?: boolean
}

export interface AccountIssuesQuery {
  readonly query?: string
  readonly scope?: AccountIssueScope
  readonly repo?: string
  readonly state?: AccountIssueStateFilter
  readonly sort?: AccountIssueSort
  readonly label?: string
  readonly limit?: number
  readonly force?: boolean
}

export interface WorkspaceStatusQueryOptions {
  readonly signal?: AbortSignal
  readonly sessionId?: string
  readonly force?: boolean
}

export interface GitHubAdapter {
  getAuthStatus(signal?: AbortSignal, force?: boolean): Promise<GhAuthStatus>
  getWorkspaceStatus(
    workspacePath: string,
    signalOrOpts?: AbortSignal | WorkspaceStatusQueryOptions
  ): Promise<WorkspaceGitHubStatus>
  getPullRequestDetail(workspacePath: string, number?: number, signal?: AbortSignal): Promise<PullRequestDetail | null>
  listAccountIssues(input: AccountIssuesQuery, signal?: AbortSignal): Promise<AccountIssueList>
  getRepoIssueDetail(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean
  ): Promise<AccountIssueDetail | null>
  addRepoIssueComment(owner: string, repo: string, number: number, body: string, signal?: AbortSignal): Promise<void>
  setRepoIssueState(
    owner: string,
    repo: string,
    number: number,
    state: 'OPEN' | 'CLOSED',
    reason?: 'completed' | 'not_planned',
    signal?: AbortSignal
  ): Promise<void>
  toggleRepoIssueAssignee(
    owner: string,
    repo: string,
    number: number,
    login: string,
    assigned: boolean,
    signal?: AbortSignal
  ): Promise<void>
  toggleRepoIssueLabel(
    owner: string,
    repo: string,
    number: number,
    label: string,
    added: boolean,
    signal?: AbortSignal
  ): Promise<void>
  listAccountPullRequests(input: AccountInboxQuery, signal?: AbortSignal): Promise<AccountPullRequestInbox>
  getRepoPullRequestDetail(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean
  ): Promise<AccountPullRequestDetail | null>
  getRepoPullRequestDiff(
    owner: string,
    repo: string,
    number: number,
    commitOid?: string,
    signal?: AbortSignal,
    force?: boolean
  ): Promise<{ readonly diff: string; readonly truncated: boolean }>
  submitRepoReview(
    owner: string,
    repo: string,
    number: number,
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body?: string,
    signal?: AbortSignal,
    draft?: { readonly comments?: readonly PrDraftReviewComment[]; readonly commitId?: string }
  ): Promise<void>
  addRepoComment(owner: string, repo: string, number: number, body: string, signal?: AbortSignal): Promise<void>
  replyRepoReviewThread(
    owner: string,
    repo: string,
    number: number,
    threadId: string,
    body: string,
    signal?: AbortSignal
  ): Promise<void>
  setRepoReviewThreadResolved(threadId: string, resolved: boolean, signal?: AbortSignal): Promise<void>
  mergeRepoPullRequest(
    owner: string,
    repo: string,
    number: number,
    method: PrMergeMethod,
    deleteBranch?: boolean,
    headRefName?: string,
    signal?: AbortSignal
  ): Promise<void>
  setRepoPullRequestDraft(
    owner: string,
    repo: string,
    number: number,
    draft: boolean,
    signal?: AbortSignal
  ): Promise<void>
  setRepoPullRequestState(
    owner: string,
    repo: string,
    number: number,
    state: 'OPEN' | 'CLOSED',
    signal?: AbortSignal,
    comment?: string
  ): Promise<void>
  updateRepoPullRequest(
    input: {
      readonly owner: string
      readonly repo: string
      readonly number: number
      readonly title?: string
      readonly body?: string
    },
    signal?: AbortSignal
  ): Promise<void>
  setRepoPullRequestReviewer(
    input: {
      readonly owner: string
      readonly repo: string
      readonly number: number
      readonly login: string
      readonly requested: boolean
    },
    signal?: AbortSignal
  ): Promise<void>
  setRepoPullRequestLabel(
    input: {
      readonly owner: string
      readonly repo: string
      readonly number: number
      readonly label: string
      readonly added: boolean
    },
    signal?: AbortSignal
  ): Promise<void>
  listRepoReviewerCandidates(
    owner: string,
    repo: string,
    query?: string,
    signal?: AbortSignal
  ): Promise<PrUserCandidate[]>
  listRepoLabelCandidates(owner: string, repo: string, signal?: AbortSignal): Promise<PrLabelCandidate[]>
  updateRepoPullRequestBranch(
    owner: string,
    repo: string,
    number: number,
    method: 'MERGE' | 'REBASE',
    signal?: AbortSignal
  ): Promise<void>
  setRepoPullRequestAutoMerge(
    owner: string,
    repo: string,
    number: number,
    enabled: boolean,
    method?: PrMergeMethod,
    signal?: AbortSignal
  ): Promise<void>
  revertRepoPullRequest(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal
  ): Promise<{ readonly number: number; readonly url: string }>
  deleteRepoBranch(owner: string, repo: string, headRefName: string, signal?: AbortSignal): Promise<void>
  editRepoComment(commentId: string, kind: 'issue' | 'review', body: string, signal?: AbortSignal): Promise<void>
  setReaction(subjectId: string, content: PrReactionContent, add: boolean, signal?: AbortSignal): Promise<void>
  setRepoFileViewed(
    owner: string,
    repo: string,
    number: number,
    path: string,
    viewed: boolean,
    signal?: AbortSignal
  ): Promise<void>
  matchLocalWorkspaces(
    owner: string,
    repo: string,
    workspacePaths: readonly string[],
    signal?: AbortSignal
  ): Promise<Array<{ readonly path: string; readonly remoteName: string }>>
  cloneRepo(
    owner: string,
    repo: string,
    signal?: AbortSignal
  ): Promise<{ readonly path: string; readonly reused: boolean }>
  getCheckLog(
    workspacePath: string | undefined,
    runId: string,
    opts?: { readonly jobId?: string; readonly jobName?: string; readonly owner?: string; readonly repo?: string },
    signal?: AbortSignal
  ): Promise<{ readonly log: string; readonly truncated: boolean; readonly scope: 'job' | 'run' }>
  runStackedAction(input: StackedActionInput, signal?: AbortSignal): Promise<StackedActionOutput>
  pullCurrentBranch(
    workspacePath: string,
    signal?: AbortSignal
  ): Promise<{ readonly ok: boolean; readonly summary: string }>
  submitReview(
    workspacePath: string,
    number: number,
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body?: string,
    signal?: AbortSignal
  ): Promise<void>
  addComment(workspacePath: string, number: number, body: string, signal?: AbortSignal): Promise<void>
  replyReviewThread(
    workspacePath: string,
    number: number,
    threadId: string,
    body: string,
    signal?: AbortSignal
  ): Promise<void>
  setReviewThreadResolved(
    workspacePath: string,
    threadId: string,
    resolved: boolean,
    signal?: AbortSignal
  ): Promise<void>
  mergePullRequest(
    workspacePath: string,
    number: number,
    method: PrMergeMethod,
    deleteBranch?: boolean,
    signal?: AbortSignal
  ): Promise<void>
}

export function formatRepoSpec(remote: Pick<GitHubRemoteInfo, 'host' | 'owner' | 'repo'>): string {
  const host = remote.host.trim().toLowerCase()
  return host && host !== 'github.com' ? `${host}/${remote.owner}/${remote.repo}` : `${remote.owner}/${remote.repo}`
}

export async function deleteMergedPrHeadBranch(opts: {
  readonly cli: GhCliRunner
  readonly owner: string
  readonly repo: string
  readonly prNumber: number
  readonly defaultBranch?: string | null
  readonly host: string
  readonly cwd?: string
  readonly signal?: AbortSignal
}): Promise<boolean> {
  const repoSpec = formatRepoSpec({ host: opts.host, owner: opts.owner, repo: opts.repo })
  const viewRes = await opts.cli.runGh(
    [
      'pr',
      'view',
      String(opts.prNumber),
      '-R',
      repoSpec,
      '--json',
      'state,headRefName,isCrossRepository,headRepository,headRepositoryOwner'
    ],
    { cwd: opts.cwd, host: opts.host, signal: opts.signal }
  )
  const prInfo = JSON.parse(viewRes.stdout) as {
    state?: string
    headRefName?: string
    isCrossRepository?: boolean
    headRepository?: { name?: string } | null
    headRepositoryOwner?: { login?: string } | null
  }
  const headRefName = prInfo.headRefName?.trim()
  if (prInfo.state !== 'MERGED' || prInfo.isCrossRepository || !headRefName) {
    return false
  }
  if (opts.defaultBranch && headRefName === opts.defaultBranch) {
    return false
  }
  const headOwner = prInfo.headRepositoryOwner?.login?.trim()
  const headRepoName = prInfo.headRepository?.name?.trim()
  if (
    !headOwner ||
    !headRepoName ||
    headOwner.toLowerCase() !== opts.owner.toLowerCase() ||
    headRepoName.toLowerCase() !== opts.repo.toLowerCase()
  ) {
    return false
  }

  const encodedRef = headRefName.split('/').map(encodeURIComponent).join('/')
  await opts.cli
    .runGh(['api', '-X', 'DELETE', `repos/${opts.owner}/${opts.repo}/git/refs/heads/${encodedRef}`], {
      cwd: opts.cwd,
      host: opts.host,
      signal: opts.signal
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/404|422|Reference does not exist|Not Found/i.test(msg)) {
        throw err
      }
    })
  return true
}

export function isAcceptedGitHubHost(host: string, configuredHost?: string): boolean {
  const normalized = host.trim().toLowerCase()
  if (!normalized) return false
  if (normalized === 'github.com' || normalized.endsWith('.github.com') || normalized.endsWith('.ghe.com')) {
    return true
  }
  const custom = configuredHost ? normalizeGitHubHost(configuredHost) : ''
  return Boolean(custom && normalized === custom)
}

export function parseGitHubRemoteUrl(remoteUrl: string, configuredHost?: string): GitHubRemoteInfo | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed) return null

  let host = ''
  let pathPart = ''

  // SCP-style SSH URL: git@github.com:owner/repo.git
  const scpMatch = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed)
  if (scpMatch) {
    host = scpMatch[1]
    pathPart = scpMatch[2]
  } else {
    try {
      const parsed = new URL(trimmed)
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return null
      host = parsed.hostname
      pathPart = parsed.pathname.replace(/^\/+/, '')
    } catch {
      return null
    }
  }

  if (!isAcceptedGitHubHost(host, configuredHost)) return null

  const cleanPath = pathPart.replace(/\.git$/i, '').replace(/\/+$/, '')
  const segments = cleanPath.split('/').filter(Boolean)
  if (segments.length < 2) return null

  return {
    host: host.toLowerCase(),
    owner: segments[0],
    repo: segments[1]
  }
}

export function parseGhAuthOutput(
  output: string,
  defaultHost = 'github.com'
): {
  readonly authenticated: boolean
  readonly host: string
  readonly username: string | null
} {
  const hostMatch = /Logged in to\s+([^\s]+)\s+(?:account|as)\s+([^\s(]+)/i.exec(output)
  if (hostMatch) {
    return {
      authenticated: true,
      host: hostMatch[1].toLowerCase(),
      username: hostMatch[2].trim()
    }
  }
  if (/You are not logged into any GitHub hosts/i.test(output)) {
    return { authenticated: false, host: defaultHost, username: null }
  }
  return { authenticated: false, host: defaultHost, username: null }
}

interface RawCheckItem {
  readonly __typename?: string
  readonly name?: string
  readonly context?: string
  readonly status?: string
  readonly conclusion?: string | null
  readonly state?: string | null
  readonly detailsUrl?: string | null
  readonly targetUrl?: string | null
  readonly workflowName?: string | null
  readonly startedAt?: string | null
  readonly completedAt?: string | null
  readonly description?: string | null
  readonly checkSuite?: {
    readonly workflowRun?: {
      readonly workflow?: { readonly name?: string | null } | null
    } | null
  } | null
}

function normalizeCheckState(raw: RawCheckItem): PullRequestCheck['normalizedState'] {
  const conclusion = (raw.conclusion ?? raw.state ?? '').toUpperCase()
  const status = (raw.status ?? '').toUpperCase()
  if (conclusion === 'SUCCESS') return 'SUCCESS'
  if (
    conclusion === 'FAILURE' ||
    conclusion === 'TIMED_OUT' ||
    conclusion === 'STARTUP_FAILURE' ||
    conclusion === 'ACTION_REQUIRED' ||
    conclusion === 'ERROR'
  ) {
    return 'FAILURE'
  }
  if (conclusion === 'CANCELLED') return 'CANCELLED'
  if (conclusion === 'SKIPPED') return 'SKIPPED'
  if (conclusion === 'NEUTRAL') return 'NEUTRAL'
  if (status === 'QUEUED' || status === 'IN_PROGRESS' || status === 'PENDING' || conclusion === 'PENDING') {
    return 'PENDING'
  }
  return conclusion ? 'NEUTRAL' : 'PENDING'
}

function extractRunId(detailsUrl: string | null | undefined): string | null {
  if (!detailsUrl) return null
  const match = /\/actions\/runs\/(\d+)/.exec(detailsUrl)
  return match ? match[1] : null
}

function extractJobId(detailsUrl: string | null | undefined): string | undefined {
  if (!detailsUrl) return undefined
  const match = /\/runs\/\d+\/job\/(\d+)/.exec(detailsUrl)
  return match ? match[1] : undefined
}

export function mapRawChecks(rawList: unknown): PullRequestCheck[] {
  if (!Array.isArray(rawList)) return []
  return rawList.map((entry, idx) => {
    const item = (entry ?? {}) as RawCheckItem
    const detailsUrl = item.detailsUrl ?? item.targetUrl ?? null
    const name = item.name?.trim() || item.context?.trim() || `check-${idx + 1}`
    const jobId = extractJobId(detailsUrl)
    const workflowName = item.workflowName?.trim() || item.checkSuite?.workflowRun?.workflow?.name?.trim() || null
    return {
      id: `${name}:${idx}`,
      name,
      status: (item.status ?? item.state ?? 'UNKNOWN').toUpperCase(),
      conclusion: item.conclusion ?? item.state ?? null,
      normalizedState: normalizeCheckState(item),
      detailsUrl,
      runId: extractRunId(detailsUrl),
      ...(jobId ? { jobId } : {}),
      workflowName,
      ...(item.startedAt ? { startedAt: item.startedAt } : {}),
      ...(item.completedAt ? { completedAt: item.completedAt } : {}),
      ...(item.description ? { description: item.description } : {})
    }
  })
}

function summarizePrChecks(checks: readonly PullRequestCheck[]): {
  readonly checksTotal: number
  readonly checksPassed: number
  readonly checksFailed: number
  readonly checksPending: number
} {
  let checksPassed = 0
  let checksFailed = 0
  let checksPending = 0
  for (const check of checks) {
    if (
      check.normalizedState === 'SUCCESS' ||
      check.normalizedState === 'SKIPPED' ||
      check.normalizedState === 'NEUTRAL'
    ) {
      checksPassed += 1
    } else if (check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED') {
      checksFailed += 1
    } else {
      checksPending += 1
    }
  }
  return { checksTotal: checks.length, checksPassed, checksFailed, checksPending }
}

function normalizePrState(raw: unknown): PullRequestSummary['state'] {
  if (raw === 'MERGED' || raw === 'CLOSED' || raw === 'OPEN') return raw
  return 'OPEN'
}

function normalizeReviewDecision(raw: unknown): PullRequestSummary['reviewDecision'] {
  if (raw === 'APPROVED' || raw === 'CHANGES_REQUESTED' || raw === 'REVIEW_REQUIRED') return raw
  return null
}

export function parsePrUrlNumber(url: string): number | undefined {
  const match = /\/pull\/(\d+)\b/.exec(url)
  if (!match) return undefined
  const num = Number.parseInt(match[1], 10)
  return Number.isFinite(num) && num > 0 ? num : undefined
}

function isNoPrFoundError(error: unknown): boolean {
  if (!(error instanceof CliCommandError)) return false
  const msg = `${error.stderr}\n${error.stdout}`.toLowerCase()
  return (
    msg.includes('no pull requests found') ||
    msg.includes('could not resolve to a pull request') ||
    msg.includes('not a git repository')
  )
}

function sanitizeGitHubErrorMessage(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''

  const looksLikeHtml = /<(!doctype|html|head|body|style|script|title)\b/i.test(trimmed)
  if (looksLikeHtml) {
    const statusMatch = /\bHTTP\s+(50[0-4]|429|52\d)\b/i.exec(trimmed) ?? /\b(502|503|504)\b/.exec(trimmed)
    const status = statusMatch?.[1]
    if (status === '504') {
      return 'GitHub API timed out (HTTP 504). The query took too long to respond — please retry.'
    }
    if (status === '502' || status === '503') {
      return `GitHub API is temporarily unavailable (HTTP ${status}). Please retry in a moment.`
    }
    return status
      ? `GitHub API returned an HTML error page (HTTP ${status}). Please retry.`
      : 'GitHub API returned an unexpected HTML error response. Please retry.'
  }

  return trimmed
}

function isTransientGatewayError(error: unknown): boolean {
  if (!(error instanceof CliCommandError)) return false
  const msg = `${error.stderr}\n${error.stdout}`
  return (
    /\bHTTP\s+50[234]\b/i.test(msg) ||
    /\b(502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|ETIMEDOUT|ECONNRESET)\b/i.test(msg) ||
    /Unicorn!|We couldn't respond to your request in time|Something went wrong while executing your query/i.test(msg)
  )
}

function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new Error('Aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function mapAdapterError(error: unknown, fallbackMessage: string): never {
  if (error instanceof PluginError) throw error
  if (error instanceof CliBinaryUnavailableError) {
    throw new PluginError(error.code, error.message, { outcome: 'response-received', cause: error })
  }
  if (error instanceof CliCommandError) {
    const combined = sanitizeGitHubErrorMessage(`${error.stderr}\n${error.stdout}`.trim())
    if (/not logged into any github|authentication failed|gh auth login/i.test(combined)) {
      throw new PluginError('GH_UNAUTHENTICATED', combined || 'GitHub CLI is not authenticated.', {
        outcome: 'response-received',
        cause: error
      })
    }
    throw new PluginError(PluginErrorCode.INTERNAL, combined || fallbackMessage, {
      outcome: 'response-received',
      cause: error
    })
  }
  const message = error instanceof Error ? sanitizeGitHubErrorMessage(error.message) : fallbackMessage
  throw new PluginError(PluginErrorCode.INTERNAL, message || fallbackMessage, {
    outcome: 'response-received',
    cause: error
  })
}

const PR_REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          startLine
          comments(first: 50) {
            nodes {
              id
              body
              createdAt
              diffHunk
              url
              author { login }
            }
          }
        }
      }
    }
  }
}
`

const REPLY_THREAD_MUTATION = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}
`

const RESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`

const UNRESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`

const PR_NODE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id headRefOid }
  }
}
`

const ADD_REVIEW_WITH_THREADS_MUTATION = `
mutation($id: ID!, $event: PullRequestReviewEvent!, $body: String, $commitOID: GitObjectID, $threads: [DraftPullRequestReviewThread]) {
  addPullRequestReview(input: { pullRequestId: $id, event: $event, body: $body, commitOID: $commitOID, threads: $threads }) {
    pullRequestReview { id }
  }
}
`

const UPDATE_BRANCH_MUTATION = `
mutation($id: ID!, $method: PullRequestBranchUpdateMethod) {
  updatePullRequestBranch(input: { pullRequestId: $id, updateMethod: $method }) {
    pullRequest { id }
  }
}
`

const REVERT_PR_MUTATION = `
mutation($id: ID!) {
  revertPullRequest(input: { pullRequestId: $id }) {
    revertPullRequest { number url }
  }
}
`

const UPDATE_ISSUE_COMMENT_MUTATION = `
mutation($id: ID!, $body: String!) {
  updateIssueComment(input: { id: $id, body: $body }) {
    issueComment { id }
  }
}
`

const UPDATE_REVIEW_COMMENT_MUTATION = `
mutation($id: ID!, $body: String!) {
  updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $id, body: $body }) {
    pullRequestReviewComment { id }
  }
}
`

const ADD_REACTION_MUTATION = `
mutation($id: ID!, $content: ReactionContent!) {
  addReaction(input: { subjectId: $id, content: $content }) {
    reaction { content }
  }
}
`

const REMOVE_REACTION_MUTATION = `
mutation($id: ID!, $content: ReactionContent!) {
  removeReaction(input: { subjectId: $id, content: $content }) {
    reaction { content }
  }
}
`

const MARK_FILE_VIEWED_MUTATION = `
mutation($id: ID!, $path: String!) {
  markFileAsViewed(input: { pullRequestId: $id, path: $path }) {
    pullRequest { id }
  }
}
`

const UNMARK_FILE_VIEWED_MUTATION = `
mutation($id: ID!, $path: String!) {
  unmarkFileAsViewed(input: { pullRequestId: $id, path: $path }) {
    pullRequest { id }
  }
}
`

const REVIEWER_CANDIDATES_QUERY = `
query($owner: String!, $name: String!, $q: String) {
  repository(owner: $owner, name: $name) {
    assignableUsers(first: 30, query: $q) {
      nodes { login name avatarUrl }
    }
  }
}
`

const LABEL_CANDIDATES_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    labels(first: 100, orderBy: { field: NAME, direction: ASC }) {
      nodes { name color description }
    }
  }
}
`

const REACTION_GROUP_FIELDS = `
  reactionGroups {
    content
    viewerHasReacted
    reactors { totalCount }
  }
`

const MAX_INBOX_DIFF_BYTES = 512 * 1024
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/

function assertValidOwnerRepo(owner: string, repo: string): void {
  if (
    !REPO_SEGMENT_RE.test(owner) ||
    owner === '.' ||
    owner === '..' ||
    !REPO_SEGMENT_RE.test(repo) ||
    repo === '.' ||
    repo === '..'
  ) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid repository identifier: "${owner}/${repo}"`, {
      outcome: 'response-received'
    })
  }
}

const ACCOUNT_PR_CARD_FIELDS = `
  ... on PullRequest {
    id
    number
    title
    url
    state
    isDraft
    createdAt
    updatedAt
    baseRefName
    headRefName
    additions
    deletions
    changedFiles
    reviewDecision
    mergeable
    repository {
      nameWithOwner
      name
      owner { login }
    }
    author {
      login
      avatarUrl
    }
    labels(first: 10) {
      nodes { name color }
    }
    reviewRequests(first: 10) {
      nodes {
        requestedReviewer {
          ... on User { login avatarUrl }
        }
      }
    }
    commits(last: 1) {
      nodes {
        commit {
          statusCheckRollup {
            state
            contexts {
              totalCount
              checkRunCountsByState {
                state
                count
              }
              statusContextCountsByState {
                state
                count
              }
            }
          }
        }
      }
    }
  }
`

const ACCOUNT_PR_SEARCH_QUERY = `
query($q: String!, $limit: Int!, $after: String) {
  viewer {
    login
    avatarUrl
  }
  search(query: $q, type: ISSUE, first: $limit, after: $after) {
    issueCount
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes { ${ACCOUNT_PR_CARD_FIELDS} }
  }
}
`

const ACCOUNT_PR_SEARCH_WITH_REPOS_QUERY = `
query($q: String!, $limit: Int!, $after: String) {
  viewer {
    login
    avatarUrl
    repositories(first: 25, orderBy: { field: PUSHED_AT, direction: DESC }, affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]) {
      nodes { nameWithOwner }
    }
  }
  search(query: $q, type: ISSUE, first: $limit, after: $after) {
    issueCount
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes { ${ACCOUNT_PR_CARD_FIELDS} }
  }
}
`

const REPO_PR_DETAIL_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    viewerPermission
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    pullRequest(number: $number) {
      id
      number
      title
      body
      state
      isDraft
      url
      createdAt
      updatedAt
      headRefName
      headRefOid
      headRef { id }
      isCrossRepository
      baseRefName
      additions
      deletions
      changedFiles
      mergeable
      mergeStateStatus
      reviewDecision
      viewerCanUpdate
      viewerCanUpdateBranch
      viewerCanEnableAutoMerge
      viewerCanDisableAutoMerge
      autoMergeRequest {
        mergeMethod
        enabledBy { login }
      }
      author { login avatarUrl }
      labels(first: 20) {
        nodes { name color }
      }
      reviewRequests(first: 20) {
        nodes {
          requestedReviewer {
            ... on User { login avatarUrl }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl startedAt completedAt checkSuite { workflowRun { workflow { name } } } }
                  ... on StatusContext { context state targetUrl description }
                }
              }
            }
          }
        }
      }
      commitList: commits(first: 100) {
        nodes {
          commit {
            oid
            messageHeadline
            committedDate
            author {
              name
              user { login }
            }
          }
        }
      }
      reviews(last: 50) {
        nodes {
          id
          state
          body
          submittedAt
          author { __typename login avatarUrl }
        }
      }
      comments(last: 100) {
        nodes {
          id
          body
          createdAt
          url
          viewerCanUpdate
          author { __typename login avatarUrl }
          ${REACTION_GROUP_FIELDS}
        }
      }
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          startLine
          diffSide
          comments(first: 50) {
            nodes {
              id
              body
              createdAt
              diffHunk
              url
              viewerCanUpdate
              author { __typename login avatarUrl }
              ${REACTION_GROUP_FIELDS}
            }
          }
        }
      }
      files(first: 100) {
        nodes {
          path
          additions
          deletions
          changeType
          viewerViewedState
        }
      }
    }
  }
}
`

const ACCOUNT_ISSUES_QUERY = `
query($q: String!, $limit: Int!) {
  viewer {
    login
    avatarUrl
    repositories(first: 20, affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], orderBy: { field: PUSHED_AT, direction: DESC }) {
      nodes { nameWithOwner }
    }
  }
  issues: search(query: $q, type: ISSUE, first: $limit) {
    issueCount
    nodes {
      ... on Issue {
        id
        number
        title
        url
        state
        stateReason
        createdAt
        updatedAt
        repository {
          nameWithOwner
          name
          owner { login }
        }
        author { login avatarUrl }
        assignees(first: 5) {
          nodes { login avatarUrl }
        }
        labels(first: 10) {
          nodes { name color }
        }
        comments { totalCount }
      }
    }
  }
}
`

const REPO_ISSUE_DETAIL_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) {
      number
      title
      body
      url
      state
      stateReason
      createdAt
      updatedAt
      author { login avatarUrl }
      assignees(first: 20) {
        nodes { login avatarUrl }
      }
      labels(first: 30) {
        nodes { name color }
      }
      comments(last: 100) {
        nodes {
          id
          body
          createdAt
          url
          author { login avatarUrl }
        }
      }
    }
  }
}
`

const LOGIN_RE = /^[A-Za-z0-9-]+$/
const COMMIT_OID_RE = /^[0-9a-f]{7,40}$/i

function assertValidCommitOid(oid: string): void {
  if (!COMMIT_OID_RE.test(oid)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid commit OID: "${oid}"`, {
      outcome: 'response-received'
    })
  }
}

function assertValidLogin(login: string): void {
  if (!LOGIN_RE.test(login)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid GitHub login: "${login}"`, {
      outcome: 'response-received'
    })
  }
}

function assertSafeLabelName(label: string): string {
  const cleaned = label.replace(/[\r\n]+/g, ' ').trim()
  if (!cleaned || cleaned.startsWith('-')) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid label name: "${label}"`, {
      outcome: 'response-received'
    })
  }
  return cleaned
}

function assertSafeRefName(ref: string): string {
  const cleaned = ref.trim()
  if (
    !cleaned ||
    cleaned.startsWith('-') ||
    cleaned.startsWith('/') ||
    cleaned.includes('..') ||
    /[\s~^:?*[\\]/.test(cleaned)
  ) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid branch name: "${ref}"`, {
      outcome: 'response-received'
    })
  }
  return cleaned
}

function mapIssueAssignees(nodes: unknown): IssueAssignee[] {
  if (!Array.isArray(nodes)) return []
  return nodes
    .map((entry) => {
      const a = (entry ?? {}) as { login?: string; avatarUrl?: string | null }
      if (!a.login) return null
      return { login: a.login, avatarUrl: a.avatarUrl ?? null }
    })
    .filter((item): item is IssueAssignee => item !== null)
}

function buildIssueSearchString(input: AccountIssuesQuery): string {
  const parts = ['is:issue']
  const scope: AccountIssueScope = input.scope ?? 'involves'
  const repo = input.repo?.trim()
  if (repo) {
    const slash = repo.indexOf('/')
    if (slash <= 0 || slash === repo.length - 1 || repo.indexOf('/', slash + 1) >= 0) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid repository name: "${repo}"`, {
        outcome: 'response-received'
      })
    }
    assertValidOwnerRepo(repo.slice(0, slash), repo.slice(slash + 1))
    parts.push(`repo:${repo}`)
  }

  if (scope === 'assigned') parts.push('assignee:@me')
  else if (scope === 'authored') parts.push('author:@me')
  else if (scope === 'mentioned') parts.push('mentions:@me')
  else if (scope === 'involves' || !repo) parts.push('involves:@me')

  const state: AccountIssueStateFilter = input.state ?? 'OPEN'
  if (state === 'OPEN') parts.push('is:open')
  else if (state === 'CLOSED') parts.push('is:closed')

  if (input.label?.trim()) {
    const cleanedLabel = input.label.replace(/[\r\n"]+/g, ' ').trim()
    if (cleanedLabel) parts.push(`label:"${cleanedLabel}"`)
  }

  const sort: AccountIssueSort = input.sort ?? 'updated'
  parts.push(`sort:${sort}-desc`)

  const cleanedQuery = (input.query ?? '').replace(/[\r\n]+/g, ' ').trim()
  if (cleanedQuery) parts.push(cleanedQuery)
  return parts.join(' ')
}

type RawAuthor = { __typename?: string; login?: string; avatarUrl?: string | null } | null | undefined

function isBotAuthor(author: RawAuthor): boolean {
  if (!author) return false
  return author.__typename === 'Bot' || /\[bot\]$/i.test(author.login ?? '')
}

const REACTION_CONTENTS: ReadonlySet<string> = new Set([
  'THUMBS_UP',
  'THUMBS_DOWN',
  'LAUGH',
  'HOORAY',
  'CONFUSED',
  'HEART',
  'ROCKET',
  'EYES'
])

function mapReactionGroups(raw: unknown): PrReactionGroup[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const groups: PrReactionGroup[] = []
  for (const entry of raw) {
    const g = (entry ?? {}) as { content?: string; viewerHasReacted?: boolean; reactors?: { totalCount?: number } }
    if (!g.content || !REACTION_CONTENTS.has(g.content)) continue
    const count = g.reactors?.totalCount ?? 0
    const viewerHasReacted = Boolean(g.viewerHasReacted)
    if (count === 0 && !viewerHasReacted) continue
    groups.push({ content: g.content as PrReactionContent, count, viewerHasReacted })
  }
  return groups
}

function mapRawReviews(rawReviews: unknown): PullRequestReview[] {
  if (!Array.isArray(rawReviews)) return []
  return rawReviews.map((item, idx) => {
    const r = (item ?? {}) as {
      id?: string
      author?: RawAuthor
      state?: string
      body?: string
      submittedAt?: string
    }
    return {
      id: r.id ?? `review-${idx}`,
      author: r.author?.login ?? 'ghost',
      state: r.state ?? 'COMMENTED',
      body: r.body ?? '',
      submittedAt: r.submittedAt,
      authorAvatarUrl: r.author?.avatarUrl ?? null,
      isBot: isBotAuthor(r.author)
    }
  })
}

function mapRawComments(rawComments: unknown): PullRequestComment[] {
  if (!Array.isArray(rawComments)) return []
  return rawComments.map((item, idx) => {
    const c = (item ?? {}) as {
      id?: string
      author?: RawAuthor
      body?: string
      createdAt?: string
      url?: string
      viewerCanUpdate?: boolean
      reactionGroups?: unknown
    }
    return {
      id: c.id ?? `comment-${idx}`,
      author: c.author?.login ?? 'ghost',
      body: c.body ?? '',
      createdAt: c.createdAt ?? '',
      url: c.url,
      authorAvatarUrl: c.author?.avatarUrl ?? null,
      isBot: isBotAuthor(c.author),
      viewerCanUpdate: Boolean(c.viewerCanUpdate),
      reactions: mapReactionGroups(c.reactionGroups)
    }
  })
}

function mapRawLabels(nodes: unknown): PrLabel[] {
  if (!Array.isArray(nodes)) return []
  return nodes
    .map((entry) => {
      const l = entry as { name?: string; color?: string }
      if (!l?.name) return null
      return { name: l.name, color: l.color ?? '6b7280' }
    })
    .filter((item): item is PrLabel => item !== null)
}

function mapRequestedReviewers(nodes: unknown): PrReviewer[] {
  if (!Array.isArray(nodes)) return []
  const seen = new Set<string>()
  const out: PrReviewer[] = []
  for (const entry of nodes) {
    const reviewer = (entry as { requestedReviewer?: { login?: string; avatarUrl?: string | null } | null })
      ?.requestedReviewer
    const login = reviewer?.login
    if (!login || seen.has(login)) continue
    seen.add(login)
    out.push({ login, avatarUrl: reviewer?.avatarUrl ?? null, state: 'PENDING' })
  }
  return out
}

interface RawStateCountEntry {
  readonly state?: string
  readonly count?: number
}

interface RawRollupContextsCounts {
  readonly totalCount?: number
  readonly checkRunCountsByState?: readonly RawStateCountEntry[]
  readonly statusContextCountsByState?: readonly RawStateCountEntry[]
  readonly nodes?: unknown[]
}

function summarizeRollupCounts(contexts: RawRollupContextsCounts | null | undefined): {
  readonly checksTotal: number
  readonly checksPassed: number
  readonly checksFailed: number
  readonly checksPending: number
} {
  if (!contexts) {
    return { checksTotal: 0, checksPassed: 0, checksFailed: 0, checksPending: 0 }
  }

  const countBuckets = [...(contexts.checkRunCountsByState ?? []), ...(contexts.statusContextCountsByState ?? [])]
  if (countBuckets.length === 0 && Array.isArray(contexts.nodes)) {
    const fallbackSummary = summarizePrChecks(mapRawChecks(contexts.nodes))
    return {
      ...fallbackSummary,
      checksTotal: contexts.totalCount ?? fallbackSummary.checksTotal
    }
  }

  let checksPassed = 0
  let checksFailed = 0
  let checksPending = 0

  for (const entry of countBuckets) {
    const count = entry.count ?? 0
    if (count <= 0) continue
    const state = (entry.state ?? '').toUpperCase()
    if (
      state === 'FAILURE' ||
      state === 'TIMED_OUT' ||
      state === 'STARTUP_FAILURE' ||
      state === 'ACTION_REQUIRED' ||
      state === 'ERROR' ||
      state === 'CANCELLED'
    ) {
      checksFailed += count
    } else if (
      state === 'PENDING' ||
      state === 'EXPECTED' ||
      state === 'IN_PROGRESS' ||
      state === 'QUEUED' ||
      state === 'WAITING'
    ) {
      checksPending += count
    } else if (
      state === 'SUCCESS' ||
      state === 'SKIPPED' ||
      state === 'NEUTRAL' ||
      state === 'COMPLETED' ||
      state === 'STALE'
    ) {
      checksPassed += count
    }
  }

  const summed = checksPassed + checksFailed + checksPending
  return {
    checksTotal: contexts.totalCount ?? summed,
    checksPassed,
    checksFailed,
    checksPending
  }
}

function normalizeRollupChecksState(
  rollup: { state?: string; contexts?: { totalCount?: number } } | null | undefined,
  summary: { checksTotal: number; checksFailed: number; checksPending: number }
): AccountPullRequestItem['checksState'] {
  if (summary.checksTotal === 0) {
    if (!rollup?.state) return 'NONE'
  }
  if (summary.checksFailed > 0 || rollup?.state === 'FAILURE' || rollup?.state === 'ERROR') return 'FAILURE'
  if (summary.checksPending > 0 || rollup?.state === 'PENDING' || rollup?.state === 'EXPECTED') return 'PENDING'
  if (summary.checksTotal > 0 || rollup?.state === 'SUCCESS') return 'SUCCESS'
  return 'NONE'
}

interface InboxSearchFilterTokens {
  readonly repo?: string
  readonly author?: string
  readonly labels?: readonly string[]
  readonly draft?: AccountInboxQuery['draft']
  readonly review?: AccountInboxQuery['review']
  readonly checks?: AccountInboxQuery['checks']
}

function parseRepoSlug(raw: string): string {
  const trimmed = raw.trim()
  const parts = trimmed.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid repository identifier: "${raw}"`, {
      outcome: 'response-received'
    })
  }
  assertValidOwnerRepo(parts[0], parts[1])
  return `${parts[0]}/${parts[1]}`
}

function buildSearchString(
  qualifier: string,
  state: AccountPrStateFilter,
  sort: AccountPrSort,
  queryText: string,
  filters?: InboxSearchFilterTokens
): string {
  const parts = ['is:pr']
  if (qualifier) parts.push(qualifier)
  if (filters?.repo) parts.push(`repo:${filters.repo}`)
  if (filters?.author) {
    assertValidLogin(filters.author)
    parts.push(`author:${filters.author}`)
  }
  if (filters?.labels?.length) {
    for (const label of filters.labels) {
      const cleanedLabel = label.replace(/[\r\n"\\]+/g, ' ').trim()
      if (cleanedLabel) parts.push(`label:"${cleanedLabel}"`)
    }
  }
  if (filters?.draft === 'only') parts.push('draft:true')
  else if (filters?.draft === 'hide') parts.push('draft:false')
  if (filters?.review === 'APPROVED') parts.push('review:approved')
  else if (filters?.review === 'CHANGES_REQUESTED') parts.push('review:changes_requested')
  else if (filters?.review === 'REVIEW_REQUIRED') parts.push('review:required')
  else if (filters?.review === 'NONE') parts.push('review:none')
  if (filters?.checks === 'SUCCESS') parts.push('status:success')
  else if (filters?.checks === 'FAILURE') parts.push('status:failure')
  else if (filters?.checks === 'PENDING') parts.push('status:pending')
  if (state === 'OPEN') parts.push('is:open')
  else if (state === 'MERGED') parts.push('is:merged')
  else if (state === 'CLOSED') parts.push('is:closed is:unmerged')
  parts.push(`sort:${sort}-desc`)
  const cleanedQuery = queryText.replace(/[\r\n]+/g, ' ').trim()
  if (cleanedQuery) parts.push(cleanedQuery)
  return parts.join(' ')
}

export function mapGraphqlReviewThreads(payload: unknown): PullRequestReviewThread[] {
  const root = payload as {
    data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown[] } } } }
  }
  const nodes = root?.data?.repository?.pullRequest?.reviewThreads?.nodes
  if (!Array.isArray(nodes)) return []

  const threads: PullRequestReviewThread[] = []
  for (const rawNode of nodes) {
    const node = rawNode as {
      id?: string
      isResolved?: boolean
      isOutdated?: boolean
      path?: string
      line?: number | null
      startLine?: number | null
      diffSide?: string | null
      comments?: { nodes?: unknown[] }
    }
    if (!node?.id || !node?.path) continue
    const rawComments = Array.isArray(node.comments?.nodes) ? node.comments.nodes : []
    const comments = rawComments
      .map((rawComment) => {
        const c = rawComment as {
          id?: string
          body?: string
          createdAt?: string
          diffHunk?: string
          url?: string
          author?: RawAuthor
          viewerCanUpdate?: boolean
          reactionGroups?: unknown
        }
        if (!c?.id) return null
        // Optional fields are only present when the detail query selected them.
        return {
          id: c.id,
          author: c.author?.login ?? 'ghost',
          body: c.body ?? '',
          createdAt: c.createdAt ?? '',
          diffHunk: c.diffHunk || undefined,
          url: c.url || undefined,
          ...(c.author && 'avatarUrl' in c.author ? { authorAvatarUrl: c.author.avatarUrl ?? null } : {}),
          ...(c.author && '__typename' in c.author ? { isBot: isBotAuthor(c.author) } : {}),
          ...(typeof c.viewerCanUpdate === 'boolean' ? { viewerCanUpdate: c.viewerCanUpdate } : {}),
          ...(c.reactionGroups !== undefined ? { reactions: mapReactionGroups(c.reactionGroups) } : {})
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)

    threads.push({
      id: node.id,
      path: node.path,
      line: typeof node.line === 'number' && node.line > 0 ? node.line : null,
      startLine: typeof node.startLine === 'number' && node.startLine > 0 ? node.startLine : null,
      ...(node.diffSide === 'LEFT' || node.diffSide === 'RIGHT' ? { side: node.diffSide } : {}),
      isResolved: Boolean(node.isResolved),
      isOutdated: Boolean(node.isOutdated),
      comments
    })
  }
  return threads
}

const DEFAULT_BRANCH_PREFIX = 'cherry/'

function normalizeBranchPrefix(raw: string | undefined): string {
  const trimmed = (raw ?? DEFAULT_BRANCH_PREFIX).trim().replace(/^\/+/, '')
  if (!trimmed) return ''
  return trimmed.endsWith('/') || trimmed.endsWith('-') ? trimmed : `${trimmed}/`
}

function slugifyBranchSegment(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
  return slug || `changes-${Date.now().toString(36)}`
}

function buildFeatureBranchName(slugSource: string, branchPrefix?: string): string {
  return `${normalizeBranchPrefix(branchPrefix)}${slugifyBranchSegment(slugSource)}`
}

function normalizeGitHubBaseBranch(
  branch: string | null,
  remoteName: string | null,
  remotes: readonly { readonly name: string }[]
): string | null {
  if (!branch) return null
  if (remoteName) {
    const prefix = `${remoteName}/`
    if (branch.startsWith(prefix)) {
      return branch.slice(prefix.length) || null
    }
  }
  for (const candidate of remotes) {
    const prefix = `${candidate.name}/`
    if (branch.startsWith(prefix)) {
      return branch.slice(prefix.length) || null
    }
  }
  return branch
}

const AUTH_CACHE_TTL_MS = 15_000
const WORKSPACE_STATUS_CACHE_TTL_MS = 5_000

interface CacheSlot<T> {
  value?: T
  expiresAt: number
  inFlight?: Promise<T>
}

function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

export function createGhCliGitHubAdapter(
  cli: GhCliRunner,
  opts: {
    readonly getVcsProvider: () => VcsProvider | null
    readonly getSettings?: () => Promise<GitHubPluginSettings>
    readonly dataDir?: string
    readonly reposDir?: string
  }
): GitHubAdapter {
  const authCache = new Map<string, CacheSlot<GhAuthStatus>>()
  const workspaceStatusCache = new Map<string, CacheSlot<WorkspaceGitHubStatus>>()
  const prInboxCache = new Map<string, CacheSlot<AccountPullRequestInbox>>()
  const prDetailCache = new Map<string, CacheSlot<AccountPullRequestDetail | null>>()
  const prDiffCache = new Map<string, CacheSlot<{ readonly diff: string; readonly truncated: boolean }>>()
  const issueListCache = new Map<string, CacheSlot<AccountIssueList>>()
  const issueDetailCache = new Map<string, CacheSlot<AccountIssueDetail | null>>()

  const invalidateCaches = (): void => {
    authCache.clear()
    workspaceStatusCache.clear()
    prInboxCache.clear()
    prDetailCache.clear()
    prDiffCache.clear()
    issueListCache.clear()
    issueDetailCache.clear()
  }

  async function readWithCache<T>(
    cache: Map<string, CacheSlot<T>>,
    key: string,
    ttlMs: number,
    maxEntries: number,
    force: boolean | undefined,
    signal: AbortSignal | undefined,
    loader: (loadSignal?: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
    const existing = force ? undefined : cache.get(key)
    const now = Date.now()
    if (existing) {
      if (existing.value !== undefined && existing.expiresAt > now) {
        cache.delete(key)
        cache.set(key, existing)
        return existing.value
      }
      if (existing.inFlight) {
        return withAbortSignal(existing.inFlight, signal)
      }
    }

    const pending = loader(force ? signal : undefined)
      .then((value) => {
        if (force || cache.get(key)?.inFlight === pending) {
          if (cache.size >= maxEntries && !cache.has(key)) {
            const oldestKey = cache.keys().next().value
            if (oldestKey !== undefined) cache.delete(oldestKey)
          }
          cache.set(key, { value, expiresAt: Date.now() + ttlMs })
        }
        return value
      })
      .catch((err) => {
        const slot = cache.get(key)
        if (slot?.inFlight === pending) {
          if (slot.value !== undefined && slot.expiresAt > Date.now()) {
            cache.set(key, { value: slot.value, expiresAt: slot.expiresAt })
          } else {
            cache.delete(key)
          }
        }
        throw err
      })

    if (!force) {
      cache.set(key, {
        value: existing?.value,
        expiresAt: existing?.expiresAt ?? 0,
        inFlight: pending
      })
    }

    return withAbortSignal(pending, signal)
  }

  const runGhWithRetry = async (
    args: readonly string[],
    runOpts?: {
      readonly cwd?: string
      readonly host?: string
      readonly signal?: AbortSignal
      readonly timeoutMs?: number
    },
    maxRetries = 2
  ): Promise<Awaited<ReturnType<GhCliRunner['runGh']>>> => {
    let lastError: unknown
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        await waitWithAbort(200 * attempt, runOpts?.signal).catch(() => {
          throw lastError
        })
      }
      try {
        return await cli.runGh(args, runOpts)
      } catch (err) {
        lastError = err
        if (runOpts?.signal?.aborted || !isTransientGatewayError(err) || attempt === maxRetries) {
          throw err
        }
      }
    }
    throw lastError
  }

  const getSettings = async (): Promise<GitHubPluginSettings> => {
    return (await opts.getSettings?.()) ?? DEFAULT_GITHUB_SETTINGS
  }

  const requireVcs = (): VcsProvider => {
    const vcs = opts.getVcsProvider()
    if (!vcs) {
      throw new PluginError('VCS_UNAVAILABLE', 'Git plugin (builtin.vcs) is disabled or unavailable', {
        outcome: 'response-received'
      })
    }
    return vcs
  }

  // Node ids learned from detail reads let per-click mutations (Viewed, reactions) skip a lookup.
  const prNodeIds = new Map<string, { readonly id: string; readonly headRefOid: string }>()
  const reviewerCandidateCache = new Map<string, CacheSlot<PrUserCandidate[]>>()
  const labelCandidateCache = new Map<string, CacheSlot<PrLabelCandidate[]>>()

  async function resolvePullRequestNode(
    owner: string,
    repo: string,
    number: number,
    host: string,
    signal?: AbortSignal
  ): Promise<{ readonly id: string; readonly headRefOid: string }> {
    const key = `${host}:${owner}/${repo}#${number}`
    const known = prNodeIds.get(key)
    if (known) return known
    const res = await runGhWithRetry(
      [
        'api',
        'graphql',
        '-f',
        `query=${PR_NODE_QUERY}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${repo}`,
        '-F',
        `number=${number}`
      ],
      { host, signal }
    )
    const pr = (
      JSON.parse(res.stdout) as {
        data?: { repository?: { pullRequest?: { id?: string; headRefOid?: string } | null } | null }
      }
    ).data?.repository?.pullRequest
    if (!pr?.id) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `Pull request #${number} not found in ${owner}/${repo}`, {
        outcome: 'response-received'
      })
    }
    const node = { id: pr.id, headRefOid: pr.headRefOid ?? '' }
    prNodeIds.set(key, node)
    return node
  }

  // Sends `{ query, variables }` on stdin so arrays of input objects survive intact.
  async function runGraphqlMutation(
    query: string,
    variables: Record<string, unknown>,
    host: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    const res = await cli.runGh(['api', 'graphql', '--input', '-'], {
      host,
      signal,
      timeoutMs: 30_000,
      input: JSON.stringify({ query, variables })
    })
    const payload = JSON.parse(res.stdout || '{}') as { data?: unknown; errors?: Array<{ message?: string }> }
    if (payload.errors?.length) {
      const message = payload.errors
        .map((e) => e.message)
        .filter(Boolean)
        .join('; ')
      throw new Error(message || 'GitHub GraphQL request failed')
    }
    return payload.data
  }

  async function deleteRemoteBranchRef(
    owner: string,
    repo: string,
    headRefName: string,
    host: string,
    signal?: AbortSignal
  ): Promise<void> {
    const encodedRef = assertSafeRefName(headRefName).split('/').map(encodeURIComponent).join('/')
    await cli
      .runGh(['api', '-X', 'DELETE', `repos/${owner}/${repo}/git/refs/heads/${encodedRef}`], { host, signal })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/404|422|Reference does not exist|Not Found/i.test(msg)) throw err
      })
  }

  async function detectRepoContext(
    workspacePath: string,
    configuredHost: string,
    signal?: AbortSignal,
    sessionId?: string
  ) {
    const vcs = opts.getVcsProvider()
    if (!vcs) return null

    const callOpts = { signal }
    const repository = await vcs.detectRepository(workspacePath, callOpts).catch(() => null)
    if (!repository) return null

    // Prefer origin remote if present, otherwise inspect all remotes returned by VcsProvider.
    const origin = repository.remotes.find((r) => r.name === 'origin')
    let remote: GitHubRemoteInfo | null = origin ? parseGitHubRemoteUrl(origin.url, configuredHost) : null
    let remoteName: string | null = remote && origin ? origin.name : null
    if (!remote) {
      for (const candidateRemote of repository.remotes) {
        if (candidateRemote.name === 'origin') continue
        const parsed = parseGitHubRemoteUrl(candidateRemote.url, configuredHost)
        if (parsed) {
          remote = parsed
          remoteName = candidateRemote.name
          break
        }
      }
    }

    const [status, defaultBranch, targetBranch] = await Promise.all([
      vcs.getStatus(repository.root, callOpts),
      vcs.resolveTargetBranch(repository.root, callOpts),
      sessionId
        ? vcs.resolveTargetBranch(repository.root, { ...callOpts, sessionId })
        : Promise.resolve<string | null>(null)
    ])
    const branch = status.head.kind === 'branch' ? status.head.name : null
    const resolvedTargetBranch = sessionId ? targetBranch : defaultBranch

    return {
      vcs,
      root: repository.root,
      isLinkedWorktree: repository.isLinkedWorktree,
      remote,
      branch,
      defaultBranch,
      targetBranch: normalizeGitHubBaseBranch(resolvedTargetBranch, remoteName, repository.remotes),
      isDefaultBranch: Boolean(branch && (branch === defaultBranch || branch === 'main' || branch === 'master')),
      hasUpstream: status.upstream !== null,
      ahead: status.ahead,
      behind: status.behind,
      dirtyCount: status.dirtyCount,
      workingTreeClean: status.dirtyCount === 0,
      hasConflicts: status.hasConflicts
    }
  }

  async function readAuthStatus(host: string, signal?: AbortSignal): Promise<GhAuthStatus> {
    const binaryPath = await cli.findGh(signal)
    if (!binaryPath) {
      return {
        installed: false,
        authenticated: false,
        binaryPath: null,
        version: null,
        host,
        username: null,
        error: 'GitHub CLI (gh) is not installed'
      }
    }

    let version: string | null = null
    try {
      const verRes = await cli.runGh(['--version'], { host, signal })
      const firstLine = verRes.stdout.split(/\r?\n/)[0]?.trim() ?? ''
      const verMatch = /gh version\s+([^\s(]+)/i.exec(firstLine)
      version = verMatch ? verMatch[1] : firstLine || null
    } catch (err) {
      return {
        installed: false,
        authenticated: false,
        binaryPath,
        version: null,
        host,
        username: null,
        error: err instanceof Error ? err.message : String(err)
      }
    }

    try {
      const authRes = await cli.runGh(['auth', 'status', '-h', host], { host, signal })
      const parsed = parseGhAuthOutput(`${authRes.stdout}\n${authRes.stderr}`, host)
      return {
        installed: true,
        authenticated: parsed.authenticated,
        binaryPath,
        version,
        host: parsed.host,
        username: parsed.username,
        error: parsed.authenticated ? undefined : 'Run `gh auth login` to authenticate with GitHub'
      }
    } catch (err) {
      const output =
        err instanceof CliCommandError
          ? `${err.stdout}\n${err.stderr}`
          : err instanceof Error
            ? err.message
            : String(err)
      return {
        installed: true,
        authenticated: false,
        binaryPath,
        version,
        host,
        username: null,
        error: output.trim() || 'Not logged into GitHub CLI'
      }
    }
  }

  function cachedReadAuthStatus(
    host: string,
    ghExecutablePath: string,
    signal?: AbortSignal,
    force?: boolean
  ): Promise<GhAuthStatus> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
    const key = `${normalizeGitHubHost(host) || host}\0${ghExecutablePath.trim()}`
    const existing = authCache.get(key)
    const now = Date.now()
    if (!force && existing?.value && now < existing.expiresAt) {
      return Promise.resolve(existing.value)
    }
    if (!force && existing?.inFlight) {
      return withAbortSignal(existing.inFlight, signal)
    }
    const pending = readAuthStatus(host)
      .then((status) => {
        if (authCache.get(key)?.inFlight === pending) {
          authCache.set(key, { value: status, expiresAt: Date.now() + AUTH_CACHE_TTL_MS })
        }
        return status
      })
      .catch((err) => {
        if (authCache.get(key)?.inFlight === pending) {
          authCache.delete(key)
        }
        throw err
      })
    authCache.set(key, { expiresAt: existing?.expiresAt ?? 0, value: existing?.value, inFlight: pending })
    return withAbortSignal(pending, signal)
  }

  async function computeWorkspaceStatus(
    workspacePath: string,
    configuredHost: string,
    ghExecutablePath: string,
    opts?: { readonly signal?: AbortSignal; readonly sessionId?: string }
  ): Promise<WorkspaceGitHubStatus> {
    const signal = opts?.signal
    const repo = await detectRepoContext(workspacePath, configuredHost, signal, opts?.sessionId)
    if (!repo) {
      return {
        isGitRepo: false,
        isGitHubRepo: false,
        branch: null,
        defaultBranch: null,
        targetBranch: null,
        isDefaultBranch: false,
        hasUpstream: false,
        ahead: 0,
        behind: 0,
        dirtyCount: 0,
        workingTreeClean: true,
        hasConflicts: false,
        ghInstalled: false,
        ghAuthenticated: false,
        pr: null
      }
    }

    if (!repo.remote) {
      return {
        isGitRepo: true,
        isGitHubRepo: false,
        branch: repo.branch,
        defaultBranch: repo.defaultBranch,
        targetBranch: repo.targetBranch,
        isDefaultBranch: repo.isDefaultBranch,
        hasUpstream: repo.hasUpstream,
        ahead: repo.ahead,
        behind: repo.behind,
        dirtyCount: repo.dirtyCount,
        workingTreeClean: repo.workingTreeClean,
        hasConflicts: repo.hasConflicts,
        ghInstalled: false,
        ghAuthenticated: false,
        pr: null
      }
    }

    const remote = repo.remote
    const host = remote.host
    const auth = await cachedReadAuthStatus(host, ghExecutablePath, signal)

    let pr: PullRequestSummary | null = null
    if (auth.installed && auth.authenticated && repo.branch) {
      const currentBranch = repo.branch
      const fetchPrSummary = async (prNumber?: number): Promise<PullRequestSummary> => {
        const prRes = await cli.runGh(
          [
            'pr',
            'view',
            prNumber !== undefined ? String(prNumber) : currentBranch,
            '-R',
            formatRepoSpec(remote),
            '--json',
            'number,title,state,isDraft,url,headRefName,baseRefName,reviewDecision,statusCheckRollup'
          ],
          { cwd: repo.root, host, signal }
        )
        const raw = JSON.parse(prRes.stdout) as {
          number: number
          title: string
          state?: string
          isDraft?: boolean
          url: string
          headRefName: string
          baseRefName: string
          reviewDecision?: string | null
          statusCheckRollup?: unknown
        }
        const checks = mapRawChecks(raw.statusCheckRollup)
        return {
          number: raw.number,
          title: raw.title,
          state: normalizePrState(raw.state),
          isDraft: Boolean(raw.isDraft),
          url: raw.url,
          headRefName: raw.headRefName,
          baseRefName: raw.baseRefName,
          reviewDecision: normalizeReviewDecision(raw.reviewDecision),
          ...summarizePrChecks(checks)
        }
      }

      try {
        pr = await fetchPrSummary()
      } catch (err) {
        const fallbackNumber = isNoPrFoundError(err) ? extractPrNumberFromBranch(repo.branch) : null
        if (fallbackNumber !== null) {
          try {
            pr = await fetchPrSummary(fallbackNumber)
          } catch {
            // Ignore transient lookup failures for fallback PR numbers.
          }
        }
      }
    }

    return {
      isGitRepo: true,
      isGitHubRepo: true,
      host: repo.remote.host,
      owner: repo.remote.owner,
      repo: repo.remote.repo,
      branch: repo.branch,
      defaultBranch: repo.defaultBranch,
      targetBranch: repo.targetBranch,
      isDefaultBranch: repo.isDefaultBranch,
      hasUpstream: repo.hasUpstream,
      ahead: repo.ahead,
      behind: repo.behind,
      dirtyCount: repo.dirtyCount,
      workingTreeClean: repo.workingTreeClean,
      hasConflicts: repo.hasConflicts,
      ghInstalled: auth.installed,
      ghAuthenticated: auth.authenticated,
      authError: auth.error,
      pr
    }
  }

  return {
    async getAuthStatus(signal, force) {
      const settings = await getSettings()
      return cachedReadAuthStatus(settings.githubHost, settings.ghExecutablePath, signal, force)
    },

    async getWorkspaceStatus(workspacePath, signalOrOpts) {
      const queryOpts: WorkspaceStatusQueryOptions =
        signalOrOpts && 'aborted' in signalOrOpts ? { signal: signalOrOpts } : (signalOrOpts ?? {})
      const { signal, sessionId, force } = queryOpts
      if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
      const settings = await getSettings()
      const key = `${workspacePath}\0${sessionId ?? ''}\0${settings.githubHost}\0${settings.ghExecutablePath.trim()}`
      const existing = workspaceStatusCache.get(key)
      if (!force && existing?.value && Date.now() < existing.expiresAt) {
        return existing.value
      }
      if (!force && existing?.inFlight) {
        return withAbortSignal(existing.inFlight, signal)
      }
      const pending = computeWorkspaceStatus(workspacePath, settings.githubHost, settings.ghExecutablePath, {
        signal,
        sessionId
      })
        .then((status) => {
          if (workspaceStatusCache.get(key)?.inFlight === pending) {
            workspaceStatusCache.set(key, {
              value: status,
              expiresAt: Date.now() + WORKSPACE_STATUS_CACHE_TTL_MS
            })
          }
          return status
        })
        .catch((err) => {
          if (workspaceStatusCache.get(key)?.inFlight === pending) {
            workspaceStatusCache.delete(key)
          }
          throw err
        })
      workspaceStatusCache.set(key, {
        expiresAt: existing?.expiresAt ?? 0,
        value: existing?.value,
        inFlight: pending
      })
      return withAbortSignal(pending, signal)
    },

    async getPullRequestDetail(workspacePath, number, signal) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
      if (!repo?.remote) return null

      // gh requires an explicit PR number or branch when `-R` is given.
      const target = number ? String(number) : repo.branch
      if (!target) return null

      const host = repo.remote.host
      const viewArgs = [
        'pr',
        'view',
        target,
        '-R',
        formatRepoSpec(repo.remote),
        '--json',
        'number,title,body,state,isDraft,url,headRefName,baseRefName,author,additions,deletions,changedFiles,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,reviews,comments'
      ]

      let raw: {
        number: number
        title: string
        body?: string
        state?: string
        isDraft?: boolean
        url: string
        headRefName: string
        baseRefName: string
        author?: { login?: string } | null
        additions?: number
        deletions?: number
        changedFiles?: number
        mergeable?: string
        mergeStateStatus?: string
        reviewDecision?: string | null
        statusCheckRollup?: unknown
        reviews?: unknown[]
        comments?: unknown[]
      }

      try {
        const res = await cli.runGh(viewArgs, { cwd: repo.root, host, signal })
        raw = JSON.parse(res.stdout)
      } catch (err) {
        if (isNoPrFoundError(err)) return null
        mapAdapterError(err, 'Failed to fetch pull request details')
      }

      let reviewThreads: PullRequestReviewThread[] = []
      try {
        const gqlRes = await cli.runGh(
          [
            'api',
            'graphql',
            '-f',
            `query=${PR_REVIEW_THREADS_QUERY}`,
            '-f',
            `owner=${repo.remote.owner}`,
            '-f',
            `name=${repo.remote.repo}`,
            '-F',
            `number=${raw.number}`
          ],
          { cwd: repo.root, host, signal }
        )
        reviewThreads = mapGraphqlReviewThreads(JSON.parse(gqlRes.stdout))
      } catch {
        reviewThreads = []
      }

      const reviews = mapRawReviews(raw.reviews)
      const comments = mapRawComments(raw.comments)

      return {
        number: raw.number,
        title: raw.title,
        body: raw.body ?? '',
        state: normalizePrState(raw.state),
        isDraft: Boolean(raw.isDraft),
        url: raw.url,
        headRefName: raw.headRefName,
        baseRefName: raw.baseRefName,
        author: raw.author?.login ?? 'ghost',
        additions: raw.additions ?? 0,
        deletions: raw.deletions ?? 0,
        changedFiles: raw.changedFiles ?? 0,
        mergeable: raw.mergeable ?? 'UNKNOWN',
        mergeStateStatus: raw.mergeStateStatus ?? 'UNKNOWN',
        reviewDecision: normalizeReviewDecision(raw.reviewDecision),
        checks: mapRawChecks(raw.statusCheckRollup),
        reviews,
        reviewThreads,
        comments
      }
    },

    async getCheckLog(workspacePath, runId, opts, signal) {
      const settings = await getSettings()
      let host = settings.githubHost
      let cwd: string | undefined = workspacePath
      let repoSpec: string | undefined

      if (opts?.owner && opts?.repo) {
        assertValidOwnerRepo(opts.owner, opts.repo)
        repoSpec = formatRepoSpec({ host, owner: opts.owner, repo: opts.repo })
      } else if (workspacePath) {
        const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
        host = repo?.remote?.host ?? settings.githubHost
        cwd = repo?.root ?? workspacePath
        if (repo?.remote) {
          repoSpec = formatRepoSpec(repo.remote)
        }
      } else {
        throw new PluginError('INVALID_ARGUMENT', 'workspacePath or owner/repo is required', {
          outcome: 'response-received'
        })
      }

      const runViewBase = ['run', 'view', runId, ...(repoSpec ? ['-R', repoSpec] : [])]

      const formatLogResult = (res: { stdout: string; stderr: string }, scope: 'job' | 'run') => {
        const rawLog = res.stdout.trim() || res.stderr.trim()
        const maxChars = 32_000
        if (rawLog.length > maxChars) {
          return {
            log: rawLog.slice(-maxChars),
            truncated: true,
            scope
          }
        }
        return { log: rawLog, truncated: false, scope }
      }

      const jobId = opts?.jobId?.trim()
      if (jobId) {
        try {
          const res = await cli.runGh([...runViewBase, '--job', jobId, '--log-failed'], {
            cwd,
            host,
            signal,
            timeoutMs: 30_000
          })
          return formatLogResult(res, 'job')
        } catch (err) {
          if (signal?.aborted || !(err instanceof CliCommandError)) {
            mapAdapterError(err, `Failed to load workflow run log #${runId}`)
          }
          const combined = `${err.stderr}\n${err.stdout}`
          if (/not logged into any github|authentication failed|gh auth login/i.test(combined)) {
            mapAdapterError(err, `Failed to load workflow run log #${runId}`)
          }
        }
      }

      try {
        const res = await cli.runGh([...runViewBase, '--log-failed'], {
          cwd,
          host,
          signal,
          timeoutMs: 30_000
        })
        return formatLogResult(res, 'run')
      } catch (err) {
        mapAdapterError(err, `Failed to load workflow run log #${runId}`)
      }
    },

    async runStackedAction(input, signal) {
      const settings = await getSettings()
      const vcs = requireVcs()
      const repo = await detectRepoContext(input.workspacePath, settings.githubHost, signal)
      if (!repo) {
        throw new PluginError('GIT_NOT_REPO', 'Workspace is not a Git repository', { outcome: 'response-received' })
      }
      if (repo.hasConflicts) {
        throw new PluginError(
          'GIT_CONFLICTS',
          'Resolve unresolved merge conflicts before creating a branch, staging, or committing',
          { outcome: 'response-received' }
        )
      }

      let currentBranch = repo.branch ?? ''
      let createdBranch: string | undefined

      try {
        if (input.featureBranch) {
          const slugSource = input.prTitle?.trim() || input.commitMessage?.trim() || 'changes'
          const baseBranchName = buildFeatureBranchName(slugSource, input.branchPrefix)
          const existingBranches = new Set<string>()
          for (const b of await vcs.listBranches(repo.root, { signal })) {
            if (b.kind === 'local') {
              existingBranches.add(b.name)
            } else if (b.kind === 'remote') {
              const slashIdx = b.name.indexOf('/')
              existingBranches.add(slashIdx >= 0 ? b.name.slice(slashIdx + 1) : b.name)
            }
          }
          let branch = baseBranchName
          if (existingBranches.has(branch)) {
            let suffix = 2
            while (existingBranches.has(`${baseBranchName}-${suffix}`)) suffix += 1
            branch = `${baseBranchName}-${suffix}`
          }
          await vcs.checkoutBranch(repo.root, { branch, create: true }, { signal })
          currentBranch = branch
          createdBranch = branch
        }

        let committed = false
        if (repo.dirtyCount > 0) {
          const message = input.commitMessage?.trim() || input.prTitle?.trim() || 'chore: save changes'
          await vcs.stage(repo.root, [], { signal })
          await vcs.commit(repo.root, { message }, { signal })
          committed = true
        }

        let pushed = false
        if (input.action === 'commit_push' || input.action === 'commit_push_pr') {
          if (!currentBranch) {
            throw new PluginError('GIT_DETACHED_HEAD', 'Cannot push from a detached HEAD', {
              outcome: 'response-received'
            })
          }
          await vcs.push(
            repo.root,
            !repo.hasUpstream || createdBranch ? { setUpstream: true, branch: currentBranch } : undefined,
            { signal }
          )
          pushed = true
        }

        let prUrl: string | undefined
        let prNumber: number | undefined
        if (input.action === 'commit_push_pr') {
          if (!repo.remote) {
            throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote configured for this repository', {
              outcome: 'response-received'
            })
          }
          const host = repo.remote.host
          const repoSpec = formatRepoSpec(repo.remote)
          // Reuse existing OPEN PR if this branch already has one (ignore MERGED/CLOSED).
          try {
            const existing = await cli.runGh(
              ['pr', 'view', currentBranch, '-R', repoSpec, '--json', 'number,url,state'],
              {
                cwd: repo.root,
                host,
                signal
              }
            )
            const parsed = JSON.parse(existing.stdout) as { number?: number; url?: string; state?: string }
            if (parsed.url && normalizePrState(parsed.state) === 'OPEN') {
              prUrl = parsed.url
              prNumber = parsed.number
            }
          } catch (err) {
            if (!isNoPrFoundError(err)) throw err
          }

          if (!prUrl) {
            const title = input.prTitle?.trim() || input.commitMessage?.trim() || currentBranch || 'Pull Request'
            const args = ['pr', 'create', '-R', repoSpec, '--title', title, '--body', input.prBody ?? '']
            if (input.draft ?? settings.prDefaultDraft) args.push('--draft')
            if (input.baseBranch?.trim()) args.push('--base', input.baseBranch.trim())
            const created = await cli.runGh(args, { cwd: repo.root, host, signal, timeoutMs: 45_000 })
            prUrl =
              created.stdout
                .trim()
                .split(/\r?\n/)
                .find((line) => /^https?:\/\//i.test(line)) ?? created.stdout.trim()
            prNumber = parsePrUrlNumber(prUrl)
          }
        }

        const steps: string[] = []
        if (createdBranch) steps.push(`checked out ${createdBranch}`)
        if (committed) steps.push('committed')
        if (pushed) steps.push('pushed')
        if (prUrl) steps.push(prNumber ? `opened PR #${prNumber}` : 'opened PR')

        return {
          ok: true,
          branch: currentBranch,
          createdBranch,
          committed,
          pushed,
          prUrl,
          prNumber,
          summary: steps.length > 0 ? steps.join(', ') : 'Working tree already up to date'
        }
      } catch (err) {
        mapAdapterError(err, 'Failed to run Git/GitHub action')
      } finally {
        invalidateCaches()
      }
    },

    async pullCurrentBranch(workspacePath, signal) {
      const settings = await getSettings()
      const vcs = requireVcs()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
      if (!repo) {
        throw new PluginError('GIT_NOT_REPO', 'Workspace is not a Git repository', { outcome: 'response-received' })
      }
      try {
        await vcs.pull(repo.root, undefined, { signal })
        return {
          ok: true,
          summary: 'Pulled latest commits'
        }
      } catch (err) {
        mapAdapterError(err, 'Failed to pull current branch')
      } finally {
        invalidateCaches()
      }
    },

    async submitReview(workspacePath, number, event, body, signal) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      const flag = event === 'APPROVE' ? '--approve' : event === 'REQUEST_CHANGES' ? '--request-changes' : '--comment'
      const args = ['pr', 'review', String(number), '-R', formatRepoSpec(repo.remote), flag]
      if (body?.trim()) args.push('--body', body.trim())
      try {
        await cli.runGh(args, { cwd: repo.root, host: repo.remote.host, signal })
      } catch (err) {
        mapAdapterError(err, 'Failed to submit pull request review')
      } finally {
        invalidateCaches()
      }
    },

    async addComment(workspacePath, number, body, signal) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      try {
        await cli.runGh(['pr', 'comment', String(number), '-R', formatRepoSpec(repo.remote), '--body', body], {
          cwd: repo.root,
          host: repo.remote.host,
          signal
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to post pull request comment')
      } finally {
        invalidateCaches()
      }
    },

    async replyReviewThread(workspacePath, _number, threadId, body, signal) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      try {
        await cli.runGh(
          [
            'api',
            'graphql',
            '-f',
            `query=${REPLY_THREAD_MUTATION}`,
            '-f',
            `threadId=${threadId}`,
            '-f',
            `body=${body}`
          ],
          { cwd: repo.root, host: repo.remote.host, signal }
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to reply to review thread')
      } finally {
        invalidateCaches()
      }
    },

    async setReviewThreadResolved(workspacePath, threadId, resolved, signal) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      const mutation = resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION
      try {
        await cli.runGh(['api', 'graphql', '-f', `query=${mutation}`, '-f', `threadId=${threadId}`], {
          cwd: repo.root,
          host: repo.remote.host,
          signal
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to update review thread status')
      } finally {
        invalidateCaches()
      }
    },

    async mergePullRequest(workspacePath, number, method, deleteBranch, signal) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }

      let inLinkedWorktree = repo.isLinkedWorktree
      if (deleteBranch && !inLinkedWorktree) {
        const canonicalRoot = await realpath(repo.root).catch(() => path.resolve(repo.root))
        const worktrees = await repo.vcs.worktree.list(repo.root, { signal }).catch(() => [])
        for (const wt of worktrees) {
          const canonicalWt = await realpath(wt.path).catch(() => path.resolve(wt.path))
          if (canonicalWt === canonicalRoot) {
            inLinkedWorktree = !wt.isMain
            break
          }
        }
      }

      const args = ['pr', 'merge', String(number), '-R', formatRepoSpec(repo.remote), `--${method}`]
      // Linked worktrees cannot check out the default branch via `gh pr merge --delete-branch`.
      if (deleteBranch && !inLinkedWorktree) args.push('--delete-branch')
      try {
        await cli.runGh(args, { cwd: repo.root, host: repo.remote.host, signal, timeoutMs: 45_000 })
        if (deleteBranch && inLinkedWorktree) {
          await deleteMergedPrHeadBranch({
            cli,
            owner: repo.remote.owner,
            repo: repo.remote.repo,
            prNumber: number,
            defaultBranch: repo.defaultBranch,
            host: repo.remote.host,
            cwd: repo.root,
            signal
          })
        }
      } catch (err) {
        mapAdapterError(err, 'Failed to merge pull request')
      } finally {
        invalidateCaches()
      }
    },

    async listAccountPullRequests(input, signal): Promise<AccountPullRequestInbox> {
      const settings = await getSettings()
      const host = settings.githubHost
      const state: AccountPrStateFilter = input.state ?? 'OPEN'
      const sort: AccountPrSort = input.sort ?? 'updated'
      const filter: AccountPrFilter = input.filter ?? 'all'
      const limit = Math.min(Math.max(input.limit ?? 30, 1), 50)
      const queryText = input.query ?? ''
      const scopedRepo = input.repo?.trim() ? parseRepoSlug(input.repo) : undefined
      const scopedAuthor = input.author?.trim() || undefined
      const scopedLabels = input.labels?.map((l) => l.trim()).filter(Boolean)
      const draftFilter = input.draft ?? 'all'
      const reviewFilter = input.review ?? 'all'
      const checksFilter = input.checks ?? 'all'
      const searchFilters: InboxSearchFilterTokens = {
        repo: scopedRepo,
        author: scopedAuthor,
        labels: scopedLabels,
        draft: draftFilter,
        review: reviewFilter,
        checks: checksFilter
      }
      const cursor = input.cursor?.trim() || undefined
      const canPaginate = filter !== 'all' || Boolean(scopedRepo)
      const activeCursor = canPaginate ? cursor : undefined
      const cacheKey = JSON.stringify([
        host,
        filter,
        state,
        sort,
        limit,
        activeCursor ?? '',
        queryText,
        scopedRepo ?? '',
        scopedAuthor ?? '',
        scopedLabels ?? [],
        draftFilter,
        reviewFilter,
        checksFilter
      ])

      return readWithCache(prInboxCache, cacheKey, 30_000, 20, input.force, signal, async (loadSignal) => {
        const involvementBuckets: ReadonlyArray<{ readonly cat: AccountPrCategory; readonly qualifier: string }> = [
          { cat: 'review_requested', qualifier: 'review-requested:@me' },
          { cat: 'authored', qualifier: 'author:@me' },
          { cat: 'assigned', qualifier: 'assignee:@me' },
          { cat: 'mentioned', qualifier: 'mentions:@me' }
        ]
        const targetBuckets: Array<{ readonly cat: AccountPrCategory; readonly qualifier: string }> =
          filter === 'all'
            ? activeCursor && scopedRepo
              ? [{ cat: 'other' as const, qualifier: '' }]
              : [...involvementBuckets, ...(scopedRepo ? [{ cat: 'other' as const, qualifier: '' }] : [])]
            : involvementBuckets.filter((bucket) => bucket.cat === filter)

        type SingleSearchPayload = {
          data?: {
            viewer?: {
              login?: string
              avatarUrl?: string | null
              repositories?: { nodes?: Array<{ nameWithOwner?: string }> }
            } | null
            search?: {
              issueCount?: number
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
              nodes?: unknown[]
            }
          }
        }

        const queryBucket = async (qualifier: string, includeRepos: boolean): Promise<SingleSearchPayload> => {
          const args = [
            'api',
            'graphql',
            '-f',
            `query=${includeRepos ? ACCOUNT_PR_SEARCH_WITH_REPOS_QUERY : ACCOUNT_PR_SEARCH_QUERY}`,
            '-f',
            `q=${buildSearchString(qualifier, state, sort, queryText, searchFilters)}`,
            '-F',
            `limit=${limit}`
          ]
          if (activeCursor) {
            args.push('-f', `after=${activeCursor}`)
          }
          const res = await runGhWithRetry(args, { host, signal: loadSignal, timeoutMs: 30_000 })
          return JSON.parse(res.stdout) as SingleSearchPayload
        }

        try {
          // Bound concurrent GitHub search queries to waves of 2 to avoid gateway 504 timeouts.
          const results: Array<{
            readonly cat: AccountPrCategory
            readonly settled: PromiseSettledResult<SingleSearchPayload>
          }> = []
          for (let i = 0; i < targetBuckets.length; i += 2) {
            const wave = targetBuckets.slice(i, i + 2)
            const settledWave = await Promise.allSettled(
              wave.map((bucket, idx) => queryBucket(bucket.qualifier, i + idx === 0))
            )
            wave.forEach((bucket, idx) => {
              results.push({ cat: bucket.cat, settled: settledWave[idx] })
            })
          }

          const fulfilled = results.filter(
            (
              entry
            ): entry is {
              readonly cat: AccountPrCategory
              readonly settled: PromiseFulfilledResult<SingleSearchPayload>
            } => entry.settled.status === 'fulfilled'
          )
          if (fulfilled.length === 0) {
            const firstRejected = results.find(
              (entry): entry is { readonly cat: AccountPrCategory; readonly settled: PromiseRejectedResult } =>
                entry.settled.status === 'rejected'
            )
            throw firstRejected?.settled.reason ?? new Error('Failed to load GitHub pull request inbox')
          }

          const counts: {
            authored: number
            review_requested: number
            assigned: number
            mentioned: number
          } = {
            authored: 0,
            review_requested: 0,
            assigned: 0,
            mentioned: 0
          }
          let viewer: {
            login?: string
            avatarUrl?: string | null
            repositories?: { nodes?: Array<{ nameWithOwner?: string }> }
          } | null = null
          const repoSet = new Set<string>()
          const byKey = new Map<string, AccountPullRequestItem & { categories: AccountPrCategory[] }>()
          let totalCount: number | undefined
          let hasNextPage = false
          let endCursor: string | null = null
          const primaryPaginationCat: AccountPrCategory | null = filter !== 'all' ? filter : scopedRepo ? 'other' : null

          for (const entry of fulfilled) {
            const data = entry.settled.value.data
            if (data?.viewer) {
              if (!viewer) viewer = data.viewer
              for (const repoNode of data.viewer.repositories?.nodes ?? []) {
                if (repoNode?.nameWithOwner) repoSet.add(repoNode.nameWithOwner)
              }
            }
            if (entry.cat !== 'other') {
              counts[entry.cat] = data?.search?.issueCount ?? 0
            }
            if (primaryPaginationCat && entry.cat === primaryPaginationCat) {
              if (typeof data?.search?.issueCount === 'number') {
                totalCount = data.search.issueCount
              }
              hasNextPage = Boolean(data?.search?.pageInfo?.hasNextPage)
              endCursor = data?.search?.pageInfo?.endCursor ?? null
            }

            for (const rawNode of data?.search?.nodes ?? []) {
              const node = rawNode as {
                id?: string
                number?: number
                title?: string
                url?: string
                state?: string
                isDraft?: boolean
                createdAt?: string
                updatedAt?: string
                baseRefName?: string
                headRefName?: string
                additions?: number
                deletions?: number
                changedFiles?: number
                reviewDecision?: string | null
                mergeable?: string
                mergeStateStatus?: string
                repository?: { nameWithOwner?: string; name?: string; owner?: { login?: string } }
                author?: { login?: string; avatarUrl?: string | null } | null
                labels?: { nodes?: unknown[] }
                reviewRequests?: { nodes?: unknown[] }
                commits?: {
                  nodes?: Array<{
                    commit?: {
                      statusCheckRollup?: { state?: string; contexts?: RawRollupContextsCounts } | null
                    }
                  }>
                }
              }
              const number = node?.number
              const repoName = node?.repository?.name
              const ownerLogin = node?.repository?.owner?.login
              if (!number || !repoName || !ownerLogin) continue
              const nameWithOwner = node.repository?.nameWithOwner ?? `${ownerLogin}/${repoName}`
              repoSet.add(nameWithOwner)
              const itemKey = `${nameWithOwner}#${number}`
              const existing = byKey.get(itemKey)
              if (existing) {
                if (entry.cat !== 'other' && !existing.categories.includes(entry.cat)) {
                  existing.categories.push(entry.cat)
                }
                continue
              }

              const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup
              const checkSummary = summarizeRollupCounts(rollup?.contexts)

              byKey.set(itemKey, {
                id: node.id ?? itemKey,
                owner: ownerLogin,
                repo: repoName,
                nameWithOwner,
                number,
                title: node.title ?? '',
                url: node.url ?? '',
                state: normalizePrState(node.state),
                isDraft: Boolean(node.isDraft),
                createdAt: node.createdAt ?? '',
                updatedAt: node.updatedAt ?? '',
                baseRefName: node.baseRefName ?? '',
                headRefName: node.headRefName ?? '',
                additions: node.additions ?? 0,
                deletions: node.deletions ?? 0,
                changedFiles: node.changedFiles ?? 0,
                author: node.author?.login ?? 'ghost',
                authorAvatarUrl: node.author?.avatarUrl ?? null,
                reviewDecision: normalizeReviewDecision(node.reviewDecision),
                mergeable: node.mergeable ?? 'UNKNOWN',
                mergeStateStatus: node.mergeStateStatus ?? 'UNKNOWN',
                labels: mapRawLabels(node.labels?.nodes),
                requestedReviewers: mapRequestedReviewers(node.reviewRequests?.nodes),
                checksState: normalizeRollupChecksState(rollup, checkSummary),
                checksTotal: checkSummary.checksTotal,
                checksPassed: checkSummary.checksPassed,
                checksFailed: checkSummary.checksFailed,
                checksPending: checkSummary.checksPending,
                categories: [entry.cat]
              })
            }
          }

          const allItems = [...byKey.values()].sort((a, b) => {
            const left = sort === 'created' ? a.createdAt : a.updatedAt
            const right = sort === 'created' ? b.createdAt : b.updatedAt
            return right.localeCompare(left)
          })
          const filteredItems =
            filter === 'all' ? allItems : allItems.filter((item) => item.categories.includes(filter))

          return {
            viewerLogin: viewer?.login ?? null,
            viewerAvatarUrl: viewer?.avatarUrl ?? null,
            repositories: [...repoSet],
            items: filteredItems,
            totalCount,
            hasNextPage,
            endCursor,
            counts
          }
        } catch (err) {
          mapAdapterError(err, 'Failed to load GitHub pull request inbox')
        }
      })
    },

    async getRepoPullRequestDetail(owner, repo, number, signal, force): Promise<AccountPullRequestDetail | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      const cacheKey = `${host}:${owner}/${repo}#${number}`

      return readWithCache(prDetailCache, cacheKey, 30_000, 50, force, signal, async (loadSignal) => {
        try {
          const res = await runGhWithRetry(
            [
              'api',
              'graphql',
              '-f',
              `query=${REPO_PR_DETAIL_QUERY}`,
              '-f',
              `owner=${owner}`,
              '-f',
              `name=${repo}`,
              '-F',
              `number=${number}`
            ],
            { host, signal: loadSignal, timeoutMs: 30_000 }
          )
          const payload = JSON.parse(res.stdout) as {
            data?: {
              viewer?: { login?: string } | null
              repository?: {
                nameWithOwner?: string
                viewerPermission?: string | null
                mergeCommitAllowed?: boolean
                squashMergeAllowed?: boolean
                rebaseMergeAllowed?: boolean
                pullRequest?: {
                  id?: string
                  number?: number
                  title?: string
                  body?: string
                  state?: string
                  isDraft?: boolean
                  url?: string
                  updatedAt?: string
                  headRefName?: string
                  headRefOid?: string
                  headRef?: { id?: string } | null
                  isCrossRepository?: boolean
                  baseRefName?: string
                  additions?: number
                  deletions?: number
                  changedFiles?: number
                  mergeable?: string
                  mergeStateStatus?: string
                  reviewDecision?: string | null
                  viewerCanUpdate?: boolean
                  viewerCanUpdateBranch?: boolean
                  viewerCanEnableAutoMerge?: boolean
                  viewerCanDisableAutoMerge?: boolean
                  autoMergeRequest?: { mergeMethod?: string; enabledBy?: { login?: string } | null } | null
                  author?: { login?: string; avatarUrl?: string | null } | null
                  labels?: { nodes?: unknown[] }
                  reviewRequests?: { nodes?: unknown[] }
                  commits?: {
                    nodes?: Array<{
                      commit?: { statusCheckRollup?: { contexts?: { nodes?: unknown[] } } | null }
                    }>
                  }
                  commitList?: {
                    nodes?: Array<{
                      commit?: {
                        oid?: string
                        messageHeadline?: string
                        committedDate?: string
                        author?: { name?: string | null; user?: { login?: string } | null } | null
                      }
                    }>
                  }
                  reviews?: { nodes?: Array<Record<string, unknown>> }
                  comments?: { nodes?: unknown[] }
                  files?: {
                    nodes?: Array<{
                      path?: string
                      additions?: number
                      deletions?: number
                      changeType?: string
                      viewerViewedState?: string
                    }>
                  }
                } | null
              } | null
            }
          }
          const repository = payload.data?.repository
          const pr = repository?.pullRequest
          if (!pr?.number) return null
          if (pr.id) prNodeIds.set(cacheKey, { id: pr.id, headRefOid: pr.headRefOid ?? '' })

          const rollupNodes = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes
          const checks = mapRawChecks(rollupNodes)
          const reviewThreads = mapGraphqlReviewThreads(payload)
          const reviews = mapRawReviews(pr.reviews?.nodes)
          const comments = mapRawComments(pr.comments?.nodes)

          // Merge latest non-pending reviewer states with still-pending requested reviewers.
          const reviewerMap = new Map<string, PrReviewer>()
          for (const req of mapRequestedReviewers(pr.reviewRequests?.nodes)) {
            reviewerMap.set(req.login, req)
          }
          for (const revNode of pr.reviews?.nodes ?? []) {
            const r = revNode as { author?: { login?: string; avatarUrl?: string | null } | null; state?: string }
            const login = r.author?.login
            if (!login) continue
            reviewerMap.set(login, {
              login,
              avatarUrl: r.author?.avatarUrl ?? reviewerMap.get(login)?.avatarUrl ?? null,
              state: r.state ?? null
            })
          }

          const files: PrChangedFile[] = (pr.files?.nodes ?? [])
            .filter(
              (
                f
              ): f is {
                path: string
                additions?: number
                deletions?: number
                changeType?: string
                viewerViewedState?: string
              } => Boolean(f?.path)
            )
            .map((f) => ({
              path: f.path,
              additions: f.additions ?? 0,
              deletions: f.deletions ?? 0,
              changeType: f.changeType ?? 'MODIFIED',
              viewerViewedState:
                f.viewerViewedState === 'VIEWED' || f.viewerViewedState === 'DISMISSED'
                  ? (f.viewerViewedState as PrFileViewedState)
                  : 'UNVIEWED'
            }))

          const commits: PrCommitSummary[] = (pr.commitList?.nodes ?? [])
            .map((entry) => entry.commit)
            .filter((c): c is NonNullable<typeof c> => Boolean(c?.oid))
            .map((c) => ({
              oid: c.oid!,
              messageHeadline: c.messageHeadline ?? '',
              committedDate: c.committedDate ?? '',
              author: c.author?.user?.login ?? c.author?.name ?? 'ghost'
            }))

          const permission = repository?.viewerPermission ?? null
          const allowedMergeMethods: PrMergeMethod[] = [
            ...(repository?.mergeCommitAllowed === false ? [] : (['merge'] as const)),
            ...(repository?.squashMergeAllowed === false ? [] : (['squash'] as const)),
            ...(repository?.rebaseMergeAllowed === false ? [] : (['rebase'] as const))
          ]
          const autoMergeMethod = pr.autoMergeRequest?.mergeMethod?.toLowerCase()

          return {
            owner,
            repo,
            nameWithOwner: repository?.nameWithOwner ?? `${owner}/${repo}`,
            number: pr.number,
            title: pr.title ?? '',
            body: pr.body ?? '',
            state: normalizePrState(pr.state),
            isDraft: Boolean(pr.isDraft),
            url: pr.url ?? '',
            headRefName: pr.headRefName ?? '',
            baseRefName: pr.baseRefName ?? '',
            author: pr.author?.login ?? 'ghost',
            authorAvatarUrl: pr.author?.avatarUrl ?? null,
            updatedAt: pr.updatedAt ?? '',
            additions: pr.additions ?? 0,
            deletions: pr.deletions ?? 0,
            changedFiles: pr.changedFiles ?? 0,
            mergeable: pr.mergeable ?? 'UNKNOWN',
            mergeStateStatus: pr.mergeStateStatus ?? 'UNKNOWN',
            reviewDecision: normalizeReviewDecision(pr.reviewDecision),
            labels: mapRawLabels(pr.labels?.nodes),
            reviewers: [...reviewerMap.values()],
            files,
            commits,
            checks,
            reviews,
            reviewThreads,
            comments,
            id: pr.id ?? '',
            headRefOid: pr.headRefOid ?? '',
            headRefExists: pr.headRef !== null,
            isCrossRepository: Boolean(pr.isCrossRepository),
            viewerLogin: payload.data?.viewer?.login ?? null,
            viewerCanWrite: permission === 'ADMIN' || permission === 'MAINTAIN' || permission === 'WRITE',
            viewerCanUpdate: Boolean(pr.viewerCanUpdate),
            viewerCanUpdateBranch: Boolean(pr.viewerCanUpdateBranch),
            viewerCanEnableAutoMerge: Boolean(pr.viewerCanEnableAutoMerge),
            viewerCanDisableAutoMerge: Boolean(pr.viewerCanDisableAutoMerge),
            autoMerge: pr.autoMergeRequest
              ? {
                  method:
                    autoMergeMethod === 'merge' || autoMergeMethod === 'squash' || autoMergeMethod === 'rebase'
                      ? autoMergeMethod
                      : null,
                  enabledBy: pr.autoMergeRequest.enabledBy?.login ?? null
                }
              : null,
            allowedMergeMethods: allowedMergeMethods.length > 0 ? allowedMergeMethods : ['merge', 'squash', 'rebase']
          }
        } catch (err) {
          if (isNoPrFoundError(err)) return null
          mapAdapterError(err, `Failed to load pull request #${number} in ${owner}/${repo}`)
        }
      })
    },

    async getRepoPullRequestDiff(owner, repo, number, commitOid, signal, force) {
      assertValidOwnerRepo(owner, repo)
      if (commitOid !== undefined) assertValidCommitOid(commitOid)
      const settings = await getSettings()
      const host = settings.githubHost
      const cacheKey = `${host}:${owner}/${repo}#${number}@${commitOid ?? 'all'}`
      const args =
        commitOid !== undefined
          ? ['api', `repos/${owner}/${repo}/commits/${commitOid}`, '-H', 'Accept: application/vnd.github.diff']
          : ['pr', 'diff', String(number), '-R', `${owner}/${repo}`]
      return readWithCache(prDiffCache, cacheKey, 60_000, 30, force, signal, async (loadSignal) => {
        try {
          const res = await cli.runGh(args, {
            host,
            signal: loadSignal,
            timeoutMs: 30_000
          })
          const truncated = res.stdout.length > MAX_INBOX_DIFF_BYTES
          return {
            diff: truncated ? res.stdout.slice(0, MAX_INBOX_DIFF_BYTES) : res.stdout,
            truncated
          }
        } catch (err) {
          mapAdapterError(err, `Failed to load diff for pull request #${number} in ${owner}/${repo}`)
        }
      })
    },

    async submitRepoReview(owner, repo, number, event, body, signal, draft) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      try {
        if (draft?.comments?.length) {
          const node = await resolvePullRequestNode(owner, repo, number, host, signal)
          await runGraphqlMutation(
            ADD_REVIEW_WITH_THREADS_MUTATION,
            {
              id: node.id,
              event,
              body: body?.trim() || null,
              commitOID: draft.commitId ?? (node.headRefOid || null),
              threads: draft.comments.map((c) => ({
                path: c.path,
                line: c.line,
                side: c.side,
                body: c.body,
                ...(c.startLine !== undefined && c.startLine !== c.line
                  ? { startLine: c.startLine, startSide: c.startSide ?? c.side }
                  : {})
              }))
            },
            host,
            signal
          )
          return
        }
        const flag = event === 'APPROVE' ? '--approve' : event === 'REQUEST_CHANGES' ? '--request-changes' : '--comment'
        const args = ['pr', 'review', String(number), '-R', `${owner}/${repo}`, flag]
        if (body?.trim()) args.push('--body', body.trim())
        await cli.runGh(args, { host, signal })
      } catch (err) {
        mapAdapterError(err, 'Failed to submit pull request review')
      } finally {
        invalidateCaches()
      }
    },

    async addRepoComment(owner, repo, number, body, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      try {
        await cli.runGh(['pr', 'comment', String(number), '-R', `${owner}/${repo}`, '--body', body], {
          host: settings.githubHost,
          signal
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to post pull request comment')
      } finally {
        invalidateCaches()
      }
    },

    async replyRepoReviewThread(owner, repo, _number, threadId, body, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      try {
        await cli.runGh(
          [
            'api',
            'graphql',
            '-f',
            `query=${REPLY_THREAD_MUTATION}`,
            '-f',
            `threadId=${threadId}`,
            '-f',
            `body=${body}`
          ],
          { host: settings.githubHost, signal }
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to reply to review thread')
      } finally {
        invalidateCaches()
      }
    },

    async setRepoReviewThreadResolved(threadId, resolved, signal) {
      const settings = await getSettings()
      const mutation = resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION
      try {
        await cli.runGh(['api', 'graphql', '-f', `query=${mutation}`, '-f', `threadId=${threadId}`], {
          host: settings.githubHost,
          signal
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to update review thread status')
      } finally {
        invalidateCaches()
      }
    },

    async mergeRepoPullRequest(owner, repo, number, method, deleteBranch, _headRefName, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      const repoSpec = formatRepoSpec({ host, owner, repo })
      try {
        await cli.runGh(['pr', 'merge', String(number), '-R', repoSpec, `--${method}`], {
          host,
          signal,
          timeoutMs: 45_000
        })
        if (deleteBranch) {
          await deleteMergedPrHeadBranch({
            cli,
            owner,
            repo,
            prNumber: number,
            defaultBranch: null,
            host,
            signal
          })
        }
      } catch (err) {
        mapAdapterError(err, 'Failed to merge pull request')
      } finally {
        invalidateCaches()
      }
    },

    async setRepoPullRequestDraft(owner, repo, number, draft, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const args = draft
        ? ['pr', 'ready', '--undo', String(number), '-R', `${owner}/${repo}`]
        : ['pr', 'ready', String(number), '-R', `${owner}/${repo}`]
      try {
        await cli.runGh(args, { host: settings.githubHost, signal })
      } catch (err) {
        mapAdapterError(err, draft ? 'Failed to convert pull request to draft' : 'Failed to mark pull request ready')
      } finally {
        invalidateCaches()
      }
    },

    async setRepoPullRequestState(owner, repo, number, state, signal, comment) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const args =
        state === 'CLOSED'
          ? ['pr', 'close', String(number), '-R', `${owner}/${repo}`]
          : ['pr', 'reopen', String(number), '-R', `${owner}/${repo}`]
      if (comment?.trim()) args.push('--comment', comment.trim())
      try {
        await cli.runGh(args, { host: settings.githubHost, signal })
      } catch (err) {
        mapAdapterError(err, state === 'CLOSED' ? 'Failed to close pull request' : 'Failed to reopen pull request')
      } finally {
        invalidateCaches()
      }
    },

    async updateRepoPullRequest(input, signal) {
      assertValidOwnerRepo(input.owner, input.repo)
      if (input.title === undefined && input.body === undefined) return
      const settings = await getSettings()
      const args = ['pr', 'edit', String(input.number), '-R', `${input.owner}/${input.repo}`]
      if (input.title !== undefined) args.push('--title', input.title.trim())
      if (input.body !== undefined) args.push('--body', input.body)
      try {
        await cli.runGh(args, { host: settings.githubHost, signal })
      } catch (err) {
        mapAdapterError(err, 'Failed to update pull request')
      } finally {
        invalidateCaches()
      }
    },

    async setRepoPullRequestReviewer(input, signal) {
      assertValidOwnerRepo(input.owner, input.repo)
      assertValidLogin(input.login)
      const settings = await getSettings()
      const args = [
        'pr',
        'edit',
        String(input.number),
        '-R',
        `${input.owner}/${input.repo}`,
        input.requested ? '--add-reviewer' : '--remove-reviewer',
        input.login
      ]
      try {
        await cli.runGh(args, { host: settings.githubHost, signal })
      } catch (err) {
        mapAdapterError(err, 'Failed to update pull request reviewers')
      } finally {
        invalidateCaches()
      }
    },

    async setRepoPullRequestLabel(input, signal) {
      assertValidOwnerRepo(input.owner, input.repo)
      const label = assertSafeLabelName(input.label)
      const settings = await getSettings()
      const args = [
        'pr',
        'edit',
        String(input.number),
        '-R',
        `${input.owner}/${input.repo}`,
        input.added ? '--add-label' : '--remove-label',
        label
      ]
      try {
        await cli.runGh(args, { host: settings.githubHost, signal })
      } catch (err) {
        mapAdapterError(err, 'Failed to update pull request labels')
      } finally {
        invalidateCaches()
      }
    },

    async listRepoReviewerCandidates(owner, repo, query, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      const q = (query ?? '').replace(/[\r\n]+/g, ' ').trim()
      return readWithCache(
        reviewerCandidateCache,
        `${host}:${owner}/${repo}?${q}`,
        300_000,
        40,
        false,
        signal,
        async (loadSignal) => {
          try {
            const args = ['api', 'graphql', '-f', `query=${REVIEWER_CANDIDATES_QUERY}`, '-f', `owner=${owner}`]
            args.push('-f', `name=${repo}`)
            if (q) args.push('-f', `q=${q}`)
            const res = await runGhWithRetry(args, { host, signal: loadSignal })
            const nodes = (
              JSON.parse(res.stdout) as {
                data?: { repository?: { assignableUsers?: { nodes?: unknown[] } } | null }
              }
            ).data?.repository?.assignableUsers?.nodes
            return (Array.isArray(nodes) ? nodes : [])
              .map((entry) => {
                const u = (entry ?? {}) as { login?: string; name?: string | null; avatarUrl?: string | null }
                return u.login ? { login: u.login, name: u.name ?? null, avatarUrl: u.avatarUrl ?? null } : null
              })
              .filter((u): u is PrUserCandidate => u !== null)
          } catch (err) {
            mapAdapterError(err, `Failed to load reviewers for ${owner}/${repo}`)
          }
        }
      )
    },

    async listRepoLabelCandidates(owner, repo, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      return readWithCache(
        labelCandidateCache,
        `${host}:${owner}/${repo}`,
        300_000,
        40,
        false,
        signal,
        async (loadSignal) => {
          try {
            const res = await runGhWithRetry(
              ['api', 'graphql', '-f', `query=${LABEL_CANDIDATES_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${repo}`],
              { host, signal: loadSignal }
            )
            const nodes = (
              JSON.parse(res.stdout) as { data?: { repository?: { labels?: { nodes?: unknown[] } } | null } }
            ).data?.repository?.labels?.nodes
            return (Array.isArray(nodes) ? nodes : [])
              .map((entry) => {
                const l = (entry ?? {}) as { name?: string; color?: string; description?: string | null }
                return l.name ? { name: l.name, color: l.color ?? '6b7280', description: l.description ?? null } : null
              })
              .filter((l): l is PrLabelCandidate => l !== null)
          } catch (err) {
            mapAdapterError(err, `Failed to load labels for ${owner}/${repo}`)
          }
        }
      )
    },

    async updateRepoPullRequestBranch(owner, repo, number, method, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      try {
        const node = await resolvePullRequestNode(owner, repo, number, host, signal)
        await runGraphqlMutation(UPDATE_BRANCH_MUTATION, { id: node.id, method }, host, signal)
      } catch (err) {
        mapAdapterError(err, 'Failed to update pull request branch')
      } finally {
        prNodeIds.clear()
        invalidateCaches()
      }
    },

    async setRepoPullRequestAutoMerge(owner, repo, number, enabled, method, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const args = ['pr', 'merge', String(number), '-R', `${owner}/${repo}`]
      if (enabled) args.push('--auto', `--${method ?? 'squash'}`)
      else args.push('--disable-auto')
      try {
        await cli.runGh(args, { host: settings.githubHost, signal, timeoutMs: 45_000 })
      } catch (err) {
        mapAdapterError(err, enabled ? 'Failed to enable auto-merge' : 'Failed to disable auto-merge')
      } finally {
        invalidateCaches()
      }
    },

    async revertRepoPullRequest(owner, repo, number, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      try {
        const node = await resolvePullRequestNode(owner, repo, number, host, signal)
        const data = (await runGraphqlMutation(REVERT_PR_MUTATION, { id: node.id }, host, signal)) as {
          revertPullRequest?: { revertPullRequest?: { number?: number; url?: string } | null } | null
        } | null
        const created = data?.revertPullRequest?.revertPullRequest
        if (!created?.number) throw new Error('GitHub did not return the revert pull request')
        return { number: created.number, url: created.url ?? '' }
      } catch (err) {
        mapAdapterError(err, 'Failed to revert pull request')
      } finally {
        invalidateCaches()
      }
    },

    async deleteRepoBranch(owner, repo, headRefName, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      try {
        await deleteRemoteBranchRef(owner, repo, headRefName, settings.githubHost, signal)
      } catch (err) {
        mapAdapterError(err, 'Failed to delete branch')
      } finally {
        invalidateCaches()
      }
    },

    async editRepoComment(commentId, kind, body, signal) {
      const settings = await getSettings()
      try {
        await runGraphqlMutation(
          kind === 'issue' ? UPDATE_ISSUE_COMMENT_MUTATION : UPDATE_REVIEW_COMMENT_MUTATION,
          { id: commentId, body },
          settings.githubHost,
          signal
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to edit comment')
      } finally {
        invalidateCaches()
      }
    },

    async setReaction(subjectId, content, add, signal) {
      const settings = await getSettings()
      try {
        await runGraphqlMutation(
          add ? ADD_REACTION_MUTATION : REMOVE_REACTION_MUTATION,
          { id: subjectId, content },
          settings.githubHost,
          signal
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to update reaction')
      } finally {
        invalidateCaches()
      }
    },

    async setRepoFileViewed(owner, repo, number, filePath, viewed, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      try {
        const node = await resolvePullRequestNode(owner, repo, number, host, signal)
        await runGraphqlMutation(
          viewed ? MARK_FILE_VIEWED_MUTATION : UNMARK_FILE_VIEWED_MUTATION,
          { id: node.id, path: filePath },
          host,
          signal
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to update file viewed state')
      } finally {
        invalidateCaches()
      }
    },

    async matchLocalWorkspaces(owner, repo, workspacePaths, signal) {
      assertValidOwnerRepo(owner, repo)
      const vcs = opts.getVcsProvider()
      if (!vcs || workspacePaths.length === 0) return []
      const settings = await getSettings()
      const targetOwner = owner.toLowerCase()
      const targetRepo = repo.toLowerCase()

      const results = await Promise.all(
        workspacePaths.map(async (workspacePath) => {
          const detected = await vcs.detectRepository(workspacePath, { signal }).catch(() => null)
          if (!detected || detected.remotes.length === 0) return null
          const origin = detected.remotes.find((r) => r.name === 'origin')
          const ordered = origin ? [origin, ...detected.remotes.filter((r) => r.name !== 'origin')] : detected.remotes
          for (const remote of ordered) {
            const parsed = parseGitHubRemoteUrl(remote.url, settings.githubHost)
            if (parsed && parsed.owner.toLowerCase() === targetOwner && parsed.repo.toLowerCase() === targetRepo) {
              return { path: workspacePath, remoteName: remote.name }
            }
          }
          return null
        })
      )
      return results.filter((item): item is { readonly path: string; readonly remoteName: string } => item !== null)
    },

    async cloneRepo(owner, repo, signal) {
      assertValidOwnerRepo(owner, repo)
      const reposRoot = opts.reposDir ?? (opts.dataDir ? path.join(opts.dataDir, 'repos') : null)
      if (!reposRoot) {
        throw new PluginError(
          'GITHUB_DATA_DIR_UNAVAILABLE',
          'Plugin data directory is unavailable for repository clone',
          {
            outcome: 'not-dispatched'
          }
        )
      }
      const settings = await getSettings()
      const targetDir = path.join(reposRoot, owner, repo)
      const existing = await this.matchLocalWorkspaces(owner, repo, [targetDir], signal)
      if (existing.length > 0) {
        return { path: targetDir, reused: true }
      }
      await mkdir(path.dirname(targetDir), { recursive: true })
      try {
        await cli.runGh(['repo', 'clone', `${owner}/${repo}`, targetDir], {
          host: settings.githubHost,
          signal,
          timeoutMs: 180_000
        })
      } catch (err) {
        mapAdapterError(err, `Failed to clone ${owner}/${repo}`)
      }
      return { path: targetDir, reused: false }
    },

    async listAccountIssues(input, signal): Promise<AccountIssueList> {
      const settings = await getSettings()
      const host = settings.githubHost
      const limit = Math.min(Math.max(input.limit ?? 30, 1), 50)
      const q = buildIssueSearchString(input)
      const cacheKey = JSON.stringify([host, limit, q])

      return readWithCache(issueListCache, cacheKey, 30_000, 20, input.force, signal, async (loadSignal) => {
        try {
          const res = await runGhWithRetry(
            ['api', 'graphql', '-f', `query=${ACCOUNT_ISSUES_QUERY}`, '-f', `q=${q}`, '-F', `limit=${limit}`],
            { host, signal: loadSignal, timeoutMs: 30_000 }
          )
          const payload = JSON.parse(res.stdout) as {
            data?: {
              viewer?: {
                login?: string
                avatarUrl?: string | null
                repositories?: { nodes?: Array<{ nameWithOwner?: string }> }
              } | null
              issues?: { issueCount?: number; nodes?: unknown[] }
            }
          }
          const viewer = payload.data?.viewer
          const repositories = (viewer?.repositories?.nodes ?? [])
            .map((r) => r?.nameWithOwner)
            .filter((name): name is string => Boolean(name))

          const items: AccountIssueItem[] = []
          for (const rawNode of payload.data?.issues?.nodes ?? []) {
            const node = (rawNode ?? {}) as {
              id?: string
              number?: number
              title?: string
              url?: string
              state?: string
              stateReason?: string | null
              createdAt?: string
              updatedAt?: string
              repository?: { nameWithOwner?: string; name?: string; owner?: { login?: string } }
              author?: { login?: string; avatarUrl?: string | null } | null
              assignees?: { nodes?: unknown[] }
              labels?: { nodes?: unknown[] }
              comments?: { totalCount?: number }
            }
            const owner = node.repository?.owner?.login
            const repo = node.repository?.name
            if (!node.number || !owner || !repo) continue
            const nameWithOwner = node.repository?.nameWithOwner ?? `${owner}/${repo}`
            items.push({
              id: node.id ?? `${nameWithOwner}#${node.number}`,
              owner,
              repo,
              nameWithOwner,
              number: node.number,
              title: node.title ?? '',
              url: node.url ?? '',
              state: node.state === 'CLOSED' ? 'CLOSED' : 'OPEN',
              stateReason: node.stateReason ?? null,
              createdAt: node.createdAt ?? '',
              updatedAt: node.updatedAt ?? '',
              author: node.author?.login ?? 'ghost',
              authorAvatarUrl: node.author?.avatarUrl ?? null,
              assignees: mapIssueAssignees(node.assignees?.nodes),
              labels: mapRawLabels(node.labels?.nodes),
              commentsCount: node.comments?.totalCount ?? 0
            })
          }

          return {
            viewerLogin: viewer?.login ?? null,
            viewerAvatarUrl: viewer?.avatarUrl ?? null,
            repositories,
            totalCount: payload.data?.issues?.issueCount ?? items.length,
            items
          }
        } catch (err) {
          mapAdapterError(err, 'Failed to load GitHub issues')
        }
      })
    },

    async getRepoIssueDetail(owner, repo, number, signal, force): Promise<AccountIssueDetail | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      const cacheKey = `${host}:${owner}/${repo}#${number}`

      return readWithCache(issueDetailCache, cacheKey, 30_000, 50, force, signal, async (loadSignal) => {
        try {
          const res = await runGhWithRetry(
            [
              'api',
              'graphql',
              '-f',
              `query=${REPO_ISSUE_DETAIL_QUERY}`,
              '-f',
              `owner=${owner}`,
              '-f',
              `name=${repo}`,
              '-F',
              `number=${number}`
            ],
            { host, signal: loadSignal, timeoutMs: 30_000 }
          )
          const payload = JSON.parse(res.stdout) as {
            data?: {
              repository?: {
                nameWithOwner?: string
                issue?: {
                  number?: number
                  title?: string
                  body?: string
                  url?: string
                  state?: string
                  stateReason?: string | null
                  createdAt?: string
                  updatedAt?: string
                  author?: { login?: string; avatarUrl?: string | null } | null
                  assignees?: { nodes?: unknown[] }
                  labels?: { nodes?: unknown[] }
                  comments?: { nodes?: unknown[] }
                } | null
              } | null
            }
          }
          const issue = payload.data?.repository?.issue
          if (!issue?.number) return null

          const comments: IssueComment[] = (issue.comments?.nodes ?? []).map((entry, idx) => {
            const c = (entry ?? {}) as {
              id?: string
              body?: string
              createdAt?: string
              url?: string
              author?: { login?: string; avatarUrl?: string | null } | null
            }
            return {
              id: c.id ?? `issue-comment-${idx}`,
              author: c.author?.login ?? 'ghost',
              authorAvatarUrl: c.author?.avatarUrl ?? null,
              body: c.body ?? '',
              createdAt: c.createdAt ?? '',
              url: c.url
            }
          })

          return {
            owner,
            repo,
            nameWithOwner: payload.data?.repository?.nameWithOwner ?? `${owner}/${repo}`,
            number: issue.number,
            title: issue.title ?? '',
            body: issue.body ?? '',
            url: issue.url ?? '',
            state: issue.state === 'CLOSED' ? 'CLOSED' : 'OPEN',
            stateReason: issue.stateReason ?? null,
            createdAt: issue.createdAt ?? '',
            updatedAt: issue.updatedAt ?? '',
            author: issue.author?.login ?? 'ghost',
            authorAvatarUrl: issue.author?.avatarUrl ?? null,
            assignees: mapIssueAssignees(issue.assignees?.nodes),
            labels: mapRawLabels(issue.labels?.nodes),
            comments
          }
        } catch (err) {
          if (isNoPrFoundError(err)) return null
          mapAdapterError(err, `Failed to load issue #${number} in ${owner}/${repo}`)
        }
      })
    },

    async addRepoIssueComment(owner, repo, number, body, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      try {
        await cli.runGh(['issue', 'comment', String(number), '-R', `${owner}/${repo}`, '--body', body], {
          host: settings.githubHost,
          signal
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to post issue comment')
      } finally {
        invalidateCaches()
      }
    },

    async setRepoIssueState(owner, repo, number, state, reason, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const args =
        state === 'CLOSED'
          ? [
              'issue',
              'close',
              String(number),
              '-R',
              `${owner}/${repo}`,
              '--reason',
              reason === 'not_planned' ? 'not planned' : 'completed'
            ]
          : ['issue', 'reopen', String(number), '-R', `${owner}/${repo}`]
      try {
        await cli.runGh(args, { host: settings.githubHost, signal })
      } catch (err) {
        mapAdapterError(err, 'Failed to update issue state')
      } finally {
        invalidateCaches()
      }
    },

    async toggleRepoIssueAssignee(owner, repo, number, login, assigned, signal) {
      assertValidOwnerRepo(owner, repo)
      assertValidLogin(login)
      const settings = await getSettings()
      const flag = assigned ? '--add-assignee' : '--remove-assignee'
      try {
        await cli.runGh(['issue', 'edit', String(number), '-R', `${owner}/${repo}`, flag, login], {
          host: settings.githubHost,
          signal
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to update issue assignee')
      } finally {
        invalidateCaches()
      }
    },

    async toggleRepoIssueLabel(owner, repo, number, label, added, signal) {
      assertValidOwnerRepo(owner, repo)
      const safeLabel = assertSafeLabelName(label)
      const settings = await getSettings()
      const flag = added ? '--add-label' : '--remove-label'
      try {
        await cli.runGh(['issue', 'edit', String(number), '-R', `${owner}/${repo}`, flag, safeLabel], {
          host: settings.githubHost,
          signal
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to update issue label')
      } finally {
        invalidateCaches()
      }
    }
  }
}
