import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import { PluginError, PluginErrorCode, type PluginEventEmitter } from '@cherrystudio/plugin-sdk'
import type { PluginCache, QueryClient } from '@cherrystudio/plugin-sdk/server'
import {
  type CloneProgressUpdate,
  createCloneProgressStream,
  parseTargetBranchRef,
  sanitizeCloneLogLine,
  type VcsProvider,
  type VcsPushTarget,
  type VcsRemoteInfo,
  type VcsTargetBranch
} from '@cherrystudio/plugin-vcs/contract'

import { githubEvents } from '../events'
import { PR_ARTIFACT_CREDENTIAL_CHANGED, selectPrArtifacts } from '../prArtifacts'
import { repositoryName, summarizePrChecks } from '../review'
import { CliBinaryUnavailableError, CliCommandError, type GhCliRunner } from './cli'
import {
  affectsItem,
  type ChangeTarget,
  type GitHubReader,
  invalidate,
  readGitHub,
  trim,
  type Resource
} from './githubQueries'
import type {
  AccountIssueCommentsPage,
  AccountIssueDetail,
  AccountIssueItem,
  AccountIssueList,
  AccountIssueOverview,
  AccountIssueScope,
  AccountIssueSort,
  AccountIssueStateFilter,
  AccountPrCategory,
  AccountPrFilter,
  AccountPrSort,
  AccountPrStateFilter,
  AccountPullRequestChecks,
  AccountPullRequestDetail,
  AccountPullRequestFiles,
  AccountPullRequestInbox,
  AccountPullRequestItem,
  AccountPullRequestOverview,
  AccountPullRequestTimeline,
  AccountRepoItem,
  AccountRepoList,
  ExpectedGitHubRepo,
  GitHubItemTarget,
  GhAuthStatus,
  IssueAssignee,
  IssueComment,
  MergePullRequestOutput,
  PrArtifact,
  PrArtifactsInput,
  PrArtifactsResult,
  PrChangedFile,
  PrCommitSummary,
  PrDetailSeed,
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
  readonly sessionId?: string
  readonly action: 'commit' | 'push' | 'commit_push' | 'commit_push_pr' | 'create_pr'
  readonly expectedRepo?: GitHubRemoteInfo
  readonly expectedBranch?: string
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
  readonly reader?: GitHubReader
  readonly authForHost?: (host: string) => Promise<GhAuthStatus>
  readonly agent?: { freshMs: number; staleMs: number }
}

export interface GitHubAdapter {
  invalidatePullRequest(target: GitHubItemTarget): void
  invalidateIssue(target: GitHubItemTarget): void
  invalidateList(kind: 'pr' | 'issue', host: string): void
  invalidateArtifacts(target: PrArtifactsInput): void
  getAuthStatus(signal?: AbortSignal, force?: boolean, host?: string): Promise<GhAuthStatus>
  getWorkspacePullRequest(
    workspacePath: string,
    number: number,
    signal: AbortSignal
  ): Promise<Pick<PullRequestSummary, 'number' | 'title' | 'state'>>
  getWorkspaceStatus(
    workspacePath: string,
    options?: AbortSignal | WorkspaceStatusQueryOptions
  ): Promise<WorkspaceGitHubStatus>
  getPullRequestDetail(
    workspacePath: string,
    number?: number,
    signal?: AbortSignal,
    opts?: { readonly sessionId?: string; readonly expectedRepo?: ExpectedGitHubRepo; readonly force?: boolean }
  ): Promise<PullRequestDetail | null>
  listAccountIssues(input: AccountIssuesQuery, signal?: AbortSignal, reader?: GitHubReader): Promise<AccountIssueList>
  getRepoIssueDetail(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean,
    reader?: GitHubReader
  ): Promise<AccountIssueDetail | null>
  getRepoIssueOverview?(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean,
    reader?: GitHubReader
  ): Promise<AccountIssueOverview | null>
  getRepoIssueComments?(
    owner: string,
    repo: string,
    number: number,
    opts?: { readonly after?: string; readonly limit?: number; readonly force?: boolean },
    signal?: AbortSignal,
    reader?: GitHubReader
  ): Promise<AccountIssueCommentsPage>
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
  listAccountPullRequests(
    input: AccountInboxQuery,
    signal?: AbortSignal,
    reader?: GitHubReader
  ): Promise<AccountPullRequestInbox>
  peekPullRequestSeed?(owner: string, repo: string, number: number, explicitHost?: string): PrDetailSeed | undefined
  getRepoPullRequestOverview?(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean,
    explicitHost?: string,
    reader?: GitHubReader
  ): Promise<AccountPullRequestOverview | null>
  getRepoPullRequestTimeline?(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean,
    explicitHost?: string,
    reader?: GitHubReader
  ): Promise<AccountPullRequestTimeline | null>
  getRepoPullRequestChecks?(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean,
    explicitHost?: string,
    reader?: GitHubReader
  ): Promise<AccountPullRequestChecks | null>
  getRepoPullRequestFiles?(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean,
    explicitHost?: string,
    reader?: GitHubReader
  ): Promise<AccountPullRequestFiles | null>
  getRepoPullRequestDetail(
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
    force?: boolean,
    explicitHost?: string,
    reader?: GitHubReader
  ): Promise<AccountPullRequestDetail | null>
  getRepoPullRequestDiff(
    owner: string,
    repo: string,
    number: number,
    commitOid?: string,
    signal?: AbortSignal,
    force?: boolean,
    revision?: { readonly baseRefOid?: string; readonly headRefOid?: string; readonly pinnedHost?: string }
  ): Promise<{ readonly diff: string; readonly truncated: boolean; readonly commitOid?: string }>
  submitRepoReview(
    owner: string,
    repo: string,
    number: number,
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body?: string,
    signal?: AbortSignal,
    draft?: { readonly comments?: readonly PrDraftReviewComment[]; readonly commitId?: string },
    explicitHost?: string
  ): Promise<void>
  addRepoComment(
    owner: string,
    repo: string,
    number: number,
    body: string,
    signal?: AbortSignal,
    explicitHost?: string
  ): Promise<void>
  replyRepoReviewThread(
    owner: string,
    repo: string,
    number: number,
    threadId: string,
    body: string,
    signal?: AbortSignal,
    explicitHost?: string
  ): Promise<void>
  setRepoReviewThreadResolved(
    threadId: string,
    resolved: boolean,
    signal?: AbortSignal,
    explicitHost?: string,
    review?: GitHubItemTarget
  ): Promise<void>
  mergeRepoPullRequest(
    owner: string,
    repo: string,
    number: number,
    method: PrMergeMethod,
    deleteBranch?: boolean,
    headRefName?: string,
    signal?: AbortSignal,
    expectedHeadOid?: string,
    explicitHost?: string,
    bypassBranchProtection?: boolean
  ): Promise<MergePullRequestOutput>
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
  deleteRepoBranch(
    owner: string,
    repo: string,
    headRefName: string,
    signal?: AbortSignal,
    review?: GitHubItemTarget
  ): Promise<void>
  editRepoComment(
    commentId: string,
    kind: 'issue' | 'review',
    body: string,
    signal?: AbortSignal,
    review?: GitHubItemTarget
  ): Promise<void>
  setReaction(
    subjectId: string,
    content: PrReactionContent,
    add: boolean,
    signal?: AbortSignal,
    review?: GitHubItemTarget
  ): Promise<void>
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
    signal?: AbortSignal,
    pinnedHost?: string
  ): Promise<Array<{ readonly path: string; readonly remoteName: string }>>
  preflightCloneRepo(
    owner: string,
    repo: string,
    signal?: AbortSignal,
    host?: string
  ): Promise<
    { readonly status: 'ready'; readonly path: string } | { readonly status: 'clone'; readonly targetPath: string }
  >
  cloneRepo(
    owner: string,
    repo: string,
    signal?: AbortSignal,
    options?: { readonly host?: string; readonly onProgress?: (update: CloneProgressUpdate) => void }
  ): Promise<{ readonly path: string; readonly reused: boolean }>
  listAccountRepos(
    input: { readonly query?: string; readonly limit?: number; readonly cursor?: string; readonly force?: boolean },
    signal?: AbortSignal
  ): Promise<AccountRepoList>
  getPrArtifactCredential(host: string, signal?: AbortSignal, refresh?: boolean): Promise<string>
  listPrArtifacts(target: PrArtifactsInput, signal?: AbortSignal, reader?: GitHubReader): Promise<PrArtifactsResult>
  getCheckLog(
    workspacePath: string | undefined,
    runId: string,
    opts?: {
      readonly jobId?: string
      readonly jobName?: string
      readonly host?: string
      readonly owner?: string
      readonly repo?: string
    },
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
    signal?: AbortSignal,
    expectedRepo?: ExpectedGitHubRepo
  ): Promise<void>
  addComment(
    workspacePath: string,
    number: number,
    body: string,
    signal?: AbortSignal,
    expectedRepo?: ExpectedGitHubRepo
  ): Promise<void>
  replyReviewThread(
    workspacePath: string,
    number: number,
    threadId: string,
    body: string,
    signal?: AbortSignal,
    expectedRepo?: ExpectedGitHubRepo
  ): Promise<void>
  setReviewThreadResolved(
    workspacePath: string,
    threadId: string,
    resolved: boolean,
    signal?: AbortSignal,
    expectedRepo?: ExpectedGitHubRepo
  ): Promise<void>
  mergePullRequest(
    workspacePath: string,
    number: number,
    method: PrMergeMethod,
    deleteBranch?: boolean,
    signal?: AbortSignal,
    expectedRepo?: ExpectedGitHubRepo,
    bypassBranchProtection?: boolean
  ): Promise<MergePullRequestOutput>
}

function assertExpectedRepo(actual: GitHubRemoteInfo, expected?: ExpectedGitHubRepo): void {
  if (!expected) return
  if (
    normalizeGitHubHost(actual.host) !== normalizeGitHubHost(expected.host) ||
    actual.owner.toLowerCase() !== expected.owner.trim().toLowerCase() ||
    actual.repo.toLowerCase() !== expected.repo.trim().toLowerCase()
  ) {
    throw new PluginError(
      PluginErrorCode.CONFLICT,
      `Workspace repository changed from ${expected.owner}/${expected.repo} to ${actual.owner}/${actual.repo}; refresh and retry`,
      { outcome: 'response-received' }
    )
  }
}

export function formatRepoSpec(remote: Pick<GitHubRemoteInfo, 'host' | 'owner' | 'repo'>): string {
  // Always qualify with host so gh CLI never resolves unqualified owner/repo against a different Enterprise host.
  const host = normalizeGitHubHost(remote.host)
  return `${host}/${remote.owner}/${remote.repo}`
}

export interface PrMergeHeadSnapshot {
  readonly state?: string
  readonly headRefName?: string
  readonly headRefOid?: string
  readonly isCrossRepository?: boolean
  readonly headRepository?: { readonly name?: string } | null
  readonly headRepositoryOwner?: { readonly login?: string } | null
}

function isEligibleSameRepoHeadSnapshot(
  prInfo: PrMergeHeadSnapshot,
  opts: {
    readonly expectedState: 'OPEN' | 'MERGED'
    readonly owner: string
    readonly repo: string
    readonly defaultBranch: string | null | undefined
  }
): { readonly headRefName: string; readonly headRefOid: string } | null {
  const headRefName = prInfo.headRefName?.trim()
  const headRefOid = prInfo.headRefOid?.trim()
  if (prInfo.state !== opts.expectedState || prInfo.isCrossRepository || !headRefName || !headRefOid) {
    return null
  }
  if (opts.defaultBranch && headRefName === opts.defaultBranch) {
    return null
  }
  const headOwner = prInfo.headRepositoryOwner?.login?.trim()
  const headRepoName = prInfo.headRepository?.name?.trim()
  if (
    !headOwner ||
    !headRepoName ||
    headOwner.toLowerCase() !== opts.owner.toLowerCase() ||
    headRepoName.toLowerCase() !== opts.repo.toLowerCase()
  ) {
    return null
  }
  return { headRefName, headRefOid }
}

function isMissingGitRefError(err: unknown): boolean {
  const msg =
    err instanceof CliCommandError
      ? `${err.message}\n${err.stderr}\n${err.stdout}`
      : err instanceof Error
        ? err.message
        : String(err)
  return /Reference does not exist|Not Found|\bHTTP\s+404\b|\(404\)/i.test(msg)
}

export async function deleteMergedPrHeadBranch(opts: {
  readonly cli: GhCliRunner
  readonly owner: string
  readonly repo: string
  readonly prNumber: number
  readonly defaultBranch?: string | null
  readonly expectedHeadRefOid?: string | null
  readonly expectedHeadRefName?: string | null
  readonly prInfo?: PrMergeHeadSnapshot
  readonly host: string
  readonly cwd?: string
  readonly signal?: AbortSignal
}): Promise<boolean> {
  const host = normalizeGitHubHost(opts.host)
  const repoSpec = formatRepoSpec({ host, owner: opts.owner, repo: opts.repo })
  let prInfo = opts.prInfo
  if (!prInfo) {
    const viewRes = await opts.cli.runGh(
      [
        'pr',
        'view',
        String(opts.prNumber),
        '-R',
        repoSpec,
        '--json',
        'state,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner'
      ],
      { cwd: opts.cwd, host, signal: opts.signal }
    )
    prInfo = JSON.parse(viewRes.stdout) as PrMergeHeadSnapshot
  }

  const eligible = isEligibleSameRepoHeadSnapshot(prInfo, {
    expectedState: 'MERGED',
    owner: opts.owner,
    repo: opts.repo,
    defaultBranch: opts.defaultBranch
  })
  if (!eligible) return false
  if (opts.expectedHeadRefName && eligible.headRefName !== opts.expectedHeadRefName) {
    return false
  }
  if (opts.expectedHeadRefOid && eligible.headRefOid !== opts.expectedHeadRefOid) {
    return false
  }
  const expectedSha = opts.expectedHeadRefOid ?? eligible.headRefOid

  const encodedRef = eligible.headRefName.split('/').map(encodeURIComponent).join('/')
  // Verify the live remote ref still points to the merged head OID before deleting so recreated branches survive.
  let refCheckRes: { readonly stdout: string; readonly stderr: string }
  try {
    refCheckRes = await opts.cli.runGh(
      ['api', '--hostname', host, `repos/${opts.owner}/${opts.repo}/git/ref/heads/${encodedRef}`],
      { cwd: opts.cwd, host, signal: opts.signal }
    )
  } catch (err) {
    if (isMissingGitRefError(err)) {
      return false
    }
    throw err
  }

  const expectedRefName = `refs/heads/${eligible.headRefName}`
  interface GitRefEntry {
    readonly ref?: string
    readonly object?: { readonly sha?: string }
  }
  const parsedRef = JSON.parse(refCheckRes.stdout) as GitRefEntry | GitRefEntry[]
  let exactRef: GitRefEntry | undefined
  if (Array.isArray(parsedRef)) {
    exactRef = parsedRef.find((entry) => entry.ref === expectedRefName)
  } else if (!parsedRef.ref || parsedRef.ref === expectedRefName) {
    exactRef = parsedRef
  }
  if (exactRef?.object?.sha?.trim() !== expectedSha) {
    return false
  }

  let deleted = true
  await opts.cli
    .runGh(
      ['api', '--hostname', host, '-X', 'DELETE', `repos/${opts.owner}/${opts.repo}/git/refs/heads/${encodedRef}`],
      {
        cwd: opts.cwd,
        host,
        signal: opts.signal
      }
    )
    .catch((err) => {
      if (isMissingGitRefError(err)) {
        deleted = false
        return
      }
      throw err
    })
  return deleted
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

  const cleanPath = pathPart.replace(/\/+$/, '').replace(/\.git$/i, '')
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
  if (
    conclusion === 'STALE' ||
    status === 'QUEUED' ||
    status === 'IN_PROGRESS' ||
    status === 'PENDING' ||
    conclusion === 'PENDING' ||
    conclusion === 'EXPECTED' ||
    conclusion === 'QUEUED' ||
    conclusion === 'IN_PROGRESS' ||
    conclusion === 'WAITING' ||
    conclusion === 'REQUESTED'
  ) {
    return 'PENDING'
  }
  // Treat stale or unrecognized conclusions as pending so they never count toward passed checks.
  return 'PENDING'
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
    const runId = extractRunId(detailsUrl)
    const jobId = extractJobId(detailsUrl)
    const workflowName = item.workflowName?.trim() || item.checkSuite?.workflowRun?.workflow?.name?.trim() || null
    return {
      id: `${runId ?? 'no-run'}:${jobId ?? name}:${idx}`,
      name,
      status: (item.status ?? item.state ?? 'UNKNOWN').toUpperCase(),
      conclusion: item.conclusion ?? item.state ?? null,
      normalizedState: normalizeCheckState(item),
      detailsUrl,
      runId,
      ...(jobId ? { jobId } : {}),
      workflowName,
      ...(item.startedAt ? { startedAt: item.startedAt } : {}),
      ...(item.completedAt ? { completedAt: item.completedAt } : {}),
      ...(item.description ? { description: item.description } : {})
    }
  })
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

  return sanitizeCloneLogLine(trimmed)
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

function hasDuplicateRateLimitBody(stderr: string, stdout: string): boolean {
  const summary = /^gh: (.+) \(HTTP (?:403|429)\)$/.exec(stderr)?.[1]
  if (!summary || !/\brate limit\b/i.test(summary) || !stdout.trimStart().startsWith('{')) return false

  try {
    const body = JSON.parse(stdout) as { readonly message?: unknown }
    return body.message === summary
  } catch {
    return false
  }
}

function mapAdapterError(error: unknown, fallbackMessage: string): never {
  if (error instanceof PluginError) throw error
  if (error instanceof CliBinaryUnavailableError) {
    throw new PluginError(error.code, error.message, { outcome: 'response-received', cause: error })
  }
  if (error instanceof CliCommandError) {
    const stderr = error.stderr.trim()
    const message = sanitizeGitHubErrorMessage(
      hasDuplicateRateLimitBody(stderr, error.stdout) ? stderr : `${error.stderr}\n${error.stdout}`
    )
    if (/not logged into any github|authentication failed|gh auth login/i.test(message)) {
      throw new PluginError('GH_UNAUTHENTICATED', message || 'GitHub CLI is not authenticated.', {
        outcome: 'response-received',
        cause: error
      })
    }
    throw new PluginError(PluginErrorCode.INTERNAL, message || fallbackMessage, {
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

const MAX_PR_LOOKUP_PAGES = 5
const MAX_CHECK_CONTEXT_PAGES = 10

const PR_LOOKUP_NODE_SELECTION = `
  pageInfo {
    hasNextPage
    endCursor
  }
  nodes {
    number
    title
    state
    isDraft
    mergeable
    mergeStateStatus
    isInMergeQueue
    url
    headRefName
    baseRefName
    reviewDecision
    headRepositoryOwner {
      login
    }
    commits(last: 1) {
      nodes {
        commit {
          statusCheckRollup {
            state
            contexts(first: 100) {
              totalCount
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                __typename
                ... on CheckRun {
                  name
                  status
                  conclusion
                  detailsUrl
                }
                ... on StatusContext {
                  context
                  state
                  targetUrl
                }
              }
            }
          }
        }
      }
    }
  }
`

const PR_SUMMARY_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) { number title state }
  }
}
`

const prSummaryResult = z.object({
  viewer: z.object({ login: z.string().min(1) }),
  repository: z.object({
    nameWithOwner: z.string(),
    pullRequest: z.object({ number: z.int(), title: z.string(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']) })
  })
})

const PR_OPEN_BY_HEAD_QUERY = `
query($owner: String!, $name: String!, $headRefName: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $headRefName, states: [OPEN], first: 50, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      ${PR_LOOKUP_NODE_SELECTION}
    }
  }
}
`

const PR_CLOSED_BY_HEAD_QUERY = `
query($owner: String!, $name: String!, $headRefName: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $headRefName, states: [MERGED, CLOSED], first: 50, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      ${PR_LOOKUP_NODE_SELECTION}
    }
  }
}
`

const PR_CHECK_CONTEXTS_PAGE_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
              contexts(first: 100, after: $after) {
                pageInfo {
                  hasNextPage
                  endCursor
                }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`

