import { GitBranch, Trash2, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, NormalTooltip } from '@cherrystudio/ui'
import { useOptionalRightPanelActions } from '@renderer/components/chat/panes/Shell'
import {
  COMPOSER_BELOW_SELECTOR_BUTTON_CLASS,
  COMPOSER_TOP_BAR_SHRINK_CLASS
} from '@renderer/components/composer/variants/shared/ComposerControlScaffolding'
import { OpenTargetButton } from '@renderer/components/OpenTarget'
import { cn } from '@renderer/utils/style'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import { useOptionalAgentGitStatus } from '../AgentRightPane'
import { GitBranchSelector } from '../git'
import { WorktreeCleanupDialog } from './WorktreeCleanupDialog'

export interface AgentWorktreeCapsuleProps {
  session: AgentSessionEntity
}

export function AgentWorktreeCapsule({ session }: AgentWorktreeCapsuleProps) {
  const { t } = useTranslation()
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const gitCtx = useOptionalAgentGitStatus()
  const rightPanelActions = useOptionalRightPanelActions()
  const worktree = session.worktree

  if (session.workspace?.type !== 'worktree' || !worktree) {
    return null
  }

  if (worktree.removedAt !== null) {
    return (
      <NormalTooltip content={t('agent.worktree.unavailable_hint', { branch: worktree.branch })} delayDuration={300}>
        <span
          data-testid="agent-worktree-unavailable-capsule"
          className="inline-flex h-7 items-center gap-1.5 rounded-full border border-warning-border bg-warning-subtle px-2.5 text-xs font-medium text-warning-subtle-foreground">
          <TriangleAlert size={13} aria-hidden className="shrink-0" />
          <span className="max-w-36 truncate">{t('agent.worktree.unavailable')}</span>
        </span>
      </NormalTooltip>
    )
  }

  const gitReady = Boolean(gitCtx?.status?.isGitRepo && gitCtx.status.gitAvailable)
  const displayBranch = (gitReady ? gitCtx?.status?.branch : undefined) ?? worktree.branch

  return (
    <div
      className="flex min-w-0 items-center gap-0.5 [-webkit-app-region:no-drag]"
      data-testid="agent-worktree-capsule">
      {gitReady && gitCtx?.status ? (
        <>
          <GitBranchSelector
            workspaceId={session.workspaceId}
            workspaceType="worktree"
            status={gitCtx.status}
            onBranchChanged={() => void gitCtx.refresh()}
            onOpenGitPanel={rightPanelActions ? () => rightPanelActions.requestOpen('git') : undefined}
            triggerClassName={cn(COMPOSER_BELOW_SELECTOR_BUTTON_CLASS, COMPOSER_TOP_BAR_SHRINK_CLASS, 'max-w-44')}
            testId="agent-topbar-git-branch-trigger"
          />
          <OpenTargetButton
            targetPath={session.workspace.path}
            pathKind="directory"
            tooltip={t('agent.worktree.open_copy_tooltip', { branch: displayBranch, path: session.workspace.path })}
          />
        </>
      ) : (
        <OpenTargetButton
          targetPath={session.workspace.path}
          pathKind="directory"
          primaryContent={
            <>
              <GitBranch size={14} aria-hidden className="shrink-0 text-muted-foreground" />
              <span className="max-w-36 truncate">{worktree.branch}</span>
            </>
          }
          primaryClassName={cn(COMPOSER_BELOW_SELECTOR_BUTTON_CLASS, 'gap-1.5')}
          menuClassName={cn(COMPOSER_BELOW_SELECTOR_BUTTON_CLASS, 'px-0 text-muted-foreground')}
          tooltip={t('agent.worktree.open_copy_tooltip', { branch: worktree.branch, path: session.workspace.path })}
        />
      )}
      <NormalTooltip content={t('agent.worktree.cleanup.trigger')} delayDuration={300}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('agent.worktree.cleanup.trigger')}
          className="text-muted-foreground hover:text-destructive"
          onClick={() => setCleanupOpen(true)}>
          <Trash2 size={14} aria-hidden />
        </Button>
      </NormalTooltip>
      <WorktreeCleanupDialog
        open={cleanupOpen}
        workspaceId={session.workspaceId}
        sessionId={session.id}
        branch={displayBranch}
        onOpenChange={setCleanupOpen}
      />
    </div>
  )
}
