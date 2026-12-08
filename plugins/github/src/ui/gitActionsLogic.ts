import type { PullRequestCheck, PullRequestReviewThread, WorkspaceGitHubStatus } from '../server/rpcContract'

export type GitActionKind = 'commit' | 'push' | 'commit_push' | 'create_pr' | 'pull' | 'view_pr'

export interface GitQuickAction {
  readonly kind: GitActionKind
  readonly labelKey: string
  readonly disabled: boolean
  readonly warnDefaultBranch: boolean
}

export interface GitMenuActionItem {
  readonly id: 'commit' | 'commit_push' | 'create_pr' | 'pull' | 'view_pr'
  readonly labelKey: string
  readonly disabled: boolean
  readonly warnDefaultBranch: boolean
}

export interface GitActionMenuModel {
  readonly visible: boolean
  readonly quickAction: GitQuickAction | null
  readonly menuItems: readonly GitMenuActionItem[]
}

export function needsDefaultBranchConfirmation(status: WorkspaceGitHubStatus, kind: GitActionKind): boolean {
  if (!status.isDefaultBranch) return false
  return kind === 'commit' || kind === 'push' || kind === 'commit_push' || kind === 'create_pr'
}

export function computeGitActionMenu(status: WorkspaceGitHubStatus | null): GitActionMenuModel {
  if (!status || !status.isGitRepo || !status.isGitHubRepo) {
    return { visible: false, quickAction: null, menuItems: [] }
  }

  let quickAction: GitQuickAction
  if (status.dirtyCount > 0) {
    quickAction = {
      kind: 'commit',
      labelKey: 'header.quick.commit',
      disabled: status.hasConflicts,
      warnDefaultBranch: status.isDefaultBranch
    }
  } else if (status.ahead > 0) {
    quickAction = {
      kind: 'push',
      labelKey: 'header.quick.push',
      disabled: status.hasConflicts,
      warnDefaultBranch: status.isDefaultBranch
    }
  } else if (status.behind > 0) {
    quickAction = {
      kind: 'pull',
      labelKey: 'header.quick.pull',
      disabled: false,
      warnDefaultBranch: false
    }
  } else if (status.pr?.state === 'OPEN') {
    quickAction = {
      kind: 'view_pr',
      labelKey: 'header.quick.view_pr',
      disabled: false,
      warnDefaultBranch: false
    }
  } else if (!status.isDefaultBranch) {
    quickAction = {
      kind: 'create_pr',
      labelKey: 'header.quick.create_pr',
      disabled: status.hasConflicts,
      warnDefaultBranch: false
    }
  } else {
    quickAction = {
      kind: 'commit',
      labelKey: 'header.quick.commit',
      disabled: true,
      warnDefaultBranch: false
    }
  }

  const canCommitOrPush = status.dirtyCount > 0 || status.ahead > 0 || !status.hasUpstream
  const hasOpenPr = status.pr?.state === 'OPEN'
  const menuItems: GitMenuActionItem[] = [
    {
      id: 'commit',
      labelKey: 'header.menu.commit',
      disabled: status.hasConflicts || status.dirtyCount === 0,
      warnDefaultBranch: status.isDefaultBranch
    },
    {
      id: 'commit_push',
      labelKey: 'header.menu.commit_push',
      disabled: status.hasConflicts || (status.dirtyCount === 0 && status.ahead === 0 && status.hasUpstream),
      warnDefaultBranch: status.isDefaultBranch
    },
    {
      id: 'create_pr',
      labelKey: 'header.menu.create_pr',
      disabled: status.hasConflicts || hasOpenPr || (!canCommitOrPush && status.isDefaultBranch),
      warnDefaultBranch: status.isDefaultBranch
    },
    {
      id: 'pull',
      labelKey: 'header.menu.pull',
      disabled: !status.hasUpstream,
      warnDefaultBranch: false
    },
    {
      id: 'view_pr',
      labelKey: 'header.menu.view_pr',
      disabled: false,
      warnDefaultBranch: false
    }
  ]

  return {
    visible: true,
    quickAction,
    menuItems
  }
}

export function buildAutofixPrompt(input: {
  readonly prNumber: number
  readonly prTitle: string
  readonly check: PullRequestCheck
  readonly logExcerpt?: string
}): string {
  const lines = [
    `CI check \`${input.check.name}\` failed on PR #${input.prNumber} (${input.prTitle}).`,
    input.check.detailsUrl ? `Check URL: ${input.check.detailsUrl}` : null,
    input.logExcerpt?.trim() ? `Failure log excerpt:\n\`\`\`\n${input.logExcerpt.trim()}\n\`\`\`` : null,
    'Please inspect the failure, fix the root cause in this branch, and verify the fix with tests/checks.'
  ].filter((line): line is string => Boolean(line))
  return lines.join('\n\n')
}

export function buildReviewAddressPrompt(input: {
  readonly prNumber: number
  readonly prTitle: string
  readonly thread: PullRequestReviewThread
}): string {
  const location = input.thread.line ? `${input.thread.path}:${input.thread.line}` : input.thread.path
  const commentText = input.thread.comments.map((comment) => `- @${comment.author}: ${comment.body}`).join('\n')
  const parts = [
    `Please address the review comment thread on \`${location}\` for PR #${input.prNumber} (${input.prTitle}).`,
    commentText ? `Review comments:\n${commentText}` : null,
    'Inspect the referenced code, implement the appropriate fix or clean response, and verify your changes.'
  ].filter((part): part is string => Boolean(part))
  return parts.join('\n\n')
}