const PR_PRE_MERGE_SNAPSHOT_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequest(number: $number) {
      state
      headRefName
      headRefOid
      isCrossRepository
      headRepository { name }
      headRepositoryOwner { login }
    }
  }
}
`

const PR_POST_MERGE_STATUS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      headRefName
      headRefOid
      isCrossRepository
      headRepository { name }
      headRepositoryOwner { login }
      autoMergeRequest { enabledAt }
    }
  }
}
`

const MAX_REVIEW_THREAD_PAGES = 5

const PR_REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    viewerPermission
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          startLine
          comments(first: 50) {
            pageInfo {
              hasNextPage
            }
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

const ADD_REVIEW_MUTATION = `
mutation($id: ID!, $event: PullRequestReviewEvent!, $body: String, $commitOID: GitObjectID) {
  addPullRequestReview(input: { pullRequestId: $id, event: $event, body: $body, commitOID: $commitOID }) {
    pullRequestReview { id }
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
const CLONE_LOCK_STALE_GRACE_MS = 5_000
const RENAME_CONFLICT_CODES = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'ENOTDIR', 'EISDIR'])

function isValidRepoSegment(segment: string): boolean {
  return REPO_SEGMENT_RE.test(segment) && segment !== '.' && segment !== '..'
}

function parseGitHubRemoteInfo(remote: VcsRemoteInfo, targetHost: string): GitHubRemoteInfo | null {
  return (
    parseGitHubRemoteUrl(remote.url, targetHost) ??
    (remote.configuredUrl ? parseGitHubRemoteUrl(remote.configuredUrl, targetHost) : null)
  )
}

function findMatchingGitHubRemote(
  remotes: readonly VcsRemoteInfo[],
  owner: string,
  repo: string,
  targetHost: string
): VcsRemoteInfo | null {
  const targetOwner = owner.toLowerCase()
  const targetRepo = repo.toLowerCase()
  const origin = remotes.find((r) => r.name === 'origin')
  const ordered = origin ? [origin, ...remotes.filter((r) => r.name !== 'origin')] : remotes
  for (const remote of ordered) {
    const parsed = parseGitHubRemoteInfo(remote, targetHost)
    if (
      parsed &&
      parsed.host.toLowerCase() === targetHost &&
      parsed.owner.toLowerCase() === targetOwner &&
      parsed.repo.toLowerCase() === targetRepo
    ) {
      return remote
    }
  }
  return null
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function isFilesystemRootPath(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return false
  const resolved = path.resolve(trimmed)
  if (path.parse(resolved).root === resolved) return true
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\')) {
    const winNorm = path.win32.normalize(trimmed)
    return path.win32.parse(winNorm).root === winNorm
  }
  return false
}

async function canonicalizePath(target: string): Promise<string> {
  const trailing: string[] = []
  let current = path.resolve(target)
  while (true) {
    try {
      const resolved = await realpath(current)
      return trailing.length === 0 ? resolved : path.join(resolved, ...trailing.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return trailing.length === 0 ? current : path.join(current, ...trailing.reverse())
      }
      trailing.push(path.basename(current))
      current = parent
    }
  }
}

async function isSafeManagedRoot(candidate: string): Promise<boolean> {
  const trimmed = candidate.trim()
  if (!trimmed || isFilesystemRootPath(trimmed)) return false
  const canonical = await canonicalizePath(path.resolve(trimmed))
  return !isFilesystemRootPath(canonical)
}

async function assertSafeCloneDestination(reposRoot: string, targetDir: string): Promise<void> {
  if (!(await isSafeManagedRoot(reposRoot))) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      'Repository storage directory must not be a filesystem root',
      {
        outcome: 'not-dispatched'
      }
    )
  }
  const resolvedRoot = path.resolve(reposRoot)
  const resolvedTarget = path.resolve(targetDir)
  if (!isWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Repository clone target escapes storage root', {
      outcome: 'not-dispatched'
    })
  }

  // Reject symlinked host, owner, or repo segments under reposRoot before writing or inspecting.
  const segments = path.relative(resolvedRoot, resolvedTarget).split(path.sep).filter(Boolean)
  let cursor = resolvedRoot
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    try {
      const stats = await lstat(cursor)
      if (stats.isSymbolicLink()) {
        throw new PluginError(
          PluginErrorCode.INVALID_ARGUMENT,
          'Refusing to use symlinked path inside repository storage directory',
          { outcome: 'not-dispatched' }
        )
      }
    } catch (error) {
      if (error instanceof PluginError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') break
      throw error
    }
  }

  const [canonicalRoot, canonicalTarget] = await Promise.all([
    canonicalizePath(resolvedRoot),
    canonicalizePath(resolvedTarget)
  ])
  if (!isWithinRoot(canonicalRoot, canonicalTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Repository clone target escapes storage root', {
      outcome: 'not-dispatched'
    })
  }
}

function getCloneLockPath(targetDir: string): string {
  return path.join(path.dirname(targetDir), `.${path.basename(targetDir)}.cherry-clone.lock`)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function inspectCloneLockFile(lockPath: string): Promise<'missing' | 'active' | 'stale'> {
  let stats: Awaited<ReturnType<typeof lstat>>
  try {
    stats = await lstat(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    return 'active'
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return 'active'
  }
  try {
    const raw = await readFile(lockPath, 'utf8')
    const parsed = JSON.parse(raw) as { readonly pid?: unknown }
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return isPidAlive(parsed.pid) ? 'active' : 'stale'
    }
  } catch {
    // Fall through to age check when lockfile content is flushing or malformed.
  }
  return Date.now() - stats.mtimeMs < CLONE_LOCK_STALE_GRACE_MS ? 'active' : 'stale'
}

async function acquireCloneLock(lockPath: string, targetDir: string): Promise<() => Promise<void>> {
  const token = randomUUID()
  const tryCreate = async (): Promise<() => Promise<void>> => {
    const handle = await open(lockPath, 'wx')
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token }), 'utf8')
    } finally {
      await handle.close()
    }
    return async () => {
      try {
        const stats = await lstat(lockPath)
        if (!stats.isFile()) return
        const current = await readFile(lockPath, 'utf8')
        const parsed = JSON.parse(current) as { readonly token?: unknown }
        if (parsed.token === token) {
          await unlink(lockPath).catch(() => undefined)
        }
      } catch {
        // Ignore missing/unreadable lockfile on release.
      }
    }
  }

  try {
    return await tryCreate()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
    if ((await inspectCloneLockFile(lockPath)) === 'stale') {
      const stats = await lstat(lockPath).catch(() => null)
      if (stats?.isFile()) {
        await unlink(lockPath).catch(() => undefined)
      }
      try {
        return await tryCreate()
      } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw retryError
        }
      }
    }
    throw new PluginError(PluginErrorCode.CONFLICT, `Repository clone for "${targetDir}" is already in progress`, {
      outcome: 'not-dispatched'
    })
  }
}

async function renameCheckoutAtomically(sourceDir: string, targetDir: string): Promise<void> {
  const maxAttempts = process.platform === 'win32' ? 3 : 1
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = await lstat(targetDir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (existing) {
      const err = new Error(`Target already exists: ${targetDir}`) as NodeJS.ErrnoException
      err.code = 'EEXIST'
      throw err
    }
    try {
      await rename(sourceDir, targetDir)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform === 'win32' && (code === 'EBUSY' || code === 'EACCES') && attempt < maxAttempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        continue
      }
      throw error
    }
  }
}

function assertValidOwnerRepo(owner: string, repo: string): void {
  if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid repository identifier: "${owner}/${repo}"`, {
      outcome: 'response-received'
    })
  }
}

function resolveNormalizedGitHubHost(rawHost: string): string {
  const targetHost = normalizeGitHubHost(rawHost)
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(targetHost) || targetHost.includes('..')) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid GitHub host: "${rawHost}"`, {
      outcome: 'not-dispatched'
    })
  }
  return targetHost
}

function resolveRepoTargetDir(reposRoot: string, targetHost: string, owner: string, repo: string): string {
  const isDefaultHost = targetHost === DEFAULT_GITHUB_SETTINGS.githubHost
  return isDefaultHost
    ? path.join(reposRoot, owner, repo)
    : path.join(reposRoot, targetHost.replace(/:/g, '_'), owner, repo)
}

function normalizeCloneDirKey(targetDir: string): string {
  return path.resolve(targetDir).toLowerCase()
}

const DEFAULT_ACCOUNT_REPOS_LIMIT = 50
const REPO_LIST_MEMORY_TTL_MS = 300_000
const REPO_LIST_PERSIST_TTL_MS = 86_400_000

const ACCOUNT_REPOS_QUERY = `
query($limit: Int!, $cursor: String) {
  viewer {
    login
    repositories(first: $limit, after: $cursor, affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], orderBy: { field: PUSHED_AT, direction: DESC }) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        name
        nameWithOwner
        description
        isPrivate
        isArchived
        pushedAt
        url
        owner { login avatarUrl(size: 64) }
      }
    }
  }
}
`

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
    mergeStateStatus
    isInMergeQueue
    repository {
      nameWithOwner
      name
      owner { login }
    }
    author {
      login
      avatarUrl
    }
    labels(first: 30) {
      nodes { name color }
    }
    comments {
      totalCount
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

const PR_FILES_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes { path additions deletions changeType viewerViewedState }
`

const PR_FILES_PAGE_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id baseRefOid headRefOid
      files(first: 100, after: $after) { ${PR_FILES_FIELDS} }
    }
  }
}
`

const PR_OVERVIEW_QUERY = `
query PrOverview($owner: String!, $name: String!, $number: Int!) {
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
      baseRefOid
      headRefOid
      headRef { id }
      isCrossRepository
      baseRefName
      additions
      deletions
      changedFiles
      mergeable
      mergeStateStatus
      isInMergeQueue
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
              state
              contexts(first: 1) {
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
      commitList: commits { totalCount }
      reviews(last: 50) {
        totalCount
        nodes {
          state
          author { login avatarUrl }
        }
      }
      comments { totalCount }
      reviewThreads(first: 100) {
        totalCount
        nodes { isResolved }
      }
    }
  }
}
`

const PR_TIMELINE_QUERY = `
query PrTimeline($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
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
    }
  }
}
`

const PR_CHECKS_QUERY = `
query PrChecks($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
              contexts(first: 100) {
                totalCount
                pageInfo {
                  hasNextPage
                  endCursor
                }
                checkRunCountsByState {
                  state
                  count
                }
                statusContextCountsByState {
                  state
                  count
                }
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
    }
  }
}
`

const PR_FILES_QUERY = `
query PrFiles($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      number
      baseRefOid
      headRefOid
      changedFiles
      files(first: 100) { ${PR_FILES_FIELDS} }
    }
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
      baseRefOid
      headRefOid
      headRef { id }
      isCrossRepository
      baseRefName
      additions
      deletions
      changedFiles
      mergeable
      mergeStateStatus
      isInMergeQueue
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
              state
              contexts(first: 100) {
                totalCount
                pageInfo {
                  hasNextPage
                  endCursor
                }
                checkRunCountsByState {
                  state
                  count
                }
                statusContextCountsByState {
                  state
                  count
                }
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
      files(first: 100) { ${PR_FILES_FIELDS} }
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

const ISSUE_OVERVIEW_INITIAL_COMMENTS = 15

const ISSUE_OVERVIEW_QUERY = `
query IssueOverview($owner: String!, $name: String!, $number: Int!) {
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
      comments(first: ${ISSUE_OVERVIEW_INITIAL_COMMENTS}) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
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

const ISSUE_COMMENTS_PAGE_QUERY = `
query IssueCommentsPage($owner: String!, $name: String!, $number: Int!, $limit: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      comments(first: $limit, after: $after) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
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
      submittedAt?: string | null
    }
    return {
      id: r.id ?? `review-${idx}`,
      author: r.author?.login ?? 'ghost',
      state: r.state ?? 'COMMENTED',
      body: r.body ?? '',
      submittedAt: typeof r.submittedAt === 'string' ? r.submittedAt : undefined,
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
  let checksSkipped = 0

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
    } else if (state === 'SKIPPED' || state === 'NEUTRAL') {
      checksSkipped += count
    } else if (state === 'SUCCESS' || state === 'COMPLETED' || state === 'STALE') {
      checksPassed += count
    }
  }

  const summed = checksPassed + checksFailed + checksPending + checksSkipped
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
      comments?: { pageInfo?: { hasNextPage?: boolean }; nodes?: unknown[] }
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
      comments,
      ...(node.comments?.pageInfo?.hasNextPage ? { commentsTruncated: true } : {})
    })
  }
  return threads
}

function parseGraphqlPayload<T>(stdout: string): {
  readonly data?: T
  readonly errors?: ReadonlyArray<{ readonly message?: string }>
} {
  return JSON.parse(stdout) as {
    readonly data?: T
    readonly errors?: ReadonlyArray<{ readonly message?: string }>
  }
}

function extractGraphqlErrorMessage(errors: ReadonlyArray<{ readonly message?: string }> | undefined): string | null {
  if (!Array.isArray(errors) || errors.length === 0) return null
  const msg = errors
    .map((entry) => entry.message?.trim())
    .filter((entry): entry is string => Boolean(entry))
    .join('; ')
  return msg || 'GitHub GraphQL query failed'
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

const AUTH_CACHE_TTL_MS = 30_000
const WORKSPACE_STATUS_CACHE_TTL_MS = 30_000

function parseRemoteBranchRef(
  ref: string | null,
  remotes: readonly VcsRemoteInfo[]
): { readonly remoteName: string; readonly remoteBranch: string; readonly remoteEntry: VcsRemoteInfo } | null {
  if (!ref) return null
  const byLongestName = [...remotes].sort((a, b) => b.name.length - a.name.length)
  for (const candidate of byLongestName) {
    const prefix = `${candidate.name}/`
    if (!ref.startsWith(prefix)) continue
    const remoteBranch = ref.slice(prefix.length)
    if (!remoteBranch) return null
    return { remoteName: candidate.name, remoteBranch, remoteEntry: candidate }
  }
  return null
}

function isTrackingDefaultBase(
  parsedRemote: GitHubRemoteInfo | null,
  baseRemote: GitHubRemoteInfo | null,
  remoteBranch: string,
  localBranch: string | null,
  defaultBranch: string | null
): boolean {
  if (!parsedRemote || !baseRemote || !localBranch || remoteBranch === localBranch) return false
  if (parsedRemote.host !== baseRemote.host) return false
  if (parsedRemote.owner.toLowerCase() !== baseRemote.owner.toLowerCase()) return false
  return remoteBranch === defaultBranch || remoteBranch === 'main' || remoteBranch === 'master'
}

function resolveEffectivePushTarget(opts: {
  readonly pushTarget?: VcsPushTarget | null
  readonly upstream: string | null
  readonly remotes: readonly VcsRemoteInfo[]
  readonly configuredHost: string
  readonly baseRemote: GitHubRemoteInfo | null
  readonly localBranch: string | null
  readonly defaultBranch: string | null
}): VcsPushTarget | null {
  if (opts.pushTarget !== undefined) {
    return opts.pushTarget
  }
  const parsedUpstream = parseRemoteBranchRef(opts.upstream, opts.remotes)
  if (!parsedUpstream) return null
  const parsedRemote = parseGitHubRemoteUrl(parsedUpstream.remoteEntry.url, opts.configuredHost)
  if (
    isTrackingDefaultBase(
      parsedRemote,
      opts.baseRemote,
      parsedUpstream.remoteBranch,
      opts.localBranch,
      opts.defaultBranch
    )
  ) {
    return null
  }
  return { remote: parsedUpstream.remoteName, branch: parsedUpstream.remoteBranch }
}

function resolvePrHeadFromRepo(opts: {
  readonly pushTarget: VcsPushTarget | null
  readonly upstream: string | null
  readonly remotes: readonly VcsRemoteInfo[]
  readonly configuredHost: string
  readonly baseRemote: GitHubRemoteInfo | null
  readonly localBranch: string | null
  readonly defaultBranch: string | null
}): { readonly headOwner: string | null; readonly headBranch: string | null } {
  if (opts.pushTarget) {
    const pushRemote = opts.remotes.find((r) => r.name === opts.pushTarget!.remote)
    const parsedPushRemote = pushRemote ? parseGitHubRemoteUrl(pushRemote.url, opts.configuredHost) : null
    if (parsedPushRemote && (!opts.baseRemote || parsedPushRemote.host === opts.baseRemote.host)) {
      return { headOwner: parsedPushRemote.owner, headBranch: opts.pushTarget.branch }
    }
  }

  const parsedUpstream = parseRemoteBranchRef(opts.upstream, opts.remotes)
  if (parsedUpstream) {
    const parsedRemote = parseGitHubRemoteUrl(parsedUpstream.remoteEntry.url, opts.configuredHost)
    if (
      parsedRemote &&
      (!opts.baseRemote || parsedRemote.host === opts.baseRemote.host) &&
      !isTrackingDefaultBase(
        parsedRemote,
        opts.baseRemote,
        parsedUpstream.remoteBranch,
        opts.localBranch,
        opts.defaultBranch
      )
    ) {
      return { headOwner: parsedRemote.owner, headBranch: parsedUpstream.remoteBranch }
    }
  }

  return {
    headOwner: opts.baseRemote?.owner ?? null,
    headBranch: opts.localBranch
  }
}

interface RawRollupObject {
  readonly state?: string | null
  readonly contexts?: {
    readonly totalCount?: number
    readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null }
    readonly nodes?: unknown[]
  }
  readonly nodes?: unknown[]
}

function extractGraphqlCheckRollup(rollup: unknown): {
  readonly totalCount?: number
  readonly nodes: unknown[]
  readonly hasNextPage: boolean
  readonly endCursor: string | null
  readonly state: string | null
} {
  if (Array.isArray(rollup)) {
    return { nodes: rollup, hasNextPage: false, endCursor: null, state: null }
  }
  if (rollup && typeof rollup === 'object') {
    const obj = rollup as RawRollupObject
    if (Array.isArray(obj.contexts?.nodes)) {
      return {
        nodes: obj.contexts.nodes,
        totalCount: obj.contexts.totalCount,
        hasNextPage: Boolean(obj.contexts.pageInfo?.hasNextPage),
        endCursor: obj.contexts.pageInfo?.endCursor ?? null,
        state: obj.state ?? null
      }
    }
    if (Array.isArray(obj.nodes)) {
      return { nodes: obj.nodes, hasNextPage: false, endCursor: null, state: obj.state ?? null }
    }
  }
  return { nodes: [], hasNextPage: false, endCursor: null, state: null }
}

interface ResolvedHeadPullRequest {
  readonly summary: PullRequestSummary
}

interface RawGraphqlPrNode {
  readonly number?: number
  readonly title?: string
  readonly state?: string
  readonly isDraft?: boolean
  readonly mergeable?: string
  readonly mergeStateStatus?: string
  readonly isInMergeQueue?: boolean
  readonly url?: string
  readonly headRefName?: string
  readonly headRefOid?: string
  readonly baseRefName?: string
  readonly reviewDecision?: string | null
  readonly headRepositoryOwner?: { readonly login?: string } | null
  readonly statusCheckRollup?: unknown
  readonly commits?: {
    readonly nodes?: ReadonlyArray<{
      readonly commit?: { readonly statusCheckRollup?: unknown } | null
    }>
  } | null
}

interface DetectedGitHubRemote {
  readonly remoteName: string
  readonly info: GitHubRemoteInfo
}

function distinctGitHubRemotes(remotes: readonly VcsRemoteInfo[], configuredHost: string) {
  const githubRemotes: DetectedGitHubRemote[] = []
  const seenRemotes = new Set<string>()
  for (const candidateRemote of remotes) {
    const parsed = parseGitHubRemoteInfo(candidateRemote, configuredHost)
    if (!parsed) continue
    const key = `${normalizeGitHubHost(parsed.host)}\0${parsed.owner.toLowerCase()}\0${parsed.repo.toLowerCase()}`
    if (seenRemotes.has(key)) continue
    seenRemotes.add(key)
    githubRemotes.push({ remoteName: candidateRemote.name, info: parsed })
  }
  return githubRemotes
}

