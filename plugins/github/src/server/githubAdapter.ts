import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { VcsProvider } from '@cherrystudio/plugin-vcs/contract'

import { CliBinaryUnavailableError, CliCommandError, type GhCliRunner } from './cli'
import type {
  GhAuthStatus,
  PrMergeMethod,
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

export interface GitHubAdapter {
  getAuthStatus(signal?: AbortSignal): Promise<GhAuthStatus>
  getWorkspaceStatus(workspacePath: string, signal?: AbortSignal): Promise<WorkspaceGitHubStatus>
  getPullRequestDetail(workspacePath: string, number?: number, signal?: AbortSignal): Promise<PullRequestDetail | null>
  getCheckLog(
    workspacePath: string,
    runId: string,
    opts?: { readonly jobId?: string; readonly jobName?: string },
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
  readonly defaultBranch: string | null | undefined
  readonly host: string
  readonly cwd: string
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
    return {
      id: `${name}:${idx}`,
      name,
      status: (item.status ?? item.state ?? 'UNKNOWN').toUpperCase(),
      conclusion: item.conclusion ?? item.state ?? null,
      normalizedState: normalizeCheckState(item),
      detailsUrl,
      runId: extractRunId(detailsUrl),
      ...(jobId ? { jobId } : {}),
      workflowName: item.workflowName ?? null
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

function mapAdapterError(error: unknown, fallbackMessage: string): never {
  if (error instanceof PluginError) throw error
  if (error instanceof CliBinaryUnavailableError) {
    throw new PluginError(error.code, error.message, { outcome: 'response-received', cause: error })
  }
  if (error instanceof CliCommandError) {
    const combined = `${error.stderr}\n${error.stdout}`.trim()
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
  throw new PluginError(PluginErrorCode.INTERNAL, error instanceof Error ? error.message : fallbackMessage, {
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
          author?: { login?: string } | null
        }
        if (!c?.id) return null
        return {
          id: c.id,
          author: c.author?.login ?? 'ghost',
          body: c.body ?? '',
          createdAt: c.createdAt ?? '',
          diffHunk: c.diffHunk || undefined,
          url: c.url || undefined
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)

    threads.push({
      id: node.id,
      path: node.path,
      line: typeof node.line === 'number' && node.line > 0 ? node.line : null,
      startLine: typeof node.startLine === 'number' && node.startLine > 0 ? node.startLine : null,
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
  }
): GitHubAdapter {
  const authCache = new Map<string, CacheSlot<GhAuthStatus>>()
  const workspaceStatusCache = new Map<string, CacheSlot<WorkspaceGitHubStatus>>()

  const invalidateCaches = (): void => {
    authCache.clear()
    workspaceStatusCache.clear()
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

  async function detectRepoContext(workspacePath: string, configuredHost: string, signal?: AbortSignal) {
    const vcs = opts.getVcsProvider()
    if (!vcs) return null

    const callOpts = { signal }
    const repository = await vcs.detectRepository(workspacePath, callOpts).catch(() => null)
    if (!repository) return null

    // Prefer origin remote if present, otherwise inspect all remotes returned by VcsProvider.
    const origin = repository.remotes.find((r) => r.name === 'origin')
    let remote: GitHubRemoteInfo | null = origin ? parseGitHubRemoteUrl(origin.url, configuredHost) : null
    if (!remote) {
      for (const candidateRemote of repository.remotes) {
        if (candidateRemote.name === 'origin') continue
        const parsed = parseGitHubRemoteUrl(candidateRemote.url, configuredHost)
        if (parsed) {
          remote = parsed
          break
        }
      }
    }

    const [status, targetBranch] = await Promise.all([
      vcs.getStatus(repository.root, callOpts),
      vcs.resolveTargetBranch(repository.root, callOpts)
    ])
    const branch = status.head.kind === 'branch' ? status.head.name : null

    return {
      vcs,
      root: repository.root,
      remote,
      branch,
      defaultBranch: targetBranch,
      isDefaultBranch: Boolean(branch && (branch === targetBranch || branch === 'main' || branch === 'master')),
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

  function cachedReadAuthStatus(host: string, signal?: AbortSignal): Promise<GhAuthStatus> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
    const key = normalizeGitHubHost(host) || host
    const existing = authCache.get(key)
    const now = Date.now()
    if (existing?.value && now < existing.expiresAt) {
      return Promise.resolve(existing.value)
    }
    if (existing?.inFlight) {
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
    signal?: AbortSignal
  ): Promise<WorkspaceGitHubStatus> {
    const repo = await detectRepoContext(workspacePath, configuredHost, signal)
    if (!repo) {
      return {
        isGitRepo: false,
        isGitHubRepo: false,
        branch: null,
        defaultBranch: null,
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

    const host = repo.remote.host
    const auth = await cachedReadAuthStatus(host, signal)

    let pr: PullRequestSummary | null = null
    if (auth.installed && auth.authenticated && repo.branch) {
      try {
        const prRes = await cli.runGh(
          [
            'pr',
            'view',
            repo.branch,
            '-R',
            formatRepoSpec(repo.remote),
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
        pr = {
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
      } catch (err) {
        if (!isNoPrFoundError(err)) {
          // Do not crash workspace status polling if PR lookup fails transiently.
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
    async getAuthStatus(signal) {
      const settings = await getSettings()
      return cachedReadAuthStatus(settings.githubHost, signal)
    },

    async getWorkspaceStatus(workspacePath, signal) {
      if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
      const settings = await getSettings()
      const key = `${workspacePath}\0${settings.githubHost}`
      const existing = workspaceStatusCache.get(key)
      if (existing?.value && Date.now() < existing.expiresAt) {
        return existing.value
      }
      if (existing?.inFlight) {
        return withAbortSignal(existing.inFlight, signal)
      }
      const pending = computeWorkspaceStatus(workspacePath, settings.githubHost)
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

      const reviews: PullRequestReview[] = Array.isArray(raw.reviews)
        ? raw.reviews.map((item, idx) => {
            const r = item as {
              id?: string
              author?: { login?: string } | null
              state?: string
              body?: string
              submittedAt?: string
            }
            return {
              id: r.id ?? `review-${idx}`,
              author: r.author?.login ?? 'ghost',
              state: r.state ?? 'COMMENTED',
              body: r.body ?? '',
              submittedAt: r.submittedAt
            }
          })
        : []

      const comments: PullRequestComment[] = Array.isArray(raw.comments)
        ? raw.comments.map((item, idx) => {
            const c = item as {
              id?: string
              author?: { login?: string } | null
              body?: string
              createdAt?: string
              url?: string
            }
            return {
              id: c.id ?? `comment-${idx}`,
              author: c.author?.login ?? 'ghost',
              body: c.body ?? '',
              createdAt: c.createdAt ?? '',
              url: c.url
            }
          })
        : []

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
      const repo = await detectRepoContext(workspacePath, settings.githubHost, signal)
      const host = repo?.remote?.host ?? settings.githubHost
      const cwd = repo?.root ?? workspacePath
      const runViewBase = ['run', 'view', runId, ...(repo?.remote ? ['-R', formatRepoSpec(repo.remote)] : [])]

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

      let inLinkedWorktree = false
      if (deleteBranch) {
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
    }
  }
}
