import type { CallOptions } from '../../shared'

export interface CodeHostingRemoteRef {
  readonly providerId: string
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly remoteName: string
}

/**
 * UI-safe auth status discriminated union. Raw credentials/tokens are strictly
 * excluded from this DTO so they never cross into Renderer state or logs.
 */
export type CodeHostingAuthStatus =
  | { readonly status: 'unauthenticated'; readonly host: string; readonly ghCliAvailable: boolean }
  | {
      readonly status: 'authenticated'
      readonly host: string
      readonly source: 'gh-cli' | 'oauth-device' | 'pat'
      readonly login: string
      readonly avatarUrl?: string
      readonly scopes?: readonly string[]
    }
  | { readonly status: 'error'; readonly host: string; readonly message: string }

export interface DeviceAuthSession {
  readonly host: string
  readonly userCode: string
  readonly verificationUri: string
  readonly expiresIn: number
  readonly interval: number
  readonly deviceCodeId: string
}

export type DeviceAuthPollResult =
  | { readonly status: 'pending'; readonly interval: number }
  | { readonly status: 'authorized'; readonly auth: Extract<CodeHostingAuthStatus, { status: 'authenticated' }> }
  | { readonly status: 'expired' | 'denied' | 'cancelled'; readonly message?: string }

export interface PullRequestRef {
  readonly remote: CodeHostingRemoteRef
  readonly number: number
}

export type PullRequestMergeability = 'mergeable' | 'conflicting' | 'blocked' | 'unknown'

export interface PullRequestSummary {
  readonly ref: PullRequestRef
  readonly title: string
  readonly url: string
  readonly state: 'open' | 'closed' | 'merged'
  readonly draft: boolean
  readonly headBranch: string
  readonly baseBranch: string
  readonly authorLogin: string
  readonly updatedAt: string
}

export interface PullRequestDetail extends PullRequestSummary {
  readonly body: string
  readonly mergeability: PullRequestMergeability
  readonly mergeabilityReason?: string
  readonly additions: number
  readonly deletions: number
  readonly changedFiles: number
  readonly reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'
}

export interface CiCheckItem {
  readonly id: string
  readonly name: string
  readonly status: 'queued' | 'in-progress' | 'completed'
  readonly conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed-out' | 'action-required'
  readonly url?: string
  readonly jobId?: string
}

export interface ReviewComment {
  readonly id: string
  readonly authorLogin: string
  readonly body: string
  readonly createdAt: string
  readonly path?: string
  readonly line?: number
}

export interface ReviewThread {
  readonly id: string
  readonly path: string
  readonly line?: number
  readonly isResolved: boolean
  readonly isOutdated: boolean
  readonly comments: readonly ReviewComment[]
}

export type PullRequestTimelineItem =
  | {
      readonly kind: 'commit'
      readonly id: string
      readonly sha: string
      readonly message: string
      readonly createdAt: string
    }
  | {
      readonly kind: 'comment'
      readonly id: string
      readonly authorLogin: string
      readonly body: string
      readonly createdAt: string
    }
  | {
      readonly kind: 'review'
      readonly id: string
      readonly authorLogin: string
      readonly state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED'
      readonly body?: string
      readonly createdAt: string
    }
  | {
      readonly kind: 'status'
      readonly id: string
      readonly event: string
      readonly actorLogin?: string
      readonly createdAt: string
    }

export interface CreatePullRequestInput {
  readonly title: string
  readonly body: string
  readonly headBranch: string
  readonly baseBranch: string
  readonly draft?: boolean
}

export interface SubmitReviewInput {
  readonly event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
  readonly body?: string
}

export interface MergePullRequestInput {
  readonly method: 'merge' | 'squash' | 'rebase'
  readonly commitTitle?: string
  readonly commitMessage?: string
}

export interface CodeHostingProvider {
  readonly id: string
  readonly label: string
  matchRemote(remoteUrl: string, remoteName?: string): CodeHostingRemoteRef | null
  getAuthStatus(host: string, opts?: CallOptions): Promise<CodeHostingAuthStatus>
  startDeviceAuth(host: string, opts?: CallOptions): Promise<DeviceAuthSession>
  pollDeviceAuth(deviceCodeId: string, opts?: CallOptions): Promise<DeviceAuthPollResult>
  signInWithToken(host: string, token: string, opts?: CallOptions): Promise<CodeHostingAuthStatus>
  signOut(host: string, opts?: CallOptions): Promise<void>
  findPullRequestForBranch(
    remote: CodeHostingRemoteRef,
    headBranch: string,
    baseBranch?: string,
    opts?: CallOptions
  ): Promise<PullRequestSummary | null>
  getPullRequest(ref: PullRequestRef, opts?: CallOptions): Promise<PullRequestDetail>
  createPullRequest(
    remote: CodeHostingRemoteRef,
    input: CreatePullRequestInput,
    opts?: CallOptions
  ): Promise<PullRequestDetail>
  listChecks(ref: PullRequestRef, opts?: CallOptions): Promise<readonly CiCheckItem[]>
  getCheckLog(ref: PullRequestRef, checkId: string, maxBytes?: number, opts?: CallOptions): Promise<string>
  listReviewThreads(ref: PullRequestRef, opts?: CallOptions): Promise<readonly ReviewThread[]>
  submitReview(ref: PullRequestRef, input: SubmitReviewInput, opts?: CallOptions): Promise<void>
  replyToReviewThread(ref: PullRequestRef, threadId: string, body: string, opts?: CallOptions): Promise<void>
  resolveReviewThread(ref: PullRequestRef, threadId: string, resolved: boolean, opts?: CallOptions): Promise<void>
  listTimeline(ref: PullRequestRef, opts?: CallOptions): Promise<readonly PullRequestTimelineItem[]>
  mergePullRequest(ref: PullRequestRef, input: MergePullRequestInput, opts?: CallOptions): Promise<void>
}

declare module '..' {
  interface ServerProviderMap {
    'code-hosting': CodeHostingProvider
  }
}