interface DetectedRepoContext {
  readonly provisionedPr: number | null
  readonly isLinkedWorktree: boolean
  readonly vcs: VcsProvider
  readonly root: string
  readonly sessionId?: string
  readonly remotes: readonly VcsRemoteInfo[]
  readonly githubRemotes: readonly DetectedGitHubRemote[]
  readonly remote: GitHubRemoteInfo | null
  readonly remoteName: string | null
  readonly branch: string | null
  readonly upstream: string | null
  readonly pushTarget: VcsPushTarget | null
  readonly pushDefaultRemote: string | null
  readonly headOwner: string | null
  readonly headBranch: string | null
  readonly targetBranch: string | null
  readonly hasManualTargetBranch: boolean
  readonly defaultBranch: string | null
  readonly isDefaultBranch: boolean
  readonly hasUpstream: boolean
  readonly ahead: number
  readonly behind: number
  readonly dirtyCount: number
  readonly workingTreeClean: boolean
  readonly hasConflicts: boolean
}

function hasPublishedBranch(repo: DetectedRepoContext, remote: GitHubRemoteInfo): boolean {
  if (!repo.branch || repo.ahead || repo.behind) return false
  if (repo.headBranch !== repo.branch || repo.headOwner?.toLowerCase() !== remote.owner.toLowerCase()) return false
  // Ahead and behind describe the tracking branch, which can differ from the push target.
  const upstream = parseRemoteBranchRef(repo.upstream, repo.remotes)
  if (!upstream || upstream.remoteBranch !== repo.branch) return false
  const tracked = parseGitHubRemoteUrl(upstream.remoteEntry.url, remote.host)
  return !!tracked && formatRepoSpec(tracked).toLowerCase() === formatRepoSpec(remote).toLowerCase()
}

function buildTargetBranchHintCandidates(
  remotes: readonly VcsRemoteInfo[],
  effectiveRemote: GitHubRemoteInfo,
  effectiveRemoteName: string | null,
  baseRefName: string
): string[] {
  const targetSpec = formatRepoSpec(effectiveRemote).toLowerCase()
  const matchingRemoteNames: string[] = []
  if (effectiveRemoteName) matchingRemoteNames.push(effectiveRemoteName)
  let hasOtherRepositoryRemote = false
  for (const entry of remotes) {
    const parsed = parseGitHubRemoteInfo(entry, effectiveRemote.host)
    if (parsed && formatRepoSpec(parsed).toLowerCase() === targetSpec) {
      if (!matchingRemoteNames.includes(entry.name)) {
        matchingRemoteNames.push(entry.name)
      }
    } else {
      hasOtherRepositoryRemote = true
    }
  }
  const candidates = matchingRemoteNames.map((remoteName) => `refs/remotes/${remoteName}/${baseRefName}`)
  // Only fall back to a local branch ref when no other repository remote (e.g. a fork) can own that branch name.
  if (!hasOtherRepositoryRemote) {
    candidates.push(`refs/heads/${baseRefName}`)
  }
  return candidates
}

interface ActionPushPlan {
  readonly remoteName: string
  readonly remoteBranch?: string
  readonly setUpstream: boolean
  readonly githubRemote: GitHubRemoteInfo | null
}

function resolveActionPushPlan(opts: {
  readonly action: StackedActionInput['action']
  readonly featureBranch: boolean
  readonly configuredHost: string
  readonly repo: DetectedRepoContext
}): ActionPushPlan | null {
  const willPush = opts.action === 'push' || opts.action === 'commit_push' || opts.action === 'commit_push_pr'
  if (!willPush) return null

  const { repo } = opts
  const availableRemotes = new Set(repo.remotes.map((r) => r.name))

  if (!opts.featureBranch && repo.pushTarget) {
    const targetRemoteEntry = repo.remotes.find((r) => r.name === repo.pushTarget!.remote)
    if (!targetRemoteEntry) {
      throw new PluginError('GIT_NO_REMOTE', `Configured remote "${repo.pushTarget.remote}" was not found`, {
        outcome: 'response-received'
      })
    }
    const pushGithubRemote = parseGitHubRemoteUrl(targetRemoteEntry.url, opts.configuredHost)
    if (opts.action === 'commit_push_pr') {
      if (!repo.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote configured for this repository', {
          outcome: 'response-received'
        })
      }
      if (!pushGithubRemote || pushGithubRemote.host !== normalizeGitHubHost(repo.remote.host)) {
        throw new PluginError(
          'GITHUB_PUSH_REMOTE_MISMATCH',
          `Push destination remote "${repo.pushTarget.remote}" is not a GitHub remote for host ${repo.remote.host}`,
          { outcome: 'response-received' }
        )
      }
    }
    return {
      remoteName: repo.pushTarget.remote,
      remoteBranch: repo.pushTarget.branch,
      setUpstream: !repo.hasUpstream,
      githubRemote: pushGithubRemote
    }
  }

  let candidateRemote: string | null = null
  if (repo.pushDefaultRemote && availableRemotes.has(repo.pushDefaultRemote)) {
    candidateRemote = repo.pushDefaultRemote
  } else if (availableRemotes.has('origin')) {
    candidateRemote = 'origin'
  } else if (repo.remotes.length === 1) {
    candidateRemote = repo.remotes[0].name
  } else if (repo.remotes.length === 0) {
    throw new PluginError('GIT_NO_REMOTE', 'No Git remote configured for this repository', {
      outcome: 'response-received'
    })
  } else {
    throw new PluginError(
      'GIT_AMBIGUOUS_REMOTE',
      'Multiple Git remotes exist without "origin" or "remote.pushDefault"; configure an explicit remote before pushing',
      { outcome: 'response-received' }
    )
  }

  const targetRemoteEntry = repo.remotes.find((r) => r.name === candidateRemote)!
  const pushGithubRemote = parseGitHubRemoteUrl(targetRemoteEntry.url, opts.configuredHost)
  if (opts.action === 'commit_push_pr') {
    if (!repo.remote) {
      throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote configured for this repository', {
        outcome: 'response-received'
      })
    }
    if (!pushGithubRemote || pushGithubRemote.host !== normalizeGitHubHost(repo.remote.host)) {
      throw new PluginError(
        'GIT_AMBIGUOUS_REMOTE',
        `Default push remote "${candidateRemote}" is not a GitHub repository on ${repo.remote.host}`,
        { outcome: 'response-received' }
      )
    }
  }

  return {
    remoteName: candidateRemote,
    setUpstream: true,
    githubRemote: pushGithubRemote
  }
}

