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

export type OverviewGitMode = 'conflicts' | 'dirty' | 'ahead' | 'open_pr' | 'create_pr' | 'default_clean'

export interface OverviewGitActionButton {
  readonly kind: GitActionKind
  readonly labelKey: string
  readonly count?: number
  readonly disabled: boolean
  readonly variant: 'default' | 'outline'
}

export interface OverviewGitActionsModel {
  readonly visible: boolean
  readonly mode: OverviewGitMode
  readonly canPull: boolean
  readonly showPushSync: boolean
  readonly canPushSync: boolean
  readonly primaryAction: OverviewGitActionButton | null
  readonly secondaryAction: OverviewGitActionButton | null
}

/** Computes a flat, single-layer Overview action model from the current branch status. */
export function computeOverviewGitActions(status: WorkspaceGitHubStatus | null): OverviewGitActionsModel {
  if (!status || !status.isGitRepo || !status.isGitHubRepo) {
    return {
      visible: false,
      mode: 'default_clean',
      canPull: false,
      showPushSync: false,
      canPushSync: false,
      primaryAction: null,
      secondaryAction: null
    }
  }

  const canPull = Boolean(status.hasUpstream && !status.hasConflicts)
  const showPushSync = status.ahead > 0
  const canPushSync = Boolean(status.ahead > 0 && !status.hasConflicts)
  const hasOpenPr = status.pr?.state === 'OPEN'

  if (status.hasConflicts) {
    return {
      visible: true,
      mode: 'conflicts',
      canPull,
      showPushSync,
      canPushSync,
      primaryAction: null,
      secondaryAction: null
    }
  }

  if (status.dirtyCount > 0) {
    return {
      visible: true,
      mode: 'dirty',
      canPull,
      showPushSync,
      canPushSync,
      secondaryAction: {
        kind: 'commit',
        labelKey: 'header.quick.commit',
        count: status.dirtyCount,
        disabled: false,
        variant: 'outline'
      },
      primaryAction: {
        kind: 'commit_push',
        labelKey: 'header.menu.commit_push',
        disabled: false,
        variant: 'default'
      }
    }
  }

  if (status.ahead > 0 || !status.hasUpstream) {
    const secondaryAction: OverviewGitActionButton | null = hasOpenPr
      ? {
          kind: 'view_pr',
          labelKey: 'header.quick.view_pr',
          disabled: false,
          variant: 'outline'
        }
      : !status.isDefaultBranch || status.ahead > 0
        ? {
            kind: 'create_pr',
            labelKey: 'header.quick.create_pr',
            disabled: false,
            variant: 'outline'
          }
        : null

    return {
      visible: true,
      mode: 'ahead',
      canPull,
      showPushSync,
      canPushSync,
      primaryAction: {
        kind: 'push',
        labelKey: status.hasUpstream ? 'header.quick.push' : 'header.quick.publish_branch',
        count: status.ahead > 0 ? status.ahead : undefined,
        disabled: false,
        variant: 'default'
      },
      secondaryAction
    }
  }

  if (hasOpenPr) {
    return {
      visible: true,
      mode: 'open_pr',
      canPull,
      showPushSync: false,
      canPushSync: false,
      primaryAction: {
        kind: 'view_pr',
        labelKey: 'header.menu.view_pr_number',
        disabled: false,
        variant: 'outline'
      },
      secondaryAction: null
    }
  }

  if (!status.isDefaultBranch) {
    return {
      visible: true,
      mode: 'create_pr',
      canPull,
      showPushSync: false,
      canPushSync: false,
      primaryAction: {
        kind: 'create_pr',
        labelKey: 'header.quick.create_pr',
        disabled: false,
        variant: 'default'
      },
      secondaryAction: null
    }
  }

  return {
    visible: true,
    mode: 'default_clean',
    canPull,
    showPushSync: false,
    canPushSync: false,
    primaryAction: {
      kind: 'view_pr',
      labelKey: 'header.menu.view_pr',
      disabled: false,
      variant: 'outline'
    },
    secondaryAction: null
  }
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
