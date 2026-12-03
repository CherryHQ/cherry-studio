import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, ConfirmDialog, Label } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { ipcApi } from '@renderer/ipc'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { formatErrorMessage } from '@renderer/utils/error'
import type { AgentWorkspaceEntity, AgentWorkspaceWorktreeEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { GitWorktreeRemovalInspection } from '@shared/ipc/schemas/gitWorktree'

export interface PermanentDeleteConversationOptions {
  removeWorktree?: boolean
  forceRemoveWorktree?: boolean
  deleteWorktreeBranch?: boolean
}

export interface DeleteConversationOwnerConfirmDialogProps {
  type: 'agent' | 'assistant'
  open: boolean
  pending: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (deleteChildren: boolean) => void | Promise<void>
  mode?: 'archive' | 'permanent'
  name?: string
}

// A resolved confirm must be allowed to close. Dismissal and a second submit stay
// blocked while that confirm is in flight, before `pending` re-renders.
function useDeletionConfirmGuard(
  open: boolean,
  pending: boolean,
  onOpenChange: (open: boolean) => void,
  onReset?: () => void
) {
  const submittingRef = useRef(false)
  const confirmedCloseRef = useRef(false)

  const runConfirm = async (action: () => void | Promise<void>): Promise<false | void> => {
    if (submittingRef.current || pending) return false
    submittingRef.current = true
    try {
      await action()
      confirmedCloseRef.current = true
    } catch {
      // ConfirmDialog keeps itself open when confirm returns false, so a later
      // Cancel or Escape must still reach onOpenChange.
      submittingRef.current = false
      return false
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (!next && !confirmedCloseRef.current && (pending || submittingRef.current)) return

    if (!next || !open) onReset?.()
    if (!next) {
      submittingRef.current = false
      confirmedCloseRef.current = false
    }
    onOpenChange(next)
  }

  return { runConfirm, handleOpenChange }
}

export function DeleteConversationOwnerConfirmDialog({
  type,
  open,
  pending,
  onOpenChange,
  onConfirm,
  mode = 'archive',
  name
}: DeleteConversationOwnerConfirmDialogProps) {
  const { t } = useTranslation()
  const checkboxId = useId()
  const [archiveRelatedTopics, setArchiveRelatedTopics] = usePreference('assistant.archive.related_topics')
  const [deleteChildren, setDeleteChildren] = useState(false)
  const { runConfirm, handleOpenChange } = useDeletionConfirmGuard(open, pending, onOpenChange, () =>
    setDeleteChildren(false)
  )
  const permanent = mode === 'permanent'
  const displayName = name?.trim() || t('common.unnamed')
  // Permanent cascades stay unchecked and unsaved. Only assistant archive
  // reuses the remembered related-topics choice.
  const shouldDeleteChildren = type === 'assistant' && !permanent ? archiveRelatedTopics : deleteChildren
  const checkboxLabel = t(
    permanent
      ? type === 'agent'
        ? 'conversation_owner.delete_permanently.related_sessions'
        : 'conversation_owner.delete_permanently.related_topics'
      : type === 'agent'
        ? 'conversation_owner.archive.related_sessions'
        : 'conversation_owner.archive.related_topics'
  )
  const childrenHint = permanent
    ? t(
        type === 'agent'
          ? shouldDeleteChildren
            ? 'conversation_owner.delete_permanently.sessions_deleted'
            : 'conversation_owner.delete_permanently.sessions_kept'
          : shouldDeleteChildren
            ? 'conversation_owner.delete_permanently.topics_deleted'
            : 'conversation_owner.delete_permanently.topics_kept'
      )
    : null

  return (
    <ConfirmDialog
      open={open}
      title={
        permanent
          ? t(
              type === 'agent'
                ? 'conversation_owner.delete_permanently.agent_title'
                : 'conversation_owner.delete_permanently.assistant_title',
              { name: displayName }
            )
          : t('common.archive')
      }
      description={
        permanent
          ? t(
              type === 'agent'
                ? 'conversation_owner.delete_permanently.agent_scope'
                : 'conversation_owner.delete_permanently.assistant_scope'
            )
          : undefined
      }
      confirmText={permanent ? t('common.delete_permanently') : t('common.archive')}
      cancelText={t('common.cancel')}
      destructive={permanent}
      cancelDisabled={pending}
      confirmLoading={pending}
      confirmDisabled={pending}
      onOpenChange={handleOpenChange}
      onConfirm={() => runConfirm(() => onConfirm(shouldDeleteChildren))}
      content={
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Checkbox
              id={checkboxId}
              checked={shouldDeleteChildren}
              disabled={pending}
              onCheckedChange={(checked) => {
                const next = checked === true
                if (type === 'agent' || permanent) {
                  setDeleteChildren(next)
                  return
                }
                void setArchiveRelatedTopics(next).catch((error) => {
                  toast.error({ title: t('common.error'), description: formatErrorMessage(error) })
                })
              }}
            />
            <Label htmlFor={checkboxId}>{checkboxLabel}</Label>
          </div>
          {childrenHint && <p className="pl-6 text-muted-foreground text-xs">{childrenHint}</p>}
        </div>
      }
    />
  )
}

export interface PermanentConversationDeleteDialogProps {
  target: 'topic' | 'session'
  /** Session workspace; a system workspace folder is removed from disk with its session. */
  workspace?: Pick<AgentWorkspaceEntity, 'type' | 'path'>
  worktree?: AgentWorkspaceWorktreeEntity
  name: string
  open: boolean
  pending: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (options?: PermanentDeleteConversationOptions) => void | Promise<void>
}

export function PermanentConversationDeleteDialog({
  target,
  workspace,
  worktree,
  name,
  open,
  pending,
  onOpenChange,
  onConfirm
}: PermanentConversationDeleteDialogProps) {
  const { t } = useTranslation()
  const worktreeCheckboxId = useId()
  const branchCheckboxId = useId()
  const [inspectingWorktree, setInspectingWorktree] = useState(false)
  const [worktreeInspection, setWorktreeInspection] = useState<GitWorktreeRemovalInspection | null>(null)
  const [removeWorktree, setRemoveWorktree] = useState(false)
  const [deleteBranch, setDeleteBranch] = useState(false)
  const [sessionDeleteBehavior] = usePreference('agent.git.worktree.session_delete_behavior')
  const [autoCleanDeleteBranch] = usePreference('agent.git.worktree.auto_clean_delete_branch')
  const keepWorktree = sessionDeleteBehavior === 'keep'

  const shouldInspectWorktree = Boolean(
    open &&
    target === 'session' &&
    workspace?.type === 'worktree' &&
    worktree &&
    worktree.removedAt === null &&
    !keepWorktree
  )

  useEffect(() => {
    if (!shouldInspectWorktree || !worktree) {
      setInspectingWorktree(false)
      setWorktreeInspection(null)
      setRemoveWorktree(false)
      setDeleteBranch(false)
      return
    }

    let cancelled = false
    setInspectingWorktree(true)
    void ipcApi
      .request('git.worktree.inspect_removal', { workspaceId: worktree.workspaceId })
      .then((res) => {
        if (cancelled) return
        setWorktreeInspection(res)
        setRemoveWorktree(res.canRemoveWithoutForce && res.isPushedOrMerged)
        setDeleteBranch(res.defaultDeleteBranch)
      })
      .catch(() => {
        if (cancelled) return
        setWorktreeInspection(null)
        setRemoveWorktree(false)
        setDeleteBranch(false)
      })
      .finally(() => {
        if (!cancelled) setInspectingWorktree(false)
      })

    return () => {
      cancelled = true
    }
  }, [shouldInspectWorktree, worktree])

  const { runConfirm, handleOpenChange } = useDeletionConfirmGuard(open, pending, onOpenChange)
  const displayName = name.trim() || t('common.unnamed')
  const worktreeBlocked = Boolean(
    worktreeInspection && (!worktreeInspection.containedInManagedRoot || worktreeInspection.activeSessionIds.length > 0)
  )
  // "Clean" never forces: a copy holding unsaved or unpushed work falls back to the explicit choice.
  const autoRemoveWorktree = Boolean(
    sessionDeleteBehavior === 'clean' &&
    worktreeInspection &&
    !worktreeBlocked &&
    worktreeInspection.canRemoveWithoutForce &&
    worktreeInspection.isPushedOrMerged
  )

  return (
    <ConfirmDialog
      open={open}
      title={t('conversation.delete_permanently.title', { name: displayName })}
      description={t(
        target === 'session'
          ? 'conversation.delete_permanently.session_scope'
          : 'conversation.delete_permanently.topic_scope'
      )}
      content={
        <div className="space-y-2 text-xs">
          {target === 'session' && workspace?.type === 'system' && (
            <p className="text-destructive">{t('conversation.delete_permanently.system_workspace')}</p>
          )}
          {target === 'session' && workspace?.type === 'user' && (
            <p className="break-all text-muted-foreground">
              {t('conversation.delete_permanently.user_workspace', { path: workspace.path })}
            </p>
          )}
          {target === 'session' && workspace?.type === 'worktree' && worktree && (
            <div className="space-y-1.5 rounded border border-border-subtle bg-background-subtle p-2.5">
              {worktree.removedAt !== null ? (
                <p className="text-muted-foreground">
                  {t('agent.worktree.delete_session.already_removed', { branch: worktree.branch })}
                </p>
              ) : keepWorktree ? (
                <p className="text-muted-foreground">
                  {t('agent.worktree.delete_session.kept', { branch: worktree.branch })}
                </p>
              ) : inspectingWorktree ? (
                <p className="text-muted-foreground">{t('common.loading')}</p>
              ) : autoRemoveWorktree ? (
                <p className="text-muted-foreground">
                  {t('agent.worktree.delete_session.auto_removed', { branch: worktree.branch })}
                </p>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={worktreeCheckboxId}
                      size="sm"
                      checked={removeWorktree}
                      disabled={pending || worktreeBlocked || !worktreeInspection}
                      onCheckedChange={(checked) => setRemoveWorktree(checked === true)}
                    />
                    <Label htmlFor={worktreeCheckboxId} className="cursor-pointer text-xs font-normal">
                      {t('agent.worktree.delete_session.also_remove', { branch: worktree.branch })}
                    </Label>
                  </div>
                  {worktreeInspection && !worktreeInspection.isClean && (
                    <p className="pl-6 text-warning-subtle-foreground">
                      {t('agent.worktree.cleanup.dirty_warning', {
                        dirtyCount: worktreeInspection.dirtyCount,
                        untrackedCount: worktreeInspection.untrackedCount
                      })}
                    </p>
                  )}
                  {worktreeInspection && worktreeInspection.unpushedCount > 0 && (
                    <p className="pl-6 text-warning-subtle-foreground">
                      {t('agent.worktree.cleanup.unpushed_warning', { count: worktreeInspection.unpushedCount })}
                    </p>
                  )}
                  {removeWorktree && worktreeInspection && (
                    <div className="flex items-center gap-2 pl-6">
                      <Checkbox
                        id={branchCheckboxId}
                        size="sm"
                        checked={deleteBranch}
                        disabled={pending}
                        onCheckedChange={(checked) => setDeleteBranch(checked === true)}
                      />
                      <Label htmlFor={branchCheckboxId} className="cursor-pointer text-xs font-normal">
                        {t('agent.worktree.cleanup.delete_branch', { branch: worktree.branch })}
                      </Label>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          <p className="text-muted-foreground">{t('conversation.delete_permanently.attachments')}</p>
        </div>
      }
      confirmText={t('common.delete_permanently')}
      cancelText={t('common.cancel')}
      destructive
      cancelDisabled={pending}
      confirmLoading={pending}
      confirmDisabled={pending || inspectingWorktree}
      onOpenChange={handleOpenChange}
      onConfirm={() =>
        runConfirm(() =>
          onConfirm(
            autoRemoveWorktree
              ? {
                  removeWorktree: true,
                  forceRemoveWorktree: false,
                  deleteWorktreeBranch: Boolean(autoCleanDeleteBranch && worktree?.branchCreatedByCherry)
                }
              : workspace?.type === 'worktree' && worktree?.removedAt === null && !keepWorktree && removeWorktree
                ? {
                    removeWorktree: true,
                    forceRemoveWorktree: worktreeInspection ? !worktreeInspection.canRemoveWithoutForce : false,
                    deleteWorktreeBranch: deleteBranch
                  }
                : undefined
          )
        )
      }
    />
  )
}

export interface DeleteConversationOwnerPopupParams {
  type: 'agent' | 'assistant'
  action: (deleteChildren: boolean) => void | Promise<void>
}

function PopupContainer({
  open,
  resolve,
  type,
  action
}: DeleteConversationOwnerPopupParams & PopupInjectedProps<boolean>) {
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)

  const handleOpenChange = (next: boolean) => {
    if (!next && !pending) {
      resolve(false)
    }
  }

  const handleConfirm = async (deleteChildren: boolean) => {
    setPending(true)
    try {
      await action(deleteChildren)
    } catch (error) {
      toast.error({ title: t('common.error'), description: formatErrorMessage(error) })
      setPending(false)
      throw error
    }
    resolve(true)
  }

  return (
    <DeleteConversationOwnerConfirmDialog
      type={type}
      open={open}
      pending={pending}
      onOpenChange={handleOpenChange}
      onConfirm={handleConfirm}
    />
  )
}

export const deleteConversationOwnerPopup = createPopup<DeleteConversationOwnerPopupParams, boolean>(PopupContainer, {
  dismissResult: false
})

export type PermanentDeletePopupParams =
  | {
      kind: 'conversation'
      target: 'topic' | 'session'
      workspace?: Pick<AgentWorkspaceEntity, 'type' | 'path'>
      worktree?: AgentWorkspaceWorktreeEntity
      name: string
      action: (options?: PermanentDeleteConversationOptions) => void | Promise<void>
    }
  | {
      kind: 'owner'
      type: 'agent' | 'assistant'
      name: string
      action: (deleteChildren: boolean) => void | Promise<void>
    }

function PermanentDeletePopupContainer(props: PermanentDeletePopupParams & PopupInjectedProps<boolean>) {
  const { t } = useTranslation()
  const { open, resolve } = props
  const [pending, setPending] = useState(false)
  const submittingRef = useRef(false)

  const handleOpenChange = (next: boolean) => {
    if (!next && !pending && !submittingRef.current) {
      resolve(false)
    }
  }

  const runAction = async (action: () => Promise<void>) => {
    if (submittingRef.current) {
      throw new Error('Permanent delete confirmation is already submitting')
    }
    submittingRef.current = true
    setPending(true)
    try {
      await action()
    } catch (error) {
      toast.error({ title: t('common.error'), description: formatErrorMessage(error) })
      submittingRef.current = false
      setPending(false)
      throw error
    }
    resolve(true)
  }

  if (props.kind === 'conversation') {
    return (
      <PermanentConversationDeleteDialog
        target={props.target}
        workspace={props.workspace}
        worktree={props.worktree}
        name={props.name}
        open={open}
        pending={pending}
        onOpenChange={handleOpenChange}
        onConfirm={(options) => runAction(async () => props.action(options))}
      />
    )
  }

  return (
    <DeleteConversationOwnerConfirmDialog
      mode="permanent"
      type={props.type}
      name={props.name}
      open={open}
      pending={pending}
      onOpenChange={handleOpenChange}
      onConfirm={(deleteChildren) => runAction(async () => props.action(deleteChildren))}
    />
  )
}

export const permanentDeletePopup = createPopup<PermanentDeletePopupParams, boolean>(PermanentDeletePopupContainer, {
  dismissResult: false
})