export function createGhCliGitHubAdapter(
  cli: GhCliRunner,
  opts: {
    readonly getVcsProvider: () => VcsProvider | null
    readonly getSettings?: () => Promise<GitHubPluginSettings>
    readonly query: QueryClient
    readonly cache: PluginCache
    readonly events?: PluginEventEmitter
    readonly dataDir?: string
    readonly reposDir?: string
  }
): GitHubAdapter {
  const { query: client } = opts
  const activeCloneDirs = new Set<string>()
  // A login can change without changing the account name. Only the opaque lifetime enters a resource key.
  const viewers = new Map<string, { id: string; login?: string | null }>()
  const viewer = (host: string): { id: string; login?: string | null } => {
    const current = viewers.get(host)
    if (current) return current
    const initial = { id: randomUUID(), login: undefined }
    viewers.set(host, initial)
    return initial
  }
  const resource = (
    kind: Resource['kind'],
    hostname: string,
    owner?: string,
    repo?: string,
    number?: number
  ): Resource => {
    const host = normalizeGitHubHost(hostname)
    return {
      kind,
      host,
      identity: viewer(host).id,
      repository: owner && repo ? repositoryName(owner, repo) : undefined,
      number
    }
  }
  interface CachedRepoListEntry {
    readonly viewerLogin: string | null
    readonly host: string
    readonly reposRoot: string
    readonly items: readonly Omit<AccountRepoItem, 'isCloned'>[]
    readonly hasMore: boolean
    readonly endCursor: string | null
  }

  const previews = (host: string) =>
    opts.cache.namespace<CachedRepoListEntry>('repositories.' + host, {
      persist: true,
      ttlMs: REPO_LIST_PERSIST_TTL_MS,
      maxEntries: 10
    })

  const isValidPersistedRepoItem = (item: unknown): item is Omit<AccountRepoItem, 'isCloned'> => {
    if (!item || typeof item !== 'object') return false
    const candidate = item as Record<string, unknown>
    return (
      typeof candidate.owner === 'string' &&
      typeof candidate.repo === 'string' &&
      typeof candidate.nameWithOwner === 'string' &&
      (candidate.ownerAvatarUrl === undefined ||
        candidate.ownerAvatarUrl === null ||
        typeof candidate.ownerAvatarUrl === 'string') &&
      (candidate.description === null || typeof candidate.description === 'string') &&
      typeof candidate.isPrivate === 'boolean' &&
      typeof candidate.isArchived === 'boolean' &&
      (candidate.defaultBranch === null || typeof candidate.defaultBranch === 'string') &&
      (candidate.pushedAt === null || typeof candidate.pushedAt === 'string') &&
      typeof candidate.url === 'string' &&
      typeof candidate.localPath === 'string'
    )
  }

  const isValidPersistedRepoListSnapshot = (
    raw: unknown,
    expectedHost: string,
    expectedReposRoot: string
  ): raw is CachedRepoListEntry => {
    if (!raw || typeof raw !== 'object') return false
    const candidate = raw as Record<string, unknown>
    if (
      (candidate.viewerLogin !== null && typeof candidate.viewerLogin !== 'string') ||
      candidate.host !== expectedHost ||
      candidate.reposRoot !== expectedReposRoot ||
      typeof candidate.hasMore !== 'boolean' ||
      (candidate.endCursor !== null && typeof candidate.endCursor !== 'string') ||
      !Array.isArray(candidate.items)
    ) {
      return false
    }
    return candidate.items.every((item) => isValidPersistedRepoItem(item))
  }

  const resolveReposTargetRoot = (): string => {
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
    return reposRoot
  }
  const invalidatePullRequest = (target: ChangeTarget) => {
    void invalidate(client, (key, data) => affectsItem(key, data, 'pr', target))
  }
  const invalidateIssue = (target: GitHubItemTarget) => {
    void invalidate(client, (key, data) => affectsItem(key, data, 'issue', target))
  }
  function revoke(host: string, login?: string | null, clearCredentialCache = true) {
    for (const query of client.getQueryCache().getAll()) {
      const key = query.queryKey[0] as Resource
      if (key.host !== host && !key.candidates?.some((candidate) => candidate.host === host)) continue
      if (key.kind === 'auth' || key.kind === 'checkout') continue
      if (key.kind === 'credential' && !clearCredentialCache) continue
      for (const observer of [...query.observers]) observer.destroy()
      client.getQueryCache().remove(query)
    }
    viewers.set(host, { id: randomUUID(), login })
    previews(host).clear()
    artifactCredentials.delete(host)
  }

  function observeLogin(host: string, username: string | null | undefined, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const login = username?.trim().toLowerCase() || null
    const previous = viewer(host)
    if (previous.login === login) return
    if (previous.login === undefined && login) {
      previous.login = login
      return
    }
    revoke(host, login)
    if (opts.events)
      githubEvents.emit(
        opts.events,
        'github.auth.changed',
        {
          host,
          authenticated: !!login,
          username: username?.trim() || null
        },
        { source: 'poll' }
      )
  }

  function checkViewer(host: string, username: string | null | undefined, signal: AbortSignal) {
    signal.throwIfAborted()
    if (!username) return
    if (viewer(host).login !== undefined && viewer(host).login !== username.trim().toLowerCase()) {
      client.removeQueries({ queryKey: [{ kind: 'auth', host }] })
    }
    observeLogin(host, username, signal)
    signal.throwIfAborted()
  }

  const runGhWithRetry = async (
    args: readonly string[],
    runOpts?: {
      readonly cwd?: string
      readonly env?: Readonly<Record<string, string>>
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

  // Keep the last observed credential per host. The renderer receives only its opaque ID.
  const artifactCredentials = new Map<string, { token: string; id: string }>()
  const ghVersionByBinary = new Map<string, string | null>()
  function forgetCredential(host: string, clearCredentialCache = true) {
    if (!artifactCredentials.has(host)) return
    revoke(host, undefined, clearCredentialCache)
    client.removeQueries({ queryKey: [{ kind: 'auth', host }] })
  }

  async function readArtifactCredential(host: string, signal?: AbortSignal, refresh = true) {
    const id = await readGitHub(
      client,
      { kind: 'credential', host },
      async (operation) => (await probeCredential(host, operation)).id,
      { signal, refresh, staleTime: AUTH_CACHE_TTL_MS }
    )
    const credential = artifactCredentials.get(host)
    if (!credential || credential.id !== id)
      throw new PluginError(PR_ARTIFACT_CREDENTIAL_CHANGED, 'The active GitHub CLI credential changed.')
    return credential
  }

  async function probeCredential(host: string, signal: AbortSignal) {
    let token: string
    try {
      const { stdout } = await cli.runGh(['auth', 'token', '--hostname', host], { host, signal })
      token = stdout.trim()
    } catch {
      // Never forward stdout or an error containing credential lookup output.
      signal?.throwIfAborted()
      forgetCredential(host)
      throw new PluginError(PR_ARTIFACT_CREDENTIAL_CHANGED, 'Cannot read the active GitHub CLI credential.')
    }
    signal?.throwIfAborted()
    if (!token) {
      forgetCredential(host)
      throw new PluginError(PR_ARTIFACT_CREDENTIAL_CHANGED, 'No active GitHub CLI credential.')
    }
    const current = artifactCredentials.get(host)
    if (current?.token === token) return current
    // Preserve the active credential query so this probe can publish the new ID.
    forgetCredential(host, false)
    const credential = { token, id: randomUUID() }
    artifactCredentials.set(host, credential)
    return credential
  }

  const requireVcs = (): VcsProvider => {
    const vcs = opts.getVcsProvider()
    if (!vcs) {
      throw new PluginError('VCS_UNAVAILABLE', 'Git plugin is disabled or unavailable', {
        outcome: 'response-received'
      })
    }
    return vcs
  }

  // Node ids learned from detail reads let per-click mutations (Viewed, reactions) skip a lookup.
  async function resolvePullRequestNode(
    owner: string,
    repo: string,
    number: number,
    host: string,
    signal?: AbortSignal
  ): Promise<{ readonly id: string; readonly headRefOid: string }> {
    return readGitHub(
      client,
      resource('node', host, owner, repo, number),
      async (loadSignal) => {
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
          { host, signal: loadSignal }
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
        return { id: pr.id, headRefOid: pr.headRefOid ?? '' }
      },
      { signal, staleTime: 300_000 }
    )
  }

  async function mutateIssueOrPrLabel(
    invalidate: (item: GitHubItemTarget) => void,
    owner: string,
    repo: string,
    number: number,
    rawLabel: string,
    added: boolean,
    errorMessage: string,
    signal?: AbortSignal
  ): Promise<void> {
    assertValidOwnerRepo(owner, repo)
    const safeLabel = assertSafeLabelName(rawLabel)
    const settings = await getSettings()
    const host = settings.githubHost
    try {
      if (added) {
        await cli.runGh(['api', '-X', 'POST', `repos/${owner}/${repo}/issues/${number}/labels`, '--input', '-'], {
          host,
          signal,
          input: JSON.stringify({ labels: [safeLabel] })
        })
      } else {
        await cli.runGh(
          ['api', '-X', 'DELETE', `repos/${owner}/${repo}/issues/${number}/labels/${encodeURIComponent(safeLabel)}`],
          { host, signal }
        )
      }
    } catch (err) {
      mapAdapterError(err, errorMessage)
    } finally {
      invalidate({ host, owner, repo, number })
    }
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
        if (!isMissingGitRefError(err)) throw err
      })
  }

  async function detectRepoContext(
    workspacePath: string,
    configuredHost: string,
    signal?: AbortSignal,
    sessionId?: string,
    preferredRepo?: ExpectedGitHubRepo
  ): Promise<DetectedRepoContext | null> {
    const vcs = opts.getVcsProvider()
    if (!vcs) return null

    const callOpts = { signal }
    const repository = await vcs.detectRepository(workspacePath, callOpts).catch(() => null)
    if (!repository) return null

    const githubRemotes = distinctGitHubRemotes(repository.remotes, configuredHost)

    // Prefer a caller-verified remote when present; otherwise prefer origin, then remaining GitHub remotes.
    const preferredMatch = preferredRepo
      ? githubRemotes.find(
          ({ info }) =>
            normalizeGitHubHost(info.host) === normalizeGitHubHost(preferredRepo.host) &&
            info.owner.toLowerCase() === preferredRepo.owner.trim().toLowerCase() &&
            info.repo.toLowerCase() === preferredRepo.repo.trim().toLowerCase()
        )
      : undefined
    const resolveTargetBranchInfo = async (targetSessionId?: string): Promise<VcsTargetBranch | null> => {
      const targetOpts = targetSessionId ? { ...callOpts, sessionId: targetSessionId } : callOpts
      return vcs.resolveTargetBranch(repository.root, targetOpts)
    }

    const [status, defaultTarget, sessionTarget] = await Promise.all([
      vcs.getStatus(repository.root, callOpts),
      resolveTargetBranchInfo(),
      sessionId ? resolveTargetBranchInfo(sessionId) : Promise.resolve<VcsTargetBranch | null>(null)
    ])
    const defaultBranch = defaultTarget?.branchName ?? null
    const targetBranch = sessionId ? (sessionTarget?.branchName ?? defaultBranch) : defaultBranch
    const hasManualTargetBranch = Boolean(
      sessionTarget &&
      (sessionTarget.source !== undefined
        ? sessionTarget.source === 'manual'
        : Boolean(sessionId && sessionTarget.branchName !== defaultBranch))
    )
    const source = repository.isLinkedWorktree ? status.fetchSource : null
    const reviewNumber = source && /^refs\/pull\/([1-9]\d*)\/head$/.exec(source.ref)?.[1]
    const provisionedPr = reviewNumber && Number.isSafeInteger(Number(reviewNumber)) ? Number(reviewNumber) : null
    // Named fetch sources must survive identity dedup so existing review worktrees keep their remote.
    const sourceRemote = source ? repository.remotes.find((remote) => remote.name === source.remote) : undefined
    const sourceInfo = sourceRemote ? parseGitHubRemoteInfo(sourceRemote, configuredHost) : null
    // A missing source remote must not silently redirect the same PR number to a fork.
    const primaryMatch =
      preferredMatch ??
      (provisionedPr
        ? sourceRemote && sourceInfo
          ? { remoteName: sourceRemote.name, info: sourceInfo }
          : undefined
        : (githubRemotes.find((entry) => entry.remoteName === 'origin') ?? githubRemotes[0]))
    const remote = primaryMatch?.info ?? null
    const remoteName = primaryMatch?.remoteName ?? null
    const branch = status.head.kind === 'branch' ? status.head.name : null
    const pushTarget = resolveEffectivePushTarget({
      pushTarget: status.pushTarget,
      upstream: status.upstream,
      remotes: repository.remotes,
      configuredHost,
      baseRemote: remote,
      localBranch: branch,
      defaultBranch
    })
    const { headOwner, headBranch } = resolvePrHeadFromRepo({
      pushTarget,
      upstream: status.upstream,
      remotes: repository.remotes,
      configuredHost,
      baseRemote: remote,
      localBranch: branch,
      defaultBranch
    })

    return {
      vcs,
      root: repository.root,
      ...(sessionId ? { sessionId } : {}),
      isLinkedWorktree: repository.isLinkedWorktree,
      provisionedPr,
      remotes: repository.remotes,
      githubRemotes,
      remote,
      remoteName,
      branch,
      upstream: status.upstream,
      pushTarget,
      pushDefaultRemote: status.pushDefaultRemote ?? null,
      headOwner,
      headBranch,
      defaultBranch,
      targetBranch,
      hasManualTargetBranch,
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
    if (ghVersionByBinary.has(binaryPath)) {
      version = ghVersionByBinary.get(binaryPath) ?? null
    } else {
      try {
        const verRes = await cli.runGh(['--version'], { host, signal })
        const firstLine = verRes.stdout.split(/\r?\n/)[0]?.trim() ?? ''
        const verMatch = /gh version\s+([^\s(]+)/i.exec(firstLine)
        version = verMatch ? verMatch[1] : firstLine || null
        ghVersionByBinary.set(binaryPath, version)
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
      if (err instanceof CliBinaryUnavailableError) ghVersionByBinary.delete(binaryPath)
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
    hostname: string,
    ghExecutablePath: string,
    signal?: AbortSignal,
    refresh = false
  ): Promise<GhAuthStatus> {
    const host = normalizeGitHubHost(hostname)
    return readGitHub(
      client,
      { kind: 'auth', host, params: ghExecutablePath.trim() },
      async (loadSignal) => {
        const status = await readAuthStatus(host, loadSignal)
        loadSignal.throwIfAborted()
        // Pre-login reads cannot claim a viewer discovered by a later identity check.
        if (viewer(host).login === undefined && status.authenticated)
          client.removeQueries({ queryKey: [{ host, identity: viewer(host).id }] })
        observeLogin(host, status.authenticated ? status.username : null, loadSignal)
        return status
      },
      { signal, refresh, staleTime: AUTH_CACHE_TTL_MS }
    )
  }

  async function resolvePullRequestByHead(opts: {
    readonly cwd: string
    readonly remote: GitHubRemoteInfo
    readonly headOwner: string | null
    readonly headBranch: string
    readonly baseBranch?: string
    readonly allowAnyOpenBase?: boolean
    readonly openOnly: boolean
    readonly signal?: AbortSignal
  }): Promise<ResolvedHeadPullRequest | null> {
    const host = normalizeGitHubHost(opts.remote.host)
    const expectedOwner = opts.headOwner?.trim().toLowerCase()
    const matchesHeadAndOwner = (node: RawGraphqlPrNode): boolean => {
      if (!node.number || !node.url || node.headRefName !== opts.headBranch) return false
      if (expectedOwner) {
        const ownerLogin = node.headRepositoryOwner?.login?.trim().toLowerCase()
        if (ownerLogin !== expectedOwner) return false
      }
      return true
    }
    const matchesCandidate = (node: RawGraphqlPrNode): boolean => {
      if (!matchesHeadAndOwner(node)) return false
      if (opts.baseBranch && node.baseRefName !== opts.baseBranch) {
        return false
      }
      return true
    }

    const searchByQuery = async (query: string, requiredState?: 'OPEN'): Promise<RawGraphqlPrNode | null> => {
      let afterCursor: string | null = null
      let fallbackOpen: RawGraphqlPrNode | null = null
      for (let page = 0; page < MAX_PR_LOOKUP_PAGES; page += 1) {
        const gqlArgs = [
          'api',
          '--hostname',
          host,
          'graphql',
          '-f',
          `query=${query}`,
          '-f',
          `owner=${opts.remote.owner}`,
          '-f',
          `name=${opts.remote.repo}`,
          '-f',
          `headRefName=${opts.headBranch}`
        ]
        if (afterCursor) {
          gqlArgs.push('-f', `after=${afterCursor}`)
        }
        const res = await cli.runGh(gqlArgs, { cwd: opts.cwd, host, signal: opts.signal })
        const payload = parseGraphqlPayload<{
          readonly repository?: {
            readonly pullRequests?: {
              readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null }
              readonly nodes?: readonly RawGraphqlPrNode[]
            }
          } | null
        }>(res.stdout)
        const prConn = payload.data?.repository?.pullRequests
        const nodes = prConn?.nodes
        if (!nodes) {
          const gqlError = extractGraphqlErrorMessage(payload.errors)
          if (gqlError) throw new Error(gqlError)
          return null
        }
        const hit = nodes.find((node) => matchesCandidate(node) && (!requiredState || node.state === requiredState))
        if (hit) return hit
        if (requiredState === 'OPEN' && opts.allowAnyOpenBase && !fallbackOpen) {
          fallbackOpen = nodes.find((node) => matchesHeadAndOwner(node) && node.state === 'OPEN') ?? null
        }
        if (!prConn.pageInfo?.hasNextPage || !prConn.pageInfo.endCursor) {
          return fallbackOpen
        }
        afterCursor = prConn.pageInfo.endCursor
      }
      return fallbackOpen
    }

    // Query OPEN PRs before closed/merged history so >20 historical PRs cannot mask an active PR.
    let picked = await searchByQuery(PR_OPEN_BY_HEAD_QUERY, 'OPEN')
    if (!picked && !opts.openOnly) {
      picked = await searchByQuery(PR_CLOSED_BY_HEAD_QUERY)
    }
    if (!picked || !picked.number || !picked.url) return null

    const initialRollup = extractGraphqlCheckRollup(
      picked.statusCheckRollup ?? picked.commits?.nodes?.[0]?.commit?.statusCheckRollup
    )
    const allCheckNodes = [...initialRollup.nodes]
    let hasMoreChecks = initialRollup.hasNextPage
    let checkCursor = initialRollup.endCursor
    let rollupState = initialRollup.state

    for (let checkPage = 1; hasMoreChecks && checkCursor && checkPage < MAX_CHECK_CONTEXT_PAGES; checkPage += 1) {
      const checkRes = await cli.runGh(
        [
          'api',
          '--hostname',
          host,
          'graphql',
          '-f',
          `query=${PR_CHECK_CONTEXTS_PAGE_QUERY}`,
          '-f',
          `owner=${opts.remote.owner}`,
          '-f',
          `name=${opts.remote.repo}`,
          '-F',
          `number=${picked.number}`,
          '-f',
          `after=${checkCursor}`
        ],
        { cwd: opts.cwd, host, signal: opts.signal }
      )
      const checkPayload = parseGraphqlPayload<{
        readonly repository?: {
          readonly pullRequest?: {
            readonly commits?: {
              readonly nodes?: ReadonlyArray<{
                readonly commit?: { readonly statusCheckRollup?: unknown } | null
              }>
            } | null
          } | null
        } | null
      }>(checkRes.stdout)
      const nextRollup = extractGraphqlCheckRollup(
        checkPayload.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup
      )
      allCheckNodes.push(...nextRollup.nodes)
      hasMoreChecks = nextRollup.hasNextPage
      checkCursor = nextRollup.endCursor
      if (nextRollup.state) rollupState = nextRollup.state
    }

    const checks = mapRawChecks(allCheckNodes)
    const checkSummary = summarizePrChecks(checks)
    let { checksTotal, checksFailed, checksPending } = checkSummary
    const { checksPassed } = checkSummary
    if (hasMoreChecks) {
      const stateUpper = rollupState?.toUpperCase()
      if ((stateUpper === 'FAILURE' || stateUpper === 'ERROR') && checksFailed === 0) {
        checksFailed += 1
        checksTotal += 1
      } else if ((stateUpper === 'PENDING' || stateUpper === 'EXPECTED') && checksPending === 0) {
        checksPending += 1
        checksTotal += 1
      }
    }

    checksTotal = Math.max(checksTotal, initialRollup.totalCount ?? 0)
    return {
      summary: {
        number: picked.number,
        title: picked.title ?? '',
        state: normalizePrState(picked.state),
        isDraft: Boolean(picked.isDraft),
        mergeable: picked.mergeable,
        mergeStateStatus: picked.mergeStateStatus,
        isInMergeQueue: picked.isInMergeQueue,
        url: picked.url,
        headRefName: picked.headRefName ?? opts.headBranch,
        baseRefName: picked.baseRefName ?? '',
        reviewDecision: normalizeReviewDecision(picked.reviewDecision),
        checksState: normalizeRollupChecksState(
          { state: rollupState ?? undefined },
          { checksTotal, checksFailed, checksPending }
        ),
        checksTotal,
        checksPassed,
        checksFailed,
        checksPending
      }
    }
  }

  async function computeWorkspaceStatus(
    repo: DetectedRepoContext | null,
    signal: AbortSignal,
    authenticate: (host: string) => Promise<GhAuthStatus>
  ): Promise<WorkspaceGitHubStatus> {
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
    let effectiveRemote = remote
    let effectiveRemoteName = repo.remoteName
    const auth = await authenticate(host)
    let effectiveAuth = auth

    let pr: PullRequestSummary | null = null
    let prError: string | undefined
    const lookupHeadBranch = repo.headBranch ?? repo.branch
    if (auth.installed && auth.authenticated && lookupHeadBranch) {
      try {
        const resolved = repo.provisionedPr
          ? null
          : await resolvePullRequestByHead({
              cwd: repo.root,
              remote: repo.remote,
              headOwner: repo.headOwner,
              headBranch: lookupHeadBranch,
              baseBranch: repo.targetBranch ?? undefined,
              allowAnyOpenBase: !repo.hasManualTargetBranch,
              openOnly: false,
              signal
            })
        pr = resolved?.summary ?? null
        const fallback =
          repo.provisionedPr ?? (!pr && repo.isLinkedWorktree ? extractPrNumberFromBranch(repo.branch) : null)
        if (fallback) {
          const localCommits = repo.provisionedPr
            ? []
            : await repo.vcs.listCommits(repo.root, { limit: 50 }, { signal }).catch(() => [])
          const localCommitShas = new Set(localCommits.map((c) => c.sha.toLowerCase()))
          const candidates: Array<{
            readonly remoteName: string | null
            readonly remote: GitHubRemoteInfo
            readonly auth: GhAuthStatus
            readonly raw: RawGraphqlPrNode
          }> = []

          const sources = repo.provisionedPr ? [{ remoteName: repo.remoteName, info: remote }] : repo.githubRemotes
          for (const entry of sources) {
            const candidateHost = normalizeGitHubHost(entry.info.host)
            const candidateAuth = candidateHost === normalizeGitHubHost(host) ? auth : await authenticate(candidateHost)
            if (!candidateAuth.installed || !candidateAuth.authenticated) continue
            try {
              const res = await cli.runGh(
                [
                  'pr',
                  'view',
                  String(fallback),
                  '-R',
                  formatRepoSpec(entry.info),
                  '--json',
                  'number,title,state,isDraft,url,headRefName,headRefOid,baseRefName,reviewDecision,statusCheckRollup'
                ],
                { cwd: repo.root, host: candidateHost, signal }
              )
              const raw = JSON.parse(res.stdout) as RawGraphqlPrNode
              if (raw.number === fallback && raw.url && raw.headRefName && raw.baseRefName) {
                if (repo.provisionedPr || (raw.headRefOid && localCommitShas.has(raw.headRefOid.toLowerCase()))) {
                  candidates.push({ remoteName: entry.remoteName, remote: entry.info, auth: candidateAuth, raw })
                }
              }
            } catch (candidateErr) {
              if (sources.length === 1 || signal?.aborted) throw candidateErr
            }
          }

          const verified = candidates.length === 1 ? candidates[0] : null
          if (verified) {
            effectiveRemoteName = verified.remoteName
            effectiveRemote = verified.remote
            effectiveAuth = verified.auth
            const raw = verified.raw
            pr = {
              number: fallback,
              title: raw.title ?? '',
              state: normalizePrState(raw.state),
              isDraft: Boolean(raw.isDraft),
              url: raw.url!,
              headRefName: raw.headRefName!,
              baseRefName: raw.baseRefName!,
              reviewDecision: normalizeReviewDecision(raw.reviewDecision),
              ...summarizePrChecks(mapRawChecks(raw.statusCheckRollup))
            }
          }
        }
      } catch (err) {
        if (!isNoPrFoundError(err)) {
          prError = err instanceof Error ? err.message : String(err)
        }
      }
    }

    let effectiveTargetBranch = repo.targetBranch
    if (
      repo.sessionId &&
      repo.branch &&
      effectiveAuth.installed &&
      effectiveAuth.authenticated &&
      !prError &&
      repo.vcs.setSessionTargetBranchHint
    ) {
      const baseRefName = pr?.state === 'OPEN' ? pr.baseRefName.trim() : ''
      const candidates = baseRefName
        ? buildTargetBranchHintCandidates(repo.remotes, effectiveRemote, effectiveRemoteName, baseRefName)
        : []
      const hint = baseRefName && candidates.length > 0 ? { branch: repo.branch, candidates } : null
      const synced = await repo.vcs
        .setSessionTargetBranchHint(repo.root, repo.sessionId, hint, { signal })
        .catch(() => null)
      if (synced?.branchName) {
        effectiveTargetBranch = synced.branchName
      }
    }

    return {
      isGitRepo: true,
      isGitHubRepo: true,
      host: effectiveRemote.host,
      owner: effectiveRemote.owner,
      repo: effectiveRemote.repo,
      branch: repo.branch,
      publishedBranch: hasPublishedBranch(repo, effectiveRemote),
      defaultBranch: repo.defaultBranch,
      targetBranch: effectiveTargetBranch,
      isDefaultBranch: repo.isDefaultBranch,
      hasUpstream: repo.hasUpstream,
      ahead: repo.ahead,
      behind: repo.behind,
      dirtyCount: repo.dirtyCount,
      workingTreeClean: repo.workingTreeClean,
      hasConflicts: repo.hasConflicts,
      ghInstalled: effectiveAuth.installed,
      ghAuthenticated: effectiveAuth.authenticated,
      authError: effectiveAuth.error,
      ...(prError ? { prError } : {}),
      pr
    }
  }

  return {
    invalidatePullRequest,
    invalidateIssue,
    invalidateList(kind, host) {
      void invalidate(client, (key) => key.kind === (kind === 'pr' ? 'inbox' : 'issues') && key.host === host)
    },
    invalidateArtifacts(target) {
      void invalidate(
        client,
        (key) =>
          key.kind === 'reports' &&
          key.host === target.host &&
          key.repository === repositoryName(target.owner, target.repo) &&
          key.number === target.number &&
          key.revision === target.headRefOid
      )
    },

    async getAuthStatus(signal, force, host) {
      const settings = await getSettings()
      if (host && !isAcceptedGitHubHost(host, settings.githubHost)) throw new Error('Unknown GitHub host')
      return cachedReadAuthStatus(host ?? settings.githubHost, settings.ghExecutablePath, signal, force)
    },

    async getWorkspaceStatus(workspacePath, signalOrOpts) {
      const queryOpts: WorkspaceStatusQueryOptions =
        signalOrOpts && 'aborted' in signalOrOpts ? { signal: signalOrOpts } : (signalOrOpts ?? {})
      const { signal, sessionId, force } = queryOpts
      if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
      const settings = await getSettings()
      const host = normalizeGitHubHost(settings.githubHost)
      const repo = await readGitHub(
        client,
        { kind: 'checkout', host, checkout: workspacePath, session: sessionId },
        (loadSignal) => detectRepoContext(workspacePath, host, loadSignal, sessionId),
        { signal, staleTime: 0, gcTime: 0 }
      )
      const remote = repo?.remote
      const auth =
        remote &&
        (queryOpts.authForHost
          ? await queryOpts.authForHost(remote.host)
          : await cachedReadAuthStatus(remote.host, settings.ghExecutablePath, signal))
      const key: Resource = {
        ...resource('workspace', remote?.host ?? host, remote?.owner, remote?.repo),
        checkout: repo?.root ?? workspacePath,
        session: sessionId,
        branch: repo?.headBranch ?? repo?.branch,
        candidates:
          repo?.isLinkedWorktree && !repo.provisionedPr && extractPrNumberFromBranch(repo.branch)
            ? repo.githubRemotes.map(({ info }) => ({
                host: info.host,
                repository: repositoryName(info.owner, info.repo),
                identity: viewer(info.host).id
              }))
            : undefined,
        params: [
          settings.ghExecutablePath.trim(),
          repo?.headOwner,
          repo?.branch,
          repo?.targetBranch,
          repo?.provisionedPr,
          repo?.ahead,
          repo?.behind,
          repo?.dirtyCount,
          repo?.hasConflicts,
          repo?.hasUpstream
        ]
      }
      const { agent } = queryOpts
      const state = agent && client.getQueryState<WorkspaceGitHubStatus>([key])
      const status = readGitHub(
        client,
        key,
        async (loadSignal) => {
          const result = await computeWorkspaceStatus(repo, loadSignal, (hostname) =>
            auth && hostname === auth.host
              ? Promise.resolve(auth)
              : cachedReadAuthStatus(hostname, settings.ghExecutablePath, loadSignal)
          )
          return result
        },
        {
          signal,
          reader: queryOpts.reader,
          refresh: force,
          staleTime: agent?.freshMs ?? WORKSPACE_STATUS_CACHE_TTL_MS,
          gcTime: 600_000,
          complete: (result) => !result.prError
        }
      )
      const stale = agent && state?.data && Date.now() - state.dataUpdatedAt <= agent.staleMs ? state.data : undefined
      if (stale) void status.catch(() => {})
      return {
        ...(stale ?? (await status)),
        prDefaultDraft: settings.prDefaultDraft,
        prDefaultMergeMethod: settings.prDefaultMergeMethod
      }
    },

    async getWorkspacePullRequest(workspacePath, number, signal) {
      const resolveRemote = async () => {
        const settings = await getSettings()
        const repository = await requireVcs().detectRepository(workspacePath, { signal })
        const candidates = distinctGitHubRemotes(repository?.remotes ?? [], settings.githubHost)
        if (candidates.length !== 1) throw new Error('Expected one GitHub repository')
        return candidates[0].info
      }
      const remote = await resolveRemote()
      const { owner, repo } = remote
      assertValidOwnerRepo(owner, repo)
      const host = resolveNormalizedGitHubHost(remote.host)
      const credential = await readArtifactCredential(host, signal)
      const account = await this.getAuthStatus(signal, true, host)
      if (!account.authenticated || !account.username || account.host !== host)
        throw new Error('GitHub account unavailable')

      const summary = await readGitHub(
        client,
        { ...resource('summary', host, owner, repo, number), params: credential.id },
        async (loadSignal) => {
          // The query and its viewer use one credential, independent of concurrent workspace or page reads.
          const { stdout } = await runGhWithRetry(
            [
              'api',
              'graphql',
              '-f',
              `query=${PR_SUMMARY_QUERY}`,
              '-f',
              `owner=${owner}`,
              '-f',
              `name=${repo}`,
              '-F',
              `number=${number}`
            ],
            { host, signal: loadSignal, env: { GH_TOKEN: credential.token, GH_ENTERPRISE_TOKEN: credential.token } }
          )
          const response = JSON.parse(stdout)
          if (response.errors?.length) throw new Error('GitHub request failed')
          const { viewer, repository } = prSummaryResult.parse(response.data)
          if (
            viewer.login !== account.username ||
            repository.nameWithOwner.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
            repository.pullRequest.number !== number
          )
            throw new Error('GitHub review scope changed')
          return repository.pullRequest
        },
        { signal }
      )
      assertExpectedRepo(await resolveRemote(), remote)
      if (
        (await readArtifactCredential(host, signal)).id !== credential.id ||
        (await this.getAuthStatus(signal, true, host)).username !== account.username
      )
        throw new Error('GitHub credential changed')
      return summary
    },

    async getPullRequestDetail(workspacePath, number, signal, detailOpts) {
      const settings = await getSettings()
      const repo = await detectRepoContext(
        workspacePath,
        settings.githubHost,
        signal,
        detailOpts?.sessionId,
        detailOpts?.expectedRepo
      )
      if (!repo?.remote) return null
      assertExpectedRepo(repo.remote, detailOpts?.expectedRepo)

      let targetNumber = number ?? repo.provisionedPr ?? undefined
      if (!targetNumber) {
        const lookupHeadBranch = repo.headBranch ?? repo.branch
        if (!lookupHeadBranch) return null
        try {
          const resolved = await resolvePullRequestByHead({
            cwd: repo.root,
            remote: repo.remote,
            headOwner: repo.headOwner,
            headBranch: lookupHeadBranch,
            baseBranch: repo.targetBranch ?? undefined,
            openOnly: false,
            signal
          })
          targetNumber = resolved?.summary.number
        } catch (err) {
          if (isNoPrFoundError(err)) return null
          mapAdapterError(err, 'Failed to fetch pull request details')
        }
        if (!targetNumber) return null
      }

      const host = normalizeGitHubHost(repo.remote.host)
      const viewArgs = [
        'pr',
        'view',
        String(targetNumber),
        '-R',
        formatRepoSpec(repo.remote),
        '--json',
        'number,title,body,state,isDraft,url,headRefName,headRefOid,baseRefName,author,additions,deletions,changedFiles,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,reviews,comments'
      ]

      let raw: {
        number: number
        title: string
        body?: string
        state?: string
        isDraft?: boolean
        url: string
        headRefName: string
        headRefOid?: string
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

      const reviewThreads: PullRequestReviewThread[] = []
      let reviewThreadsError: string | undefined
      let reviewThreadsTruncated: boolean | undefined
      let allowedMergeMethods: PrMergeMethod[] | undefined
      let viewerIsAdmin = false
      let viewerLogin: string | null = null
      try {
        let afterCursor: string | null = null
        let page = 0
        while (page < MAX_REVIEW_THREAD_PAGES) {
          page += 1
          const gqlArgs = [
            'api',
            '--hostname',
            host,
            'graphql',
            '-f',
            `query=${PR_REVIEW_THREADS_QUERY}`,
            '-f',
            `owner=${repo.remote.owner}`,
            '-f',
            `name=${repo.remote.repo}`,
            '-F',
            `number=${raw.number}`
          ]
          if (afterCursor) {
            gqlArgs.push('-f', `after=${afterCursor}`)
          }
          const gqlRes = await cli.runGh(gqlArgs, { cwd: repo.root, host, signal })
          const gqlPayload = parseGraphqlPayload<{
            readonly viewer?: { readonly login?: string } | null
            readonly repository?: {
              readonly viewerPermission?: string | null
              readonly mergeCommitAllowed?: boolean
              readonly squashMergeAllowed?: boolean
              readonly rebaseMergeAllowed?: boolean
              readonly pullRequest?: {
                readonly reviewThreads?: {
                  readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null }
                  readonly nodes?: unknown[]
                }
              } | null
            } | null
          }>(gqlRes.stdout)
          const repoData = gqlPayload.data?.repository
          if (!repoData) {
            const gqlError = extractGraphqlErrorMessage(gqlPayload.errors)
            throw new Error(gqlError ?? 'GitHub GraphQL review thread response was empty')
          }
          viewerLogin = gqlPayload.data?.viewer?.login ?? null
          if (repoData.viewerPermission === 'ADMIN') viewerIsAdmin = true
          if (
            allowedMergeMethods === undefined &&
            (typeof repoData.squashMergeAllowed === 'boolean' ||
              typeof repoData.mergeCommitAllowed === 'boolean' ||
              typeof repoData.rebaseMergeAllowed === 'boolean')
          ) {
            const methods: PrMergeMethod[] = []
            if (repoData.squashMergeAllowed) methods.push('squash')
            if (repoData.mergeCommitAllowed) methods.push('merge')
            if (repoData.rebaseMergeAllowed) methods.push('rebase')
            allowedMergeMethods = methods
          }
          reviewThreads.push(...mapGraphqlReviewThreads(gqlPayload))
          const pageInfo = repoData.pullRequest?.reviewThreads?.pageInfo
          if (pageInfo?.hasNextPage && pageInfo.endCursor) {
            if (page >= MAX_REVIEW_THREAD_PAGES) {
              reviewThreadsTruncated = true
              break
            }
            afterCursor = pageInfo.endCursor
          } else {
            break
          }
        }
      } catch (err) {
        reviewThreadsError = err instanceof Error ? err.message : String(err)
      }

      const reviews = mapRawReviews(raw.reviews)
      const comments = mapRawComments(raw.comments)

      return {
        host: repo.remote.host,
        owner: repo.remote.owner,
        repo: repo.remote.repo,
        number: raw.number,
        title: raw.title,
        body: raw.body ?? '',
        state: normalizePrState(raw.state),
        isDraft: Boolean(raw.isDraft),
        url: raw.url,
        headRefName: raw.headRefName,
        headRefOid: raw.headRefOid,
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
        ...(reviewThreadsError ? { reviewThreadsError } : {}),
        ...(reviewThreadsTruncated ? { reviewThreadsTruncated } : {}),
        ...(allowedMergeMethods !== undefined ? { allowedMergeMethods } : {}),
        viewerIsAdmin,
        viewerLogin,
        comments
      }
    },

    async getPrArtifactCredential(host, signal, refresh = true) {
      return (await readArtifactCredential(resolveNormalizedGitHubHost(host), signal, refresh)).id
    },

    async listPrArtifacts(target, signal, reader) {
      const { host, owner, repo, number, headRefOid, credential } = target
      assertValidOwnerRepo(owner, repo)
      const hostname = resolveNormalizedGitHubHost(host)
      const active = await readArtifactCredential(hostname, signal)
      if (active.id !== credential) {
        throw new PluginError(PR_ARTIFACT_CREDENTIAL_CHANGED, 'The active GitHub CLI credential changed.')
      }
      const readReports = async (loadSignal?: AbortSignal): Promise<PrArtifactsResult> => {
        // Both queries use the credential we checked, even if the CLI account changes during the read.
        const env = { GH_TOKEN: active.token, GH_ENTERPRISE_TOKEN: active.token }
        const listVersions = async (commitOid: string): Promise<PrArtifact[]> => {
          const endpoint = `repos/${owner}/${repo}/pulls/${number}/artifacts?per_page=100&commit_oid=${encodeURIComponent(commitOid)}`
          const { stdout } = await runGhWithRetry(['api', '--hostname', hostname, endpoint, '--paginate', '--slurp'], {
            host: hostname,
            env,
            signal: loadSignal
          })
          const pages: Array<
            Array<{
              number: number
              name: string
              type?: string | null
              body: string
              commit_oid?: string | null
              creator?: { login: string } | null
            }>
          > = JSON.parse(stdout)
          return pages.flat().map(({ number, name, type, body, commit_oid, creator }) => ({
            number,
            name,
            type: type || 'generic',
            body,
            commitOid: commit_oid ?? null,
            author: creator?.login ?? null
          }))
        }

        try {
          // `all` returns one version per artifact, which may differ from the version for the displayed head.
          const [revision, latest] = await Promise.allSettled([
            listVersions(headRefOid ?? 'current'),
            listVersions('all')
          ])
          const scoped = revision.status === 'fulfilled' ? revision.value : []
          const all = latest.status === 'fulfilled' ? latest.value : []
          if (revision.status === 'rejected' && !all.length) throw revision.reason
          if (latest.status === 'rejected' && !scoped.length) throw latest.reason

          // A commit-scoped read can include unlinked fallbacks. Prefer the latest version for those.
          const preferred = scoped.filter((item) =>
            headRefOid ? item.commitOid === headRefOid : item.commitOid !== null
          )
          return {
            reports: selectPrArtifacts(headRefOid, preferred, all, scoped),
            failedQuery: revision.status === 'rejected' ? 'revision' : latest.status === 'rejected' ? 'all' : undefined
          }
        } catch (err) {
          mapAdapterError(err, 'Failed to fetch pull request artifacts')
        }
      }
      if (!headRefOid) return readReports(signal)
      return readGitHub(
        client,
        { ...resource('reports', hostname, owner, repo, number), revision: headRefOid, params: credential },
        readReports,
        { signal, reader, staleTime: 120_000, complete: (result) => !result.failedQuery }
      )
    },

    async getCheckLog(workspacePath, runId, opts, signal) {
      const settings = await getSettings()
      let host = settings.githubHost
      let cwd: string | undefined = workspacePath
      let repoSpec: string | undefined

      if (opts?.owner && opts?.repo) {
        assertValidOwnerRepo(opts.owner, opts.repo)
        host = normalizeGitHubHost(opts.host?.trim() || settings.githubHost)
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
      const repo = await detectRepoContext(input.workspacePath, settings.githubHost, signal, input.sessionId)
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
      if (input.expectedBranch !== undefined && repo.branch !== input.expectedBranch) {
        throw new PluginError(
          PluginErrorCode.CONFLICT,
          `Active branch changed from ${input.expectedBranch} to ${repo.branch ?? 'detached HEAD'}; refresh and retry`,
          { outcome: 'response-received' }
        )
      }

      if (input.action === 'create_pr') {
        const expected = input.expectedRepo
        if (
          !expected ||
          !repo.remote ||
          !input.expectedBranch ||
          input.featureBranch ||
          !hasPublishedBranch(repo, repo.remote) ||
          repo.isDefaultBranch ||
          !input.baseBranch ||
          input.baseBranch === repo.branch ||
          input.baseBranch !== (repo.targetBranch || repo.defaultBranch)
        ) {
          throw new PluginError(
            PluginErrorCode.CONFLICT,
            'Refresh the published branch before creating the pull request',
            { outcome: 'not-dispatched' }
          )
        }
        assertExpectedRepo(repo.remote, expected)
      }

      const willPush = input.action === 'push' || input.action === 'commit_push' || input.action === 'commit_push_pr'
      if (willPush && !repo.branch && !input.featureBranch) {
        throw new PluginError('GIT_DETACHED_HEAD', 'Cannot push from a detached HEAD', {
          outcome: 'response-received'
        })
      }
      if (input.action === 'commit_push_pr' && !repo.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote configured for this repository', {
          outcome: 'response-received'
        })
      }
      const pushPlan = resolveActionPushPlan({
        action: input.action,
        featureBranch: Boolean(input.featureBranch),
        configuredHost: settings.githubHost,
        repo
      })

      let currentBranch = repo.branch ?? ''
      let createdBranch: string | undefined
      let prNumber: number | undefined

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
        if (input.action !== 'push' && input.action !== 'create_pr' && repo.dirtyCount > 0) {
          const message = input.commitMessage?.trim() || input.prTitle?.trim() || 'chore: save changes'
          await vcs.stage(repo.root, [], { signal })
          await vcs.commit(repo.root, { message }, { signal })
          committed = true
        }

        let pushed = false
        const effectiveRemoteBranch = createdBranch ? currentBranch : (pushPlan?.remoteBranch ?? currentBranch)
        if (willPush && pushPlan) {
          await vcs.push(
            repo.root,
            {
              remote: pushPlan.remoteName,
              branch: currentBranch,
              ...(effectiveRemoteBranch !== currentBranch ? { remoteBranch: effectiveRemoteBranch } : {}),
              ...(pushPlan.setUpstream ? { setUpstream: true } : {})
            },
            { signal }
          )
          pushed = true
        }

        let prUrl: string | undefined
        if (input.action === 'commit_push_pr' || input.action === 'create_pr') {
          const remote = repo.remote
          if (!remote) {
            throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote configured for this repository', {
              outcome: 'response-received'
            })
          }
          const host = normalizeGitHubHost(remote.host)
          const repoSpec = formatRepoSpec(remote)
          const headOwner =
            pushPlan?.githubRemote?.owner ??
            (input.action === 'create_pr' || createdBranch ? remote.owner : (repo.headOwner ?? remote.owner))
          const headBranch = effectiveRemoteBranch
          let normalizedInputBase = input.baseBranch?.trim()
          // The page already approved a resolved branch name, including any literal refs/heads/ prefix.
          if (input.action === 'commit_push_pr' && normalizedInputBase) {
            normalizedInputBase = parseTargetBranchRef(
              normalizedInputBase,
              null,
              repo.remotes.map((remote) => remote.name)
            ).branchName
          }
          const effectiveBaseBranch = normalizedInputBase || repo.targetBranch || repo.defaultBranch || undefined

          // A standalone creation must apply the approved form. Only commit-and-push can reuse an open PR.
          const existing = await resolvePullRequestByHead({
            cwd: repo.root,
            remote,
            headOwner,
            headBranch,
            baseBranch: effectiveBaseBranch,
            openOnly: true,
            signal
          })
          if (existing) {
            if (input.action === 'create_pr') {
              throw new PluginError(
                PluginErrorCode.CONFLICT,
                `Pull request #${existing.summary.number} is already open for this branch. Refresh to view it.`,
                { outcome: 'not-dispatched' }
              )
            }
            prUrl = existing.summary.url
            prNumber = existing.summary.number
          }

          if (!prUrl) {
            const title = input.prTitle?.trim() || input.commitMessage?.trim() || currentBranch || 'Pull Request'
            const headSpec =
              headOwner.toLowerCase() !== remote.owner.toLowerCase() ? `${headOwner}:${headBranch}` : headBranch
            const args = [
              'pr',
              'create',
              '-R',
              repoSpec,
              '--head',
              headSpec,
              '--title',
              title,
              '--body',
              input.prBody ?? ''
            ]
            if (input.draft ?? settings.prDefaultDraft) args.push('--draft')
            const explicitBaseBranch = normalizedInputBase || (input.sessionId ? repo.targetBranch : null)
            if (explicitBaseBranch) args.push('--base', explicitBaseBranch)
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
        if (repo.remote && input.action !== 'commit')
          invalidatePullRequest({ ...repo.remote, number: prNumber, branch: currentBranch })
        else void invalidate(client, (key) => key.kind === 'workspace' && key.checkout === repo.root)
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
        void invalidate(client, (key) => key.kind === 'workspace' && key.checkout === repo.root)
      }
    },

    async submitReview(workspacePath, number, event, body, signal, expectedRepo) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal, undefined, expectedRepo)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      assertExpectedRepo(repo.remote, expectedRepo)
      const flag = event === 'APPROVE' ? '--approve' : event === 'REQUEST_CHANGES' ? '--request-changes' : '--comment'
      const args = ['pr', 'review', String(number), '-R', formatRepoSpec(repo.remote), flag]
      if (body?.trim()) args.push('--body', body.trim())
      try {
        await cli.runGh(args, { cwd: repo.root, host: repo.remote.host, signal })
      } catch (err) {
        mapAdapterError(err, 'Failed to submit pull request review')
      } finally {
        invalidatePullRequest({ ...repo.remote, number })
      }
    },

    async addComment(workspacePath, number, body, signal, expectedRepo) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal, undefined, expectedRepo)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      assertExpectedRepo(repo.remote, expectedRepo)
      try {
        await cli.runGh(['pr', 'comment', String(number), '-R', formatRepoSpec(repo.remote), '--body', body], {
          cwd: repo.root,
          host: repo.remote.host,
          signal
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to post pull request comment')
      } finally {
        invalidatePullRequest({ ...repo.remote, number })
      }
    },

    async replyReviewThread(workspacePath, number, threadId, body, signal, expectedRepo) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal, undefined, expectedRepo)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      assertExpectedRepo(repo.remote, expectedRepo)
      try {
        const host = normalizeGitHubHost(repo.remote.host)
        await cli.runGh(
          [
            'api',
            '--hostname',
            host,
            'graphql',
            '-f',
            `query=${REPLY_THREAD_MUTATION}`,
            '-f',
            `threadId=${threadId}`,
            '-f',
            `body=${body}`
          ],
          { cwd: repo.root, host, signal }
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to reply to review thread')
      } finally {
        invalidatePullRequest({ ...repo.remote, number })
      }
    },

    async setReviewThreadResolved(workspacePath, threadId, resolved, signal, expectedRepo) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal, undefined, expectedRepo)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      assertExpectedRepo(repo.remote, expectedRepo)
      const mutation = resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION
      const host = normalizeGitHubHost(repo.remote.host)
      try {
        await cli.runGh(
          ['api', '--hostname', host, 'graphql', '-f', `query=${mutation}`, '-f', `threadId=${threadId}`],
          {
            cwd: repo.root,
            host,
            signal
          }
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to update review thread status')
      } finally {
        invalidatePullRequest(repo.remote)
      }
    },

    async mergePullRequest(workspacePath, number, method, deleteBranch, signal, expectedRepo, bypassBranchProtection) {
      const settings = await getSettings()
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal, undefined, expectedRepo)
      if (!repo?.remote) {
        throw new PluginError('GITHUB_NO_REMOTE', 'No GitHub remote found', { outcome: 'response-received' })
      }
      assertExpectedRepo(repo.remote, expectedRepo)
      const remote = repo.remote
      const host = normalizeGitHubHost(remote.host)
      const repoSpec = formatRepoSpec(remote)

      // Snapshot OPEN head OID before merging so post-merge cleanup cannot delete a recreated branch on already-merged PRs.
      let preMergeHead: { readonly headRefName: string; readonly headRefOid: string } | null = null
      if (deleteBranch) {
        try {
          const preRes = await cli.runGh(
            [
              'pr',
              'view',
              String(number),
              '-R',
              repoSpec,
              '--json',
              'state,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner'
            ],
            { cwd: repo.root, host, signal }
          )
          const preInfo = JSON.parse(preRes.stdout) as PrMergeHeadSnapshot
          preMergeHead = isEligibleSameRepoHeadSnapshot(preInfo, {
            expectedState: 'OPEN',
            owner: remote.owner,
            repo: remote.repo,
            defaultBranch: repo.defaultBranch
          })
        } catch {
          preMergeHead = null
        }
      }

      // Never pass `--delete-branch` to `gh pr merge`: keep merge submission separate from best-effort deletion on all checkouts and merge queues.
      const args = ['pr', 'merge', String(number), '-R', repoSpec, `--${method}`]
      if (bypassBranchProtection) args.push('--admin')
      try {
        await cli.runGh(args, { cwd: repo.root, host, signal, timeoutMs: 45_000 })
      } catch (err) {
        mapAdapterError(err, 'Failed to merge pull request')
      } finally {
        invalidatePullRequest({ ...repo.remote, number })
      }

      let mergeStatus: MergePullRequestOutput['status'] = 'accepted'
      let branchDeleted: boolean | undefined
      let cleanupWarning: string | undefined

      try {
        const postRes = await cli.runGh(
          [
            'api',
            '--hostname',
            host,
            'graphql',
            '-f',
            `query=${PR_POST_MERGE_STATUS_QUERY}`,
            '-f',
            `owner=${remote.owner}`,
            '-f',
            `name=${remote.repo}`,
            '-F',
            `number=${number}`
          ],
          { cwd: repo.root, host, signal }
        )
        const postPayload = parseGraphqlPayload<{
          readonly repository?: {
            readonly pullRequest?:
              | (PrMergeHeadSnapshot & { readonly autoMergeRequest?: { readonly enabledAt?: string } | null })
              | null
          } | null
        }>(postRes.stdout)
        const postPr = postPayload.data?.repository?.pullRequest
        if (postPr?.state === 'MERGED') {
          mergeStatus = 'merged'
        } else if (postPr?.autoMergeRequest) {
          mergeStatus = 'queued'
        } else if (!postPr) {
          const gqlError = extractGraphqlErrorMessage(postPayload.errors)
          if (gqlError) throw new Error(gqlError)
        }

        if (mergeStatus === 'merged' && deleteBranch && preMergeHead && postPr) {
          branchDeleted = await deleteMergedPrHeadBranch({
            cli,
            owner: remote.owner,
            repo: remote.repo,
            prNumber: number,
            defaultBranch: repo.defaultBranch,
            expectedHeadRefOid: preMergeHead.headRefOid,
            expectedHeadRefName: preMergeHead.headRefName,
            prInfo: postPr,
            host,
            cwd: repo.root,
            signal
          })
        } else if (deleteBranch) {
          branchDeleted = false
        }
      } catch (err) {
        if (deleteBranch) {
          branchDeleted = false
          cleanupWarning = err instanceof Error ? err.message : String(err)
        }
      }

      return {
        ok: true,
        status: mergeStatus,
        ...(branchDeleted !== undefined ? { branchDeleted } : {}),
        ...(cleanupWarning ? { cleanupWarning } : {})
      }
    },

    async listAccountPullRequests(input, signal, reader): Promise<AccountPullRequestInbox> {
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
      return readGitHub<AccountPullRequestInbox>(
        client,
        {
          ...resource('inbox', host),
          repository: scopedRepo?.toLowerCase(),
          params: {
            filter,
            state,
            sort,
            limit,
            cursor: activeCursor,
            queryText,
            scopedAuthor,
            scopedLabels,
            draftFilter,
            reviewFilter,
            checksFilter
          }
        },
        async (loadSignal) => {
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

            const partialFailures: Array<{ readonly category: AccountPrCategory; readonly message: string }> = []
            for (const entry of results) {
              if (entry.settled.status === 'rejected') {
                const reason = entry.settled.reason
                const rawMsg = reason instanceof Error ? sanitizeGitHubErrorMessage(reason.message) : String(reason)
                partialFailures.push({
                  category: entry.cat,
                  message: rawMsg || 'Failed to load category'
                })
              }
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
            const primaryPaginationCat: AccountPrCategory | null =
              filter !== 'all' ? filter : scopedRepo ? 'other' : null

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
                  isInMergeQueue?: boolean
                  repository?: { nameWithOwner?: string; name?: string; owner?: { login?: string } }
                  author?: { login?: string; avatarUrl?: string | null } | null
                  labels?: { nodes?: unknown[] }
                  comments?: { totalCount?: number }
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
                  isInMergeQueue: node.isInMergeQueue,
                  labels: mapRawLabels(node.labels?.nodes),
                  requestedReviewers: mapRequestedReviewers(node.reviewRequests?.nodes),
                  checksState: normalizeRollupChecksState(rollup, checkSummary),
                  checksTotal: checkSummary.checksTotal,
                  checksPassed: checkSummary.checksPassed,
                  checksFailed: checkSummary.checksFailed,
                  checksPending: checkSummary.checksPending,
                  commentsCount: node.comments?.totalCount ?? 0,
                  categories: [entry.cat]
                })
              }
            }

            const rawItems = [...byKey.values()]
            const sortedItems =
              fulfilled.length <= 1
                ? rawItems
                : rawItems.sort((a, b) => {
                    if (sort === 'comments') {
                      return b.commentsCount - a.commentsCount || b.updatedAt.localeCompare(a.updatedAt)
                    }
                    const left = sort === 'created' ? a.createdAt : a.updatedAt
                    const right = sort === 'created' ? b.createdAt : b.updatedAt
                    return right.localeCompare(left)
                  })
            const filteredItems =
              filter === 'all' ? sortedItems : sortedItems.filter((item) => item.categories.includes(filter))

            const viewerLogin = viewer?.login ?? null
            checkViewer(host, viewerLogin, loadSignal)
            return {
              viewerLogin,
              viewerAvatarUrl: viewer?.avatarUrl ?? null,
              repositories: [...repoSet],
              items: filteredItems,
              totalCount,
              hasNextPage,
              endCursor,
              ...(partialFailures.length > 0 ? { partialFailures } : {}),
              counts
            }
          } catch (err) {
            mapAdapterError(err, 'Failed to load GitHub pull request inbox')
          }
        },
        { signal, reader, refresh: input.force, complete: (val) => !val.partialFailures?.length }
      )
    },

    peekPullRequestSeed(owner, repo, number, explicitHost): PrDetailSeed | undefined {
      const targetRepo = repositoryName(owner, repo)
      const targetHost = explicitHost?.trim() ? normalizeGitHubHost(explicitHost) : undefined
      for (const query of client.getQueryCache().getAll()) {
        const key = query.queryKey[0] as Resource | undefined
        const data = query.state.data
        if (!key || !data || (targetHost && key.host !== targetHost)) continue
        if (
          (key.kind === 'prOverview' || key.kind === 'pr') &&
          key.repository === targetRepo &&
          key.number === number
        ) {
          const pr = data as AccountPullRequestOverview | AccountPullRequestDetail
          return {
            title: pr.title,
            state: pr.state,
            isDraft: pr.isDraft,
            isInMergeQueue: pr.isInMergeQueue,
            url: pr.url,
            headRefName: pr.headRefName,
            baseRefName: pr.baseRefName,
            author: pr.author,
            authorAvatarUrl: pr.authorAvatarUrl,
            updatedAt: pr.updatedAt,
            additions: pr.additions,
            deletions: pr.deletions,
            changedFiles: pr.changedFiles,
            mergeable: pr.mergeable,
            mergeStateStatus: pr.mergeStateStatus,
            reviewDecision: pr.reviewDecision,
            labels: pr.labels,
            checksSummary: pr.checksSummary
          }
        }
        if (key.kind === 'workspace') {
          const status = data as WorkspaceGitHubStatus
          if (
            status.pr &&
            status.owner &&
            status.repo &&
            repositoryName(status.owner, status.repo) === targetRepo &&
            status.pr.number === number
          ) {
            return {
              title: status.pr.title,
              state: status.pr.state,
              isDraft: status.pr.isDraft,
              isInMergeQueue: status.pr.isInMergeQueue,
              url: status.pr.url,
              headRefName: status.pr.headRefName,
              baseRefName: status.pr.baseRefName,
              mergeable: status.pr.mergeable,
              mergeStateStatus: status.pr.mergeStateStatus,
              reviewDecision: status.pr.reviewDecision,
              ...(status.pr.checksTotal > 0
                ? {
                    checksSummary: {
                      state: status.pr.checksState ?? 'NONE',
                      total: status.pr.checksTotal,
                      passed: status.pr.checksPassed,
                      failed: status.pr.checksFailed,
                      pending: status.pr.checksPending
                    }
                  }
                : {})
            }
          }
        }
        if (key.kind === 'inbox') {
          const inbox = data as AccountPullRequestInbox
          const match = inbox.items?.find(
            (item) => repositoryName(item.owner, item.repo) === targetRepo && item.number === number
          )
          if (match) {
            return {
              title: match.title,
              state: match.state,
              isDraft: match.isDraft,
              isInMergeQueue: match.isInMergeQueue,
              url: match.url,
              headRefName: match.headRefName,
              baseRefName: match.baseRefName,
              author: match.author,
              authorAvatarUrl: match.authorAvatarUrl,
              updatedAt: match.updatedAt,
              additions: match.additions,
              deletions: match.deletions,
              changedFiles: match.changedFiles,
              mergeable: match.mergeable,
              mergeStateStatus: match.mergeStateStatus,
              reviewDecision: match.reviewDecision,
              labels: match.labels,
              ...(match.checksTotal > 0
                ? {
                    checksSummary: {
                      state: match.checksState,
                      total: match.checksTotal,
                      passed: match.checksPassed,
                      failed: match.checksFailed,
                      pending: match.checksPending
                    }
                  }
                : {})
            }
          }
        }
      }
      return undefined
    },

    async getRepoPullRequestOverview(
      owner,
      repo,
      number,
      signal,
      force,
      explicitHost,
      reader
    ): Promise<AccountPullRequestOverview | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      return readGitHub<AccountPullRequestOverview | null>(
        client,
        resource('prOverview', host, owner, repo, number),
        async (loadSignal) => {
          try {
            const res = await runGhWithRetry(
              [
                'api',
                'graphql',
                '-f',
                `query=${PR_OVERVIEW_QUERY}`,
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
                    baseRefOid?: string
                    headRefOid?: string
                    headRef?: { id?: string } | null
                    isCrossRepository?: boolean
                    baseRefName?: string
                    additions?: number
                    deletions?: number
                    changedFiles?: number
                    mergeable?: string
                    mergeStateStatus?: string
                    isInMergeQueue?: boolean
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
                        commit?: {
                          statusCheckRollup?: {
                            state?: string | null
                            contexts?: RawRollupContextsCounts
                          } | null
                        }
                      }>
                    }
                    commitList?: { totalCount?: number }
                    reviews?: {
                      totalCount?: number
                      nodes?: Array<{ author?: { login?: string; avatarUrl?: string | null } | null; state?: string }>
                    }
                    comments?: { totalCount?: number }
                    reviewThreads?: { totalCount?: number; nodes?: Array<{ isResolved?: boolean }> }
                  } | null
                } | null
              }
            }
            const viewerLogin = payload.data?.viewer?.login?.trim() || null
            checkViewer(host, viewerLogin, loadSignal)
            const repository = payload.data?.repository
            const pr = repository?.pullRequest
            if (!pr?.number) return null
            if (pr.number !== number) throw new Error('Unexpected pull request')

            const rawRollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup
            const rollupCounts = summarizeRollupCounts(rawRollup?.contexts)
            const summaryTotal = Math.max(rollupCounts.checksTotal, rawRollup?.contexts?.totalCount ?? 0)
            const summaryState = normalizeRollupChecksState(
              { state: rawRollup?.state ?? undefined, contexts: { totalCount: summaryTotal } },
              {
                checksTotal: summaryTotal,
                checksFailed: rollupCounts.checksFailed,
                checksPending: rollupCounts.checksPending
              }
            )
            const checksSummary =
              summaryTotal > 0
                ? {
                    state: summaryState,
                    total: summaryTotal,
                    passed: rollupCounts.checksPassed,
                    failed: rollupCounts.checksFailed,
                    pending: rollupCounts.checksPending
                  }
                : undefined

            const requestedReviewers = mapRequestedReviewers(pr.reviewRequests?.nodes)
            const reviewerMap = new Map<string, PrReviewer>()
            for (const req of requestedReviewers) reviewerMap.set(req.login, req)
            for (const r of pr.reviews?.nodes ?? []) {
              const login = r.author?.login
              if (!login) continue
              reviewerMap.set(login, {
                login,
                avatarUrl: r.author?.avatarUrl ?? reviewerMap.get(login)?.avatarUrl ?? null,
                state: r.state ?? null
              })
            }

            const permission = repository?.viewerPermission ?? null
            const allowedMergeMethods: PrMergeMethod[] = [
              ...(repository?.mergeCommitAllowed === false ? [] : (['merge'] as const)),
              ...(repository?.squashMergeAllowed === false ? [] : (['squash'] as const)),
              ...(repository?.rebaseMergeAllowed === false ? [] : (['rebase'] as const))
            ]
            const autoMergeMethod = pr.autoMergeRequest?.mergeMethod?.toLowerCase()
            const threadNodes = pr.reviewThreads?.nodes ?? []
            const unresolvedReviewThreadsCount = threadNodes.filter((t) => !t.isResolved).length

            loadSignal.throwIfAborted()
            if (pr.id) {
              client.setQueryData([resource('node', host, owner, repo, number)], {
                id: pr.id,
                headRefOid: pr.headRefOid ?? ''
              })
              trim(client, 'node')
            }

            return {
              host,
              owner,
              repo,
              nameWithOwner: repository?.nameWithOwner ?? `${owner}/${repo}`,
              number: pr.number,
              title: pr.title ?? '',
              body: pr.body ?? '',
              state: normalizePrState(pr.state),
              isDraft: Boolean(pr.isDraft),
              isInMergeQueue: pr.isInMergeQueue,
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
              requestedReviewers,
              ...(checksSummary ? { checksSummary } : {}),
              commentsCount: pr.comments?.totalCount ?? 0,
              reviewsCount: pr.reviews?.totalCount ?? 0,
              reviewThreadsCount: pr.reviewThreads?.totalCount ?? threadNodes.length,
              unresolvedReviewThreadsCount,
              commitsCount: pr.commitList?.totalCount ?? 0,
              id: pr.id ?? '',
              baseRefOid: pr.baseRefOid ?? '',
              headRefOid: pr.headRefOid ?? '',
              headRefExists: pr.headRef !== null,
              isCrossRepository: Boolean(pr.isCrossRepository),
              viewerLogin: payload.data?.viewer?.login ?? null,
              viewerCanWrite: permission === 'ADMIN' || permission === 'MAINTAIN' || permission === 'WRITE',
              viewerIsAdmin: permission === 'ADMIN',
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
            mapAdapterError(err, `Failed to load pull request overview #${number} in ${owner}/${repo}`)
          }
        },
        { signal, reader, refresh: force }
      )
    },

    async getRepoPullRequestTimeline(
      owner,
      repo,
      number,
      signal,
      force,
      explicitHost,
      reader
    ): Promise<AccountPullRequestTimeline | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      return readGitHub<AccountPullRequestTimeline | null>(
        client,
        resource('prTimeline', host, owner, repo, number),
        async (loadSignal) => {
          try {
            const res = await runGhWithRetry(
              [
                'api',
                'graphql',
                '-f',
                `query=${PR_TIMELINE_QUERY}`,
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
                  pullRequest?: {
                    number?: number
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
                  } | null
                } | null
              }
            }
            const viewerLogin = payload.data?.viewer?.login?.trim() || null
            checkViewer(host, viewerLogin, loadSignal)
            const pr = payload.data?.repository?.pullRequest
            if (!pr?.number) return null
            if (pr.number !== number) throw new Error('Unexpected pull request')

            const commits: PrCommitSummary[] = (pr.commitList?.nodes ?? [])
              .map((entry) => entry.commit)
              .filter((c): c is NonNullable<typeof c> => Boolean(c?.oid))
              .map((c) => ({
                oid: c.oid!,
                messageHeadline: c.messageHeadline ?? '',
                committedDate: c.committedDate ?? '',
                author: c.author?.user?.login ?? c.author?.name ?? 'ghost'
              }))
            return {
              host,
              owner,
              repo,
              number: pr.number,
              viewerLogin,
              commits,
              reviews: mapRawReviews(pr.reviews?.nodes),
              comments: mapRawComments(pr.comments?.nodes),
              reviewThreads: mapGraphqlReviewThreads(payload)
            }
          } catch (err) {
            if (isNoPrFoundError(err)) return null
            mapAdapterError(err, `Failed to load pull request timeline #${number} in ${owner}/${repo}`)
          }
        },
        { signal, reader, refresh: force }
      )
    },

    async getRepoPullRequestChecks(
      owner,
      repo,
      number,
      signal,
      force,
      explicitHost,
      reader
    ): Promise<AccountPullRequestChecks | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      return readGitHub<AccountPullRequestChecks | null>(
        client,
        resource('prChecks', host, owner, repo, number),
        async (loadSignal) => {
          try {
            const res = await runGhWithRetry(
              [
                'api',
                'graphql',
                '-f',
                `query=${PR_CHECKS_QUERY}`,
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
                  pullRequest?: {
                    number?: number
                    commits?: {
                      nodes?: Array<{
                        commit?: {
                          statusCheckRollup?: {
                            state?: string | null
                            contexts?: RawRollupContextsCounts & {
                              readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null }
                            }
                          } | null
                        }
                      }>
                    }
                  } | null
                } | null
              }
            }
            const viewerLogin = payload.data?.viewer?.login?.trim() || null
            checkViewer(host, viewerLogin, loadSignal)
            const pr = payload.data?.repository?.pullRequest
            if (!pr?.number) return null
            if (pr.number !== number) throw new Error('Unexpected pull request')

            const rawRollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup
            const initialContexts = rawRollup?.contexts
            const allCheckNodes: unknown[] = [...(initialContexts?.nodes ?? [])]
            let hasMoreChecks = Boolean(initialContexts?.pageInfo?.hasNextPage)
            let checkCursor = initialContexts?.pageInfo?.endCursor ?? null
            let rollupState = rawRollup?.state ?? null

            for (
              let checkPage = 1;
              hasMoreChecks && checkCursor && checkPage < MAX_CHECK_CONTEXT_PAGES;
              checkPage += 1
            ) {
              const checkRes = await runGhWithRetry(
                [
                  'api',
                  'graphql',
                  '-f',
                  `query=${PR_CHECK_CONTEXTS_PAGE_QUERY}`,
                  '-f',
                  `owner=${owner}`,
                  '-f',
                  `name=${repo}`,
                  '-F',
                  `number=${number}`,
                  '-f',
                  `after=${checkCursor}`
                ],
                { host, signal: loadSignal, timeoutMs: 30_000 }
              )
              const checkPayload = parseGraphqlPayload<{
                readonly repository?: {
                  readonly pullRequest?: {
                    readonly commits?: {
                      readonly nodes?: ReadonlyArray<{
                        readonly commit?: { readonly statusCheckRollup?: unknown } | null
                      }>
                    } | null
                  } | null
                } | null
              }>(checkRes.stdout)
              const nextRollup = extractGraphqlCheckRollup(
                checkPayload.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup
              )
              allCheckNodes.push(...nextRollup.nodes)
              hasMoreChecks = nextRollup.hasNextPage
              checkCursor = nextRollup.endCursor
              if (nextRollup.state) rollupState = nextRollup.state
            }

            const checks = mapRawChecks(allCheckNodes)
            const hasCountBuckets = Boolean(
              (initialContexts?.checkRunCountsByState?.length ?? 0) > 0 ||
              (initialContexts?.statusContextCountsByState?.length ?? 0) > 0
            )
            const rollupCounts = hasCountBuckets
              ? summarizeRollupCounts(initialContexts)
              : {
                  ...summarizePrChecks(checks),
                  checksTotal: initialContexts?.totalCount ?? checks.length
                }
            let { checksTotal, checksFailed, checksPending } = rollupCounts
            const { checksPassed } = rollupCounts
            if (hasMoreChecks && !hasCountBuckets) {
              const stateUpper = rollupState?.toUpperCase()
              if ((stateUpper === 'FAILURE' || stateUpper === 'ERROR') && checksFailed === 0) {
                checksFailed += 1
                checksTotal = Math.max(checksTotal, checksPassed + checksFailed + checksPending)
              } else if ((stateUpper === 'PENDING' || stateUpper === 'EXPECTED') && checksPending === 0) {
                checksPending += 1
                checksTotal = Math.max(checksTotal, checksPassed + checksFailed + checksPending)
              }
            }
            const summaryTotal = Math.max(checksTotal, checks.length)
            const summaryState = normalizeRollupChecksState(
              { state: rollupState ?? undefined, contexts: { totalCount: summaryTotal } },
              { checksTotal: summaryTotal, checksFailed, checksPending }
            )
            const checksSummary =
              summaryTotal > 0
                ? {
                    state: summaryState,
                    total: summaryTotal,
                    passed: checksPassed,
                    failed: checksFailed,
                    pending: checksPending,
                    ...(checks.length < summaryTotal || hasMoreChecks ? { truncated: true } : {})
                  }
                : undefined

            return {
              host,
              owner,
              repo,
              number: pr.number,
              checks,
              ...(checksSummary ? { checksSummary } : {})
            }
          } catch (err) {
            if (isNoPrFoundError(err)) return null
            mapAdapterError(err, `Failed to load pull request checks #${number} in ${owner}/${repo}`)
          }
        },
        { signal, reader, refresh: force }
      )
    },

    async getRepoPullRequestFiles(
      owner,
      repo,
      number,
      signal,
      force,
      explicitHost,
      reader
    ): Promise<AccountPullRequestFiles | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      return readGitHub<AccountPullRequestFiles | null>(
        client,
        resource('prFiles', host, owner, repo, number),
        async (loadSignal) => {
          try {
            const res = await runGhWithRetry(
              [
                'api',
                'graphql',
                '-f',
                `query=${PR_FILES_QUERY}`,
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
                  pullRequest?: {
                    id?: string
                    number?: number
                    baseRefOid?: string
                    headRefOid?: string
                    changedFiles?: number
                    files?: {
                      pageInfo?: { hasNextPage: boolean; endCursor: string | null }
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
            const viewerLogin = payload.data?.viewer?.login?.trim() || null
            checkViewer(host, viewerLogin, loadSignal)
            const pr = payload.data?.repository?.pullRequest
            if (!pr?.number) return null
            if (pr.number !== number) throw new Error('Unexpected pull request')

            const fileNodes = [...(pr.files?.nodes ?? [])]
            let filePage = pr.files?.pageInfo
            const fileCursors = new Set<string>()
            while (filePage?.hasNextPage) {
              const cursor: string | null = filePage.endCursor
              if (
                !cursor ||
                fileCursors.has(cursor) ||
                fileNodes.length >= (pr.changedFiles ?? 0) ||
                !pr.id ||
                !pr.headRefOid ||
                !viewerLogin
              )
                throw new Error('Incomplete GitHub file list')
              fileCursors.add(cursor)
              const filesRes = await runGhWithRetry(
                [
                  'api',
                  'graphql',
                  '-f',
                  `query=${PR_FILES_PAGE_QUERY}`,
                  '-f',
                  `owner=${owner}`,
                  '-f',
                  `name=${repo}`,
                  '-F',
                  `number=${number}`,
                  '-f',
                  `after=${cursor}`
                ],
                { host, signal: loadSignal, timeoutMs: 30_000 }
              )
              const next = parseGraphqlPayload<NonNullable<typeof payload.data>>(filesRes.stdout)
              const pagePr = next.data?.repository?.pullRequest
              if (
                next.errors?.length ||
                next.data?.viewer?.login !== viewerLogin ||
                pagePr?.id !== pr.id ||
                pagePr.headRefOid !== pr.headRefOid ||
                pagePr.baseRefOid !== pr.baseRefOid ||
                !pagePr.files?.pageInfo ||
                !pagePr.files.nodes?.length
              )
                throw new Error('GitHub file list changed while reading the pull request')
              fileNodes.push(...pagePr.files.nodes)
              filePage = pagePr.files.pageInfo
            }

            const files: PrChangedFile[] = fileNodes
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

            return {
              host,
              owner,
              repo,
              number: pr.number,
              baseRefOid: pr.baseRefOid ?? '',
              headRefOid: pr.headRefOid ?? '',
              files
            }
          } catch (err) {
            if (isNoPrFoundError(err)) return null
            mapAdapterError(err, `Failed to load pull request files #${number} in ${owner}/${repo}`)
          }
        },
        { signal, reader, refresh: force }
      )
    },

    async getRepoPullRequestDetail(
      owner,
      repo,
      number,
      signal,
      force,
      explicitHost,
      reader
    ): Promise<AccountPullRequestDetail | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      return readGitHub<AccountPullRequestDetail | null>(
        client,
        resource('pr', host, owner, repo, number),
        async (loadSignal) => {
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
                    baseRefOid?: string
                    headRefOid?: string
                    headRef?: { id?: string } | null
                    isCrossRepository?: boolean
                    baseRefName?: string
                    additions?: number
                    deletions?: number
                    changedFiles?: number
                    mergeable?: string
                    mergeStateStatus?: string
                    isInMergeQueue?: boolean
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
                        commit?: {
                          statusCheckRollup?: {
                            state?: string | null
                            contexts?: RawRollupContextsCounts & {
                              readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null }
                            }
                          } | null
                        }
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
                      pageInfo?: { hasNextPage: boolean; endCursor: string | null }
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
            const viewerLogin = payload.data?.viewer?.login?.trim() || null
            // Record viewer identity before check pagination so a later page failure still purges prior-account caches.
            checkViewer(host, viewerLogin, loadSignal)
            const repository = payload.data?.repository
            const pr = repository?.pullRequest
            if (!pr?.number) return null
            if (pr.number !== number) throw new Error('Unexpected pull request')

            const fileNodes = [...(pr.files?.nodes ?? [])]
            let filePage = pr.files?.pageInfo
            const fileCursors = new Set<string>()
            while (filePage?.hasNextPage) {
              const cursor: string | null = filePage.endCursor
              if (
                !cursor ||
                fileCursors.has(cursor) ||
                fileNodes.length >= (pr.changedFiles ?? 0) ||
                !pr.id ||
                !pr.headRefOid ||
                !viewerLogin
              )
                throw new Error('Incomplete GitHub file list')
              fileCursors.add(cursor)
              const filesRes = await runGhWithRetry(
                [
                  'api',
                  'graphql',
                  '-f',
                  `query=${PR_FILES_PAGE_QUERY}`,
                  '-f',
                  `owner=${owner}`,
                  '-f',
                  `name=${repo}`,
                  '-F',
                  `number=${number}`,
                  '-f',
                  `after=${cursor}`
                ],
                { host, signal: loadSignal, timeoutMs: 30_000 }
              )
              const next = parseGraphqlPayload<NonNullable<typeof payload.data>>(filesRes.stdout)
              const pagePr = next.data?.repository?.pullRequest
              if (
                next.errors?.length ||
                next.data?.viewer?.login !== viewerLogin ||
                pagePr?.id !== pr.id ||
                pagePr.headRefOid !== pr.headRefOid ||
                pagePr.baseRefOid !== pr.baseRefOid ||
                !pagePr.files?.pageInfo ||
                !pagePr.files.nodes?.length
              )
                throw new Error('GitHub file list changed while reading the pull request')
              fileNodes.push(...pagePr.files.nodes)
              filePage = pagePr.files.pageInfo
            }

            const rawRollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup
            const initialContexts = rawRollup?.contexts
            const allCheckNodes: unknown[] = [...(initialContexts?.nodes ?? [])]
            let hasMoreChecks = Boolean(initialContexts?.pageInfo?.hasNextPage)
            let checkCursor = initialContexts?.pageInfo?.endCursor ?? null
            let rollupState = rawRollup?.state ?? null

            for (
              let checkPage = 1;
              hasMoreChecks && checkCursor && checkPage < MAX_CHECK_CONTEXT_PAGES;
              checkPage += 1
            ) {
              const checkRes = await runGhWithRetry(
                [
                  'api',
                  'graphql',
                  '-f',
                  `query=${PR_CHECK_CONTEXTS_PAGE_QUERY}`,
                  '-f',
                  `owner=${owner}`,
                  '-f',
                  `name=${repo}`,
                  '-F',
                  `number=${number}`,
                  '-f',
                  `after=${checkCursor}`
                ],
                { host, signal: loadSignal, timeoutMs: 30_000 }
              )
              const checkPayload = parseGraphqlPayload<{
                readonly repository?: {
                  readonly pullRequest?: {
                    readonly commits?: {
                      readonly nodes?: ReadonlyArray<{
                        readonly commit?: { readonly statusCheckRollup?: unknown } | null
                      }>
                    } | null
                  } | null
                } | null
              }>(checkRes.stdout)
              const nextRollup = extractGraphqlCheckRollup(
                checkPayload.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup
              )
              allCheckNodes.push(...nextRollup.nodes)
              hasMoreChecks = nextRollup.hasNextPage
              checkCursor = nextRollup.endCursor
              if (nextRollup.state) rollupState = nextRollup.state
            }

            const checks = mapRawChecks(allCheckNodes)
            const hasCountBuckets = Boolean(
              (initialContexts?.checkRunCountsByState?.length ?? 0) > 0 ||
              (initialContexts?.statusContextCountsByState?.length ?? 0) > 0
            )
            const rollupCounts = hasCountBuckets
              ? summarizeRollupCounts(initialContexts)
              : {
                  ...summarizePrChecks(checks),
                  checksTotal: initialContexts?.totalCount ?? checks.length
                }
            let { checksTotal, checksFailed, checksPending } = rollupCounts
            const { checksPassed } = rollupCounts
            if (hasMoreChecks && !hasCountBuckets) {
              const stateUpper = rollupState?.toUpperCase()
              if ((stateUpper === 'FAILURE' || stateUpper === 'ERROR') && checksFailed === 0) {
                checksFailed += 1
                checksTotal = Math.max(checksTotal, checksPassed + checksFailed + checksPending)
              } else if ((stateUpper === 'PENDING' || stateUpper === 'EXPECTED') && checksPending === 0) {
                checksPending += 1
                checksTotal = Math.max(checksTotal, checksPassed + checksFailed + checksPending)
              }
            }
            const summaryTotal = Math.max(checksTotal, checks.length)
            const summaryState = normalizeRollupChecksState(
              { state: rollupState ?? undefined, contexts: { totalCount: summaryTotal } },
              { checksTotal: summaryTotal, checksFailed, checksPending }
            )
            const checksSummary =
              summaryTotal > 0
                ? {
                    state: summaryState,
                    total: summaryTotal,
                    passed: checksPassed,
                    failed: checksFailed,
                    pending: checksPending,
                    ...(checks.length < summaryTotal || hasMoreChecks ? { truncated: true } : {})
                  }
                : undefined

            const reviewThreads = mapGraphqlReviewThreads(payload)
            const reviews = mapRawReviews(pr.reviews?.nodes)
            const comments = mapRawComments(pr.comments?.nodes)

            const requestedReviewers = mapRequestedReviewers(pr.reviewRequests?.nodes)
            // Merge latest non-pending reviewer states with still-pending requested reviewers.
            const reviewerMap = new Map<string, PrReviewer>()
            for (const req of requestedReviewers) {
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

            const files: PrChangedFile[] = fileNodes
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

            loadSignal.throwIfAborted()
            if (pr.id) {
              client.setQueryData([resource('node', host, owner, repo, number)], {
                id: pr.id,
                headRefOid: pr.headRefOid ?? ''
              })
              trim(client, 'node')
            }
            return {
              host,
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
              isInMergeQueue: pr.isInMergeQueue,
              reviewDecision: normalizeReviewDecision(pr.reviewDecision),
              labels: mapRawLabels(pr.labels?.nodes),
              reviewers: [...reviewerMap.values()],
              requestedReviewers,
              ...(checksSummary ? { checksSummary } : {}),
              files,
              commits,
              checks,
              reviews,
              reviewThreads,
              comments,
              id: pr.id ?? '',
              baseRefOid: pr.baseRefOid ?? '',
              headRefOid: pr.headRefOid ?? '',
              headRefExists: pr.headRef !== null,
              isCrossRepository: Boolean(pr.isCrossRepository),
              viewerLogin: payload.data?.viewer?.login ?? null,
              viewerCanWrite: permission === 'ADMIN' || permission === 'MAINTAIN' || permission === 'WRITE',
              viewerIsAdmin: permission === 'ADMIN',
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
        },
        { signal, reader, refresh: force }
      )
    },

    async getRepoPullRequestDiff(owner, repo, number, commitOid, signal, force, revision) {
      assertValidOwnerRepo(owner, repo)
      if (commitOid !== undefined) assertValidCommitOid(commitOid)
      if (revision?.baseRefOid !== undefined) assertValidCommitOid(revision.baseRefOid)
      if (revision?.headRefOid !== undefined) assertValidCommitOid(revision.headRefOid)
      const settings = await getSettings()
      const rawPinnedHost = revision?.pinnedHost
      const pinnedHost =
        rawPinnedHost !== undefined &&
        rawPinnedHost
          .trim()
          .replace(/^https?:\/\//i, '')
          .replace(/\/+$/, '')
          ? normalizeGitHubHost(rawPinnedHost)
          : undefined
      const host = pinnedHost ?? normalizeGitHubHost(settings.githubHost)
      const pinnedHead = commitOid === undefined ? revision?.headRefOid : undefined
      const pinnedBase = commitOid === undefined ? revision?.baseRefOid : undefined
      if (rawPinnedHost !== undefined && (!pinnedHost || !pinnedBase || !pinnedHead))
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Expected a fixed comparison on the pinned host')
      const cacheRevision = commitOid ?? (pinnedBase && pinnedHead ? `compare:${pinnedBase}...${pinnedHead}` : 'all')
      return readGitHub(
        client,
        { ...resource('files', host, owner, repo, number), revision: cacheRevision, params: pinnedHost },
        async (loadSignal) => {
          try {
            let resolvedCommitOid: string | undefined
            let res: Awaited<ReturnType<GhCliRunner['runGh']>>
            if (commitOid !== undefined) {
              resolvedCommitOid = commitOid
              res = await cli.runGh(
                ['api', `repos/${owner}/${repo}/commits/${commitOid}`, '-H', 'Accept: application/vnd.github.diff'],
                { host, signal: loadSignal, timeoutMs: 30_000 }
              )
            } else if (pinnedBase && pinnedHead) {
              try {
                res = await cli.runGh(
                  [
                    'api',
                    `repos/${owner}/${repo}/compare/${pinnedBase}...${pinnedHead}`,
                    '-H',
                    'Accept: application/vnd.github.diff'
                  ],
                  { host, signal: loadSignal, timeoutMs: 30_000 }
                )
                resolvedCommitOid = pinnedHead
              } catch (compareErr) {
                if (pinnedHost || loadSignal?.aborted || !(compareErr instanceof CliCommandError)) throw compareErr
                client.removeQueries({ queryKey: [resource('node', host, owner, repo, number)] })
                const liveNode = await resolvePullRequestNode(owner, repo, number, host, loadSignal)
                resolvedCommitOid = liveNode.headRefOid || undefined
                res = await cli.runGh(['pr', 'diff', String(number), '-R', `${owner}/${repo}`], {
                  host,
                  signal: loadSignal,
                  timeoutMs: 30_000
                })
              }
            } else {
              res = await cli.runGh(['pr', 'diff', String(number), '-R', `${owner}/${repo}`], {
                host,
                signal: loadSignal,
                timeoutMs: 30_000
              })
            }
            // Each UTF-16 unit needs at most three UTF-8 bytes. Avoid allocating a buffer for small patches.
            const limit =
              res.stdout.length * 3 <= MAX_INBOX_DIFF_BYTES
                ? res.stdout.length
                : new TextEncoder().encodeInto(res.stdout, new Uint8Array(MAX_INBOX_DIFF_BYTES)).read
            return {
              diff: res.stdout.slice(0, limit),
              truncated: limit < res.stdout.length,
              ...(resolvedCommitOid ? { commitOid: resolvedCommitOid } : {})
            }
          } catch (err) {
            mapAdapterError(err, `Failed to load diff for pull request #${number} in ${owner}/${repo}`)
          }
        },
        {
          signal,
          refresh: force,
          staleTime: 60_000,
          complete: (val) => !(pinnedBase && pinnedHead) || val.commitOid === pinnedHead
        }
      )
    },

    async submitRepoReview(owner, repo, number, event, body, signal, draft, explicitHost) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      try {
        if (draft?.comments?.length || draft?.commitId) {
          const node = await resolvePullRequestNode(owner, repo, number, host, signal)
          const trimmedBody = body?.trim() || null
          if (draft.comments?.length) {
            await runGraphqlMutation(
              ADD_REVIEW_WITH_THREADS_MUTATION,
              {
                id: node.id,
                event,
                body: trimmedBody,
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
          } else {
            await runGraphqlMutation(
              ADD_REVIEW_MUTATION,
              {
                id: node.id,
                event,
                body: trimmedBody,
                commitOID: draft.commitId
              },
              host,
              signal
            )
          }
          return
        }
        const flag = event === 'APPROVE' ? '--approve' : event === 'REQUEST_CHANGES' ? '--request-changes' : '--comment'
        const args = ['pr', 'review', String(number), '-R', formatRepoSpec({ host, owner, repo }), flag]
        if (body?.trim()) args.push('--body', body.trim())
        await cli.runGh(args, { host, signal })
      } catch (err) {
        mapAdapterError(err, 'Failed to submit pull request review')
      } finally {
        invalidatePullRequest({ host, owner, repo, number })
      }
    },

    async addRepoComment(owner, repo, number, body, signal, explicitHost) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      try {
        await cli.runGh(
          ['pr', 'comment', String(number), '-R', formatRepoSpec({ host, owner, repo }), '--body', body],
          {
            host,
            signal
          }
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to post pull request comment')
      } finally {
        invalidatePullRequest({ host, owner, repo, number })
      }
    },

    async replyRepoReviewThread(owner, repo, number, threadId, body, signal, explicitHost) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      try {
        await cli.runGh(
          [
            'api',
            '--hostname',
            host,
            'graphql',
            '-f',
            `query=${REPLY_THREAD_MUTATION}`,
            '-f',
            `threadId=${threadId}`,
            '-f',
            `body=${body}`
          ],
          { host, signal }
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to reply to review thread')
      } finally {
        invalidatePullRequest({ host, owner, repo, number })
      }
    },

    async setRepoReviewThreadResolved(threadId, resolved, signal, explicitHost, review) {
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      const mutation = resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION
      try {
        await cli.runGh(
          ['api', '--hostname', host, 'graphql', '-f', `query=${mutation}`, '-f', `threadId=${threadId}`],
          {
            host,
            signal
          }
        )
      } catch (err) {
        mapAdapterError(err, 'Failed to update review thread status')
      } finally {
        invalidatePullRequest(review ?? { host })
      }
    },

    async mergeRepoPullRequest(
      owner,
      repo,
      number,
      method,
      deleteBranch,
      _headRefName,
      signal,
      expectedHeadOid,
      explicitHost,
      bypassBranchProtection
    ) {
      assertValidOwnerRepo(owner, repo)
      if (expectedHeadOid !== undefined) assertValidCommitOid(expectedHeadOid)
      const settings = await getSettings()
      const host = normalizeGitHubHost(explicitHost?.trim() || settings.githubHost)
      const repoSpec = formatRepoSpec({ host, owner, repo })

      let defaultBranch: string | null = null
      let preMergeHead: { readonly headRefName: string; readonly headRefOid: string } | null = null
      if (deleteBranch) {
        try {
          const preRes = await cli.runGh(
            [
              'api',
              '--hostname',
              host,
              'graphql',
              '-f',
              `query=${PR_PRE_MERGE_SNAPSHOT_QUERY}`,
              '-f',
              `owner=${owner}`,
              '-f',
              `name=${repo}`,
              '-F',
              `number=${number}`
            ],
            { host, signal }
          )
          const prePayload = parseGraphqlPayload<{
            readonly repository?: {
              readonly defaultBranchRef?: { readonly name?: string | null } | null
              readonly pullRequest?: PrMergeHeadSnapshot | null
            } | null
          }>(preRes.stdout)
          defaultBranch = prePayload.data?.repository?.defaultBranchRef?.name?.trim() || null
          const prePr = prePayload.data?.repository?.pullRequest
          if (prePr) {
            const candidate = isEligibleSameRepoHeadSnapshot(prePr, {
              expectedState: 'OPEN',
              owner,
              repo,
              defaultBranch
            })
            if (
              candidate &&
              (!expectedHeadOid || candidate.headRefOid.toLowerCase() === expectedHeadOid.toLowerCase())
            ) {
              preMergeHead = candidate
            }
          }
        } catch {
          preMergeHead = null
        }
      }

      const args = ['pr', 'merge', String(number), '-R', repoSpec, `--${method}`]
      if (expectedHeadOid) {
        args.push('--match-head-commit', expectedHeadOid)
      }
      if (bypassBranchProtection) args.push('--admin')
      try {
        await cli.runGh(args, {
          host,
          signal,
          timeoutMs: 45_000
        })
      } catch (err) {
        mapAdapterError(err, 'Failed to merge pull request')
      } finally {
        invalidatePullRequest({ host, owner, repo, number })
      }

      let mergeStatus: MergePullRequestOutput['status'] = 'accepted'
      let branchDeleted: boolean | undefined
      let cleanupWarning: string | undefined

      try {
        const postRes = await cli.runGh(
          [
            'api',
            '--hostname',
            host,
            'graphql',
            '-f',
            `query=${PR_POST_MERGE_STATUS_QUERY}`,
            '-f',
            `owner=${owner}`,
            '-f',
            `name=${repo}`,
            '-F',
            `number=${number}`
          ],
          { host, signal }
        )
        const postPayload = parseGraphqlPayload<{
          readonly repository?: {
            readonly pullRequest?:
              | (PrMergeHeadSnapshot & { readonly autoMergeRequest?: { readonly enabledAt?: string } | null })
              | null
          } | null
        }>(postRes.stdout)
        const postPr = postPayload.data?.repository?.pullRequest
        if (postPr?.state === 'MERGED') {
          mergeStatus = 'merged'
        } else if (postPr?.autoMergeRequest) {
          mergeStatus = 'queued'
        } else if (!postPr) {
          const gqlError = extractGraphqlErrorMessage(postPayload.errors)
          if (gqlError) throw new Error(gqlError)
        }

        if (mergeStatus === 'merged' && deleteBranch && preMergeHead && postPr) {
          branchDeleted = await deleteMergedPrHeadBranch({
            cli,
            owner,
            repo,
            prNumber: number,
            defaultBranch,
            expectedHeadRefOid: preMergeHead.headRefOid,
            expectedHeadRefName: preMergeHead.headRefName,
            prInfo: postPr,
            host,
            signal
          })
        } else if (deleteBranch) {
          branchDeleted = false
        }
      } catch (err) {
        if (deleteBranch) {
          branchDeleted = false
          cleanupWarning = err instanceof Error ? err.message : String(err)
        }
      }

      return {
        ok: true,
        status: mergeStatus,
        ...(branchDeleted !== undefined ? { branchDeleted } : {}),
        ...(cleanupWarning ? { cleanupWarning } : {})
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
        invalidatePullRequest({ host: settings.githubHost, owner, repo, number })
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
        invalidatePullRequest({ host: settings.githubHost, owner, repo, number })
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
        invalidatePullRequest({ ...input, host: settings.githubHost })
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
        invalidatePullRequest({ ...input, host: settings.githubHost })
      }
    },

    async setRepoPullRequestLabel(input, signal) {
      await mutateIssueOrPrLabel(
        invalidatePullRequest,
        input.owner,
        input.repo,
        input.number,
        input.label,
        input.added,
        'Failed to update pull request labels',
        signal
      )
    },

    async listRepoReviewerCandidates(owner, repo, query, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      const q = (query ?? '').replace(/[\r\n]+/g, ' ').trim()
      return readGitHub(
        client,
        { ...resource('reviewers', host, owner, repo), params: q },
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
        },
        { signal, staleTime: 300_000 }
      )
    },

    async listRepoLabelCandidates(owner, repo, signal) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      return readGitHub(
        client,
        resource('labels', host, owner, repo),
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
        },
        { signal, staleTime: 300_000 }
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
        invalidatePullRequest({ host, owner, repo, number })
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
        invalidatePullRequest({ host: settings.githubHost, owner, repo, number })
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
        invalidatePullRequest({ host, owner, repo, number })
      }
    },

    async deleteRepoBranch(owner, repo, headRefName, signal, review) {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      try {
        await deleteRemoteBranchRef(owner, repo, headRefName, settings.githubHost, signal)
      } catch (err) {
        mapAdapterError(err, 'Failed to delete branch')
      } finally {
        invalidatePullRequest(review ?? { host: settings.githubHost, owner, repo, branch: headRefName })
      }
    },

    async editRepoComment(commentId, kind, body, signal, review) {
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
        invalidatePullRequest(review ?? { host: settings.githubHost })
      }
    },

    async setReaction(subjectId, content, add, signal, review) {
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
        invalidatePullRequest(review ?? { host: settings.githubHost })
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
        void invalidate(
          client,
          (key, data) =>
            (key.kind === 'pr' || key.kind === 'inbox') && affectsItem(key, data, 'pr', { host, owner, repo, number })
        )
      }
    },

    async matchLocalWorkspaces(owner, repo, workspacePaths, signal, pinnedHost) {
      assertValidOwnerRepo(owner, repo)
      const vcs = opts.getVcsProvider()
      if (!vcs || workspacePaths.length === 0) return []
      const targetHost = normalizeGitHubHost(pinnedHost ?? (await getSettings()).githubHost)

      const results = await Promise.all(
        workspacePaths.map(async (workspacePath) => {
          const detected = await vcs.detectRepository(workspacePath, { signal }).catch((err) => {
            if (signal?.aborted) throw err
            return null
          })
          if (!detected || detected.remotes.length === 0) return null
          const matched = findMatchingGitHubRemote(detected.remotes, owner, repo, targetHost)
          let sourceRemote: VcsRemoteInfo | null = null
          if (detected.isLinkedWorktree) {
            const source = await vcs.getStatus(detected.root, { signal }).catch((err) => {
              if (signal?.aborted) throw err
              return null
            })
            sourceRemote = source?.fetchSource
              ? (detected.remotes.find((remote) => remote.name === source.fetchSource?.remote) ?? null)
              : null
          }
          const preferred = sourceRemote
            ? (findMatchingGitHubRemote([sourceRemote], owner, repo, targetHost) ?? matched)
            : matched
          return preferred ? { path: workspacePath, remoteName: preferred.name } : null
        })
      )
      return results.filter((item): item is { readonly path: string; readonly remoteName: string } => item !== null)
    },

    async preflightCloneRepo(owner, repo, signal, host) {
      if (signal?.aborted) {
        throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
          outcome: 'not-dispatched'
        })
      }
      assertValidOwnerRepo(owner, repo)
      const reposRoot = resolveReposTargetRoot()
      const targetHost = resolveNormalizedGitHubHost(host ?? (await getSettings()).githubHost)
      const targetDir = resolveRepoTargetDir(reposRoot, targetHost, owner, repo)
      await assertSafeCloneDestination(reposRoot, targetDir)

      const lockKey = normalizeCloneDirKey(targetDir)
      const lockPath = getCloneLockPath(targetDir)
      if (activeCloneDirs.has(lockKey) || (await inspectCloneLockFile(lockPath)) === 'active') {
        throw new PluginError(PluginErrorCode.CONFLICT, `Repository clone for "${targetDir}" is already in progress`, {
          outcome: 'not-dispatched'
        })
      }

      const inspectExistingTarget = async (): Promise<'missing' | 'ready'> => {
        let existingLstat: Awaited<ReturnType<typeof lstat>>
        try {
          existingLstat = await lstat(targetDir)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
          throw err
        }
        if (existingLstat.isSymbolicLink()) {
          throw new PluginError(
            PluginErrorCode.INVALID_ARGUMENT,
            'Refusing to use symlinked path inside repository storage directory',
            { outcome: 'not-dispatched' }
          )
        }
        const existingStat = await stat(targetDir)
        if (!existingStat.isDirectory()) {
          throw new PluginError(PluginErrorCode.CONFLICT, `Target path "${targetDir}" exists and is not a directory`, {
            outcome: 'not-dispatched'
          })
        }
        const vcs = opts.getVcsProvider()
        if (vcs) {
          const detected = await vcs.detectRepository(targetDir, { signal }).catch((err) => {
            if (signal?.aborted) throw err
            return null
          })
          if (!detected) {
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `Target path "${targetDir}" already exists for another repository`,
              { outcome: 'not-dispatched' }
            )
          }
          const [canonicalTarget, canonicalRoot] = await Promise.all([
            canonicalizePath(targetDir),
            canonicalizePath(detected.root)
          ])
          const rootsEqual =
            process.platform === 'win32'
              ? canonicalTarget.toLowerCase() === canonicalRoot.toLowerCase()
              : canonicalTarget === canonicalRoot
          if (!rootsEqual) {
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `Target directory "${targetDir}" already exists inside another Git repository`,
              { outcome: 'not-dispatched' }
            )
          }
          if (findMatchingGitHubRemote(detected.remotes, owner, repo, targetHost)) {
            return 'ready'
          }
        }
        throw new PluginError(
          PluginErrorCode.CONFLICT,
          `Target path "${targetDir}" already exists for another repository`,
          { outcome: 'not-dispatched' }
        )
      }

      try {
        if ((await inspectExistingTarget()) === 'ready') {
          return { status: 'ready', path: targetDir }
        }
        const ghPath = await cli.findGh(signal)
        if (!ghPath) {
          throw new PluginError('GH_NOT_INSTALLED', 'GitHub CLI (gh) is not installed or not found on PATH', {
            outcome: 'not-dispatched'
          })
        }
        return { status: 'clone', targetPath: targetDir }
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
            outcome: 'not-dispatched',
            cause: err
          })
        }
        throw err
      }
    },

    async cloneRepo(owner, repo, signal, options) {
      const targetHost = resolveNormalizedGitHubHost(options?.host ?? (await getSettings()).githubHost)
      const preflight = await this.preflightCloneRepo(owner, repo, signal, targetHost)
      if (preflight.status === 'ready') {
        return { path: preflight.path, reused: true }
      }
      const targetDir = preflight.targetPath
      const reposRoot = resolveReposTargetRoot()
      const isDefaultHost = targetHost === DEFAULT_GITHUB_SETTINGS.githubHost
      const repoSpec = isDefaultHost ? `${owner}/${repo}` : `${targetHost}/${owner}/${repo}`
      const lockKey = normalizeCloneDirKey(targetDir)
      if (activeCloneDirs.has(lockKey)) {
        throw new PluginError(PluginErrorCode.CONFLICT, `Repository clone for "${targetDir}" is already in progress`, {
          outcome: 'not-dispatched'
        })
      }
      activeCloneDirs.add(lockKey)

      const parentDir = path.dirname(targetDir)
      const lockPath = getCloneLockPath(targetDir)
      const progressStream = options?.onProgress ? createCloneProgressStream(options.onProgress) : null
      let releaseLock: (() => Promise<void>) | null = null
      let stagingRoot: string | null = null

      const checkExistingAfterRace = async (): Promise<boolean> => {
        const vcs = opts.getVcsProvider()
        const existingStat = await stat(targetDir).catch(() => null)
        if (!existingStat?.isDirectory() || !vcs) return false
        const detected = await vcs.detectRepository(targetDir, { signal }).catch(() => null)
        if (!detected) return false
        const [canonicalTarget, canonicalRoot] = await Promise.all([
          canonicalizePath(targetDir),
          canonicalizePath(detected.root)
        ])
        const rootsEqual =
          process.platform === 'win32'
            ? canonicalTarget.toLowerCase() === canonicalRoot.toLowerCase()
            : canonicalTarget === canonicalRoot
        return rootsEqual && Boolean(findMatchingGitHubRemote(detected.remotes, owner, repo, targetHost))
      }

      try {
        await assertSafeCloneDestination(reposRoot, targetDir)
        await mkdir(parentDir, { recursive: true })
        await assertSafeCloneDestination(reposRoot, targetDir)

        releaseLock = await acquireCloneLock(lockPath, targetDir)

        const targetExists = await lstat(targetDir).then(
          () => true,
          (err) => ((err as NodeJS.ErrnoException).code === 'ENOENT' ? false : true)
        )
        if (targetExists) {
          if (await checkExistingAfterRace()) {
            return { path: targetDir, reused: true }
          }
          throw new PluginError(
            PluginErrorCode.CONFLICT,
            `Target path "${targetDir}" already exists for another repository`,
            { outcome: 'not-dispatched' }
          )
        }

        stagingRoot = await mkdtemp(path.join(parentDir, '.cherry-clone-'))
        const stagingCheckout = path.join(stagingRoot, 'checkout')

        if (cli.runGhStreaming) {
          await cli.runGhStreaming(['repo', 'clone', repoSpec, stagingCheckout, '--', '--progress'], {
            host: targetHost,
            signal,
            stallTimeoutMs: 90_000,
            timeoutMs: 15 * 60_000,
            onStderrChunk: progressStream ? (chunk) => progressStream.push(chunk) : undefined
          })
        } else {
          await cli.runGh(['repo', 'clone', repoSpec, stagingCheckout], {
            host: targetHost,
            signal,
            timeoutMs: 180_000
          })
        }
        progressStream?.flush()

        if (signal?.aborted) {
          throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
            outcome: 'unknown'
          })
        }

        await assertSafeCloneDestination(reposRoot, targetDir)
        try {
          await renameCheckoutAtomically(stagingCheckout, targetDir)
        } catch (renameError) {
          const code = (renameError as NodeJS.ErrnoException).code
          if (code && RENAME_CONFLICT_CODES.has(code)) {
            if (await checkExistingAfterRace()) {
              return { path: targetDir, reused: true }
            }
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `Target path "${targetDir}" already exists for another repository`,
              { outcome: 'unknown', cause: renameError }
            )
          }
          throw renameError
        }

        return { path: targetDir, reused: false }
      } catch (err) {
        if (err instanceof PluginError) throw err
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
            outcome: 'unknown',
            cause: err
          })
        }
        if (err instanceof CliCommandError && err.timedOut) {
          const sanitized = sanitizeCloneLogLine(err.stderr || err.message)
          throw new PluginError(PluginErrorCode.TIMEOUT, sanitized || `Timed out cloning ${repoSpec}`, {
            outcome: 'unknown',
            cause: err
          })
        }
        mapAdapterError(err, `Failed to clone ${repoSpec}`)
      } finally {
        if (stagingRoot) {
          await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
        }
        if (releaseLock) {
          await releaseLock().catch(() => undefined)
        }
        progressStream?.dispose()
        activeCloneDirs.delete(lockKey)
      }
    },

    async listAccountRepos(input, signal): Promise<AccountRepoList> {
      if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
      const reposRoot = resolveReposTargetRoot()
      const settings = await getSettings()
      if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
      const targetHost = resolveNormalizedGitHubHost(settings.githubHost)
      const limit = Math.min(Math.max(input.limit ?? DEFAULT_ACCOUNT_REPOS_LIMIT, 1), 100)
      const cursor = input.cursor?.trim() || undefined
      const snapshots = previews(targetHost)
      const auth = await cachedReadAuthStatus(targetHost, settings.ghExecutablePath, signal, input.force)
      const login = auth.authenticated ? auth.username?.trim().toLowerCase() : undefined
      const key: Resource = { ...resource('repositories', targetHost), params: [reposRoot, limit, cursor] }
      const persistKey = JSON.stringify([login, reposRoot, limit])

      const formatRepoListResponse = (entry: CachedRepoListEntry, stale: boolean): AccountRepoList => {
        const q = input.query?.trim().toLowerCase() ?? ''
        const filteredItems = (
          q
            ? entry.items.filter(
                (item) =>
                  item.nameWithOwner.toLowerCase().includes(q) || (item.description?.toLowerCase().includes(q) ?? false)
              )
            : entry.items
        ).map((item) => ({
          ...item,
          isCloned: existsSync(path.join(item.localPath, '.git'))
        }))

        return {
          viewerLogin: entry.viewerLogin,
          host: entry.host,
          reposRoot: entry.reposRoot,
          items: filteredItems,
          ...(entry.hasMore ? { hasMore: true } : {}),
          ...(entry.endCursor ? { endCursor: entry.endCursor } : {}),
          ...(stale ? { stale: true } : {})
        }
      }

      if (login && !cursor && !input.force && !client.getQueryData([key])) {
        const preview = snapshots.get(persistKey)
        if (
          isValidPersistedRepoListSnapshot(preview, targetHost, reposRoot) &&
          preview.viewerLogin?.trim().toLowerCase() === login
        )
          return formatRepoListResponse(preview, true)
      }
      const cached = await readGitHub(
        client,
        key,
        async (loadSignal) => {
          try {
            const ghArgs = ['api', 'graphql', '-f', `query=${ACCOUNT_REPOS_QUERY}`, '-F', `limit=${limit}`]
            if (cursor) {
              ghArgs.push('-f', `cursor=${cursor}`)
            }
            const res = await runGhWithRetry(ghArgs, {
              host: targetHost,
              signal: loadSignal,
              timeoutMs: 30_000
            })
            const payload = JSON.parse(res.stdout) as {
              data?: {
                viewer?: {
                  login?: string
                  repositories?: {
                    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null
                    nodes?: Array<{
                      name?: string
                      nameWithOwner?: string
                      description?: string | null
                      isPrivate?: boolean
                      isArchived?: boolean
                      pushedAt?: string | null
                      url?: string
                      owner?: { login?: string; avatarUrl?: string | null } | null
                    }>
                  }
                } | null
              }
            }
            const viewer = payload.data?.viewer
            const viewerLogin = viewer?.login?.trim() || null

            const items: Array<Omit<AccountRepoItem, 'isCloned'>> = []
            for (const node of viewer?.repositories?.nodes ?? []) {
              if (!node) continue
              const owner = node.owner?.login?.trim()
              const repo = node.name?.trim()
              if (!owner || !repo || !isValidRepoSegment(owner) || !isValidRepoSegment(repo)) continue
              const localPath = resolveRepoTargetDir(reposRoot, targetHost, owner, repo)
              items.push({
                owner,
                repo,
                nameWithOwner: node.nameWithOwner?.trim() || `${owner}/${repo}`,
                ownerAvatarUrl: node.owner?.avatarUrl?.trim() || null,
                description: node.description ?? null,
                isPrivate: Boolean(node.isPrivate),
                isArchived: Boolean(node.isArchived),
                defaultBranch: null,
                pushedAt: node.pushedAt ?? null,
                url: node.url ?? '',
                localPath
              })
            }

            const entry: CachedRepoListEntry = {
              viewerLogin,
              host: targetHost,
              reposRoot,
              items,
              hasMore: Boolean(viewer?.repositories?.pageInfo?.hasNextPage),
              endCursor: viewer?.repositories?.pageInfo?.endCursor?.trim() || null
            }

            checkViewer(targetHost, viewerLogin, loadSignal)
            if (!cursor && viewerLogin)
              snapshots.set(JSON.stringify([viewerLogin.toLowerCase(), reposRoot, limit]), entry)
            return entry
          } catch (err) {
            loadSignal.throwIfAborted()
            try {
              mapAdapterError(err, 'Failed to load GitHub repositories')
            } catch (error) {
              if (
                error instanceof PluginError &&
                (error.code === 'GH_UNAUTHENTICATED' || error.code === 'GH_NOT_INSTALLED')
              )
                observeLogin(targetHost, null, loadSignal)
              throw error
            }
          }
        },
        { signal, refresh: input.force, staleTime: REPO_LIST_MEMORY_TTL_MS }
      )
      return formatRepoListResponse(cached, false)
    },

    async listAccountIssues(input, signal, reader): Promise<AccountIssueList> {
      const settings = await getSettings()
      const host = settings.githubHost
      const limit = Math.min(Math.max(input.limit ?? 30, 1), 50)
      const q = buildIssueSearchString(input)
      return readGitHub<AccountIssueList>(
        client,
        { ...resource('issues', host), repository: input.repo?.trim().toLowerCase() || undefined, params: [limit, q] },
        async (loadSignal) => {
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

            const viewerLogin = viewer?.login ?? null
            checkViewer(host, viewerLogin, loadSignal)
            return {
              viewerLogin,
              viewerAvatarUrl: viewer?.avatarUrl ?? null,
              repositories,
              totalCount: payload.data?.issues?.issueCount ?? items.length,
              items
            }
          } catch (err) {
            mapAdapterError(err, 'Failed to load GitHub issues')
          }
        },
        { signal, reader, refresh: input.force }
      )
    },

    async getRepoIssueOverview(owner, repo, number, signal, force, reader): Promise<AccountIssueOverview | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      return readGitHub<AccountIssueOverview | null>(
        client,
        resource('issueOverview', host, owner, repo, number),
        async (loadSignal) => {
          try {
            const res = await runGhWithRetry(
              [
                'api',
                'graphql',
                '-f',
                `query=${ISSUE_OVERVIEW_QUERY}`,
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
                    comments?: {
                      totalCount?: number
                      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
                      nodes?: unknown[]
                    }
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
              comments,
              commentsCount: issue.comments?.totalCount ?? comments.length,
              commentsHasNextPage: Boolean(issue.comments?.pageInfo?.hasNextPage),
              commentsEndCursor: issue.comments?.pageInfo?.endCursor ?? null
            }
          } catch (err) {
            if (isNoPrFoundError(err)) return null
            mapAdapterError(err, `Failed to load issue overview #${number} in ${owner}/${repo}`)
          }
        },
        { signal, reader, refresh: force }
      )
    },

    async getRepoIssueComments(owner, repo, number, opts, signal, reader): Promise<AccountIssueCommentsPage> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 100)
      const after = opts?.after?.trim() || undefined
      return readGitHub<AccountIssueCommentsPage>(
        client,
        { ...resource('issueComments', host, owner, repo, number), params: { after, limit } },
        async (loadSignal) => {
          try {
            const args = [
              'api',
              'graphql',
              '-f',
              `query=${ISSUE_COMMENTS_PAGE_QUERY}`,
              '-f',
              `owner=${owner}`,
              '-f',
              `name=${repo}`,
              '-F',
              `number=${number}`,
              '-F',
              `limit=${limit}`
            ]
            if (after) args.push('-f', `after=${after}`)
            const res = await runGhWithRetry(args, { host, signal: loadSignal, timeoutMs: 30_000 })
            const payload = JSON.parse(res.stdout) as {
              data?: {
                repository?: {
                  issue?: {
                    comments?: {
                      totalCount?: number
                      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
                      nodes?: unknown[]
                    }
                  } | null
                } | null
              }
            }
            const connection = payload.data?.repository?.issue?.comments
            const comments: IssueComment[] = (connection?.nodes ?? []).map((entry, idx) => {
              const c = (entry ?? {}) as {
                id?: string
                body?: string
                createdAt?: string
                url?: string
                author?: { login?: string; avatarUrl?: string | null } | null
              }
              return {
                id: c.id ?? `issue-comment-${after ?? '0'}-${idx}`,
                author: c.author?.login ?? 'ghost',
                authorAvatarUrl: c.author?.avatarUrl ?? null,
                body: c.body ?? '',
                createdAt: c.createdAt ?? '',
                url: c.url
              }
            })
            return {
              comments,
              totalCount: connection?.totalCount ?? comments.length,
              hasNextPage: Boolean(connection?.pageInfo?.hasNextPage),
              endCursor: connection?.pageInfo?.endCursor ?? null
            }
          } catch (err) {
            mapAdapterError(err, `Failed to load comments for issue #${number} in ${owner}/${repo}`)
          }
        },
        { signal, reader, refresh: opts?.force }
      )
    },

    async getRepoIssueDetail(owner, repo, number, signal, force, reader): Promise<AccountIssueDetail | null> {
      assertValidOwnerRepo(owner, repo)
      const settings = await getSettings()
      const host = settings.githubHost
      return readGitHub<AccountIssueDetail | null>(
        client,
        resource('issue', host, owner, repo, number),
        async (loadSignal) => {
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
        },
        { signal, reader, refresh: force }
      )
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
        invalidateIssue({ host: settings.githubHost, owner, repo, number })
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
        invalidateIssue({ host: settings.githubHost, owner, repo, number })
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
        invalidateIssue({ host: settings.githubHost, owner, repo, number })
      }
    },

    async toggleRepoIssueLabel(owner, repo, number, label, added, signal) {
      await mutateIssueOrPrLabel(
        invalidateIssue,
        owner,
        repo,
        number,
        label,
        added,
        'Failed to update issue label',
        signal
      )
    }
  }
}
