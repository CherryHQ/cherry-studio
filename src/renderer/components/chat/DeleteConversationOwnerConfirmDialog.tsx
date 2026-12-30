import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, ConfirmDialog, ControlRow, Label } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { BoundTaskDeleteOption } from '@renderer/components/ScheduledTask/BoundConversationDelete'
import { useMinimalModePreference } from '@renderer/hooks/useMinimalMode'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { formatErrorMessage } from '@renderer/utils/error'
import { BUILTIN_AGENT_ROLE, type BuiltinAgentRole } from '@shared/ai/builtinAgent'
import type { AgentWorkspaceEnvironmentEntity } from '@shared/data/api/schemas/agentWorkspaceEnvironments'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

import {
  getReleasableWorkspaceEnvironmentId,
  useWorkspaceEnvironmentRelease,
  WorkspaceEnvironmentReleaseSection
} from './WorkspaceEnvironmentReleaseSection'

export interface DeleteConversationOwnerConfirmDialogProps {
  type: 'agent' | 'assistant'
  open: boolean
  pending: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (deleteChildren: boolean) => void | Promise<void>
  mode?: 'archive' | 'permanent'
  name?: string
  /** Cherry Support gets an extra line: unlike Cherry Assistant, the marketplace cannot add it back. */
  builtinRole?: BuiltinAgentRole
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
  name,
  builtinRole
}: DeleteConversationOwnerConfirmDialogProps) {
  const { t } = useTranslation()
  const checkboxId = useId()
  const minimal = useMinimalModePreference()
  const [archiveRelatedTopics, setArchiveRelatedTopics] = usePreference('assistant.archive.related_topics')
  const [deleteChildren, setDeleteChildren] = useState(false)
  const { runConfirm, handleOpenChange } = useDeletionConfirmGuard(open, pending, onOpenChange, () =>
    setDeleteChildren(false)
  )
  const permanent = mode === 'permanent'
  const displayName = name?.trim() || t('common.unnamed')
  // Minimal mode has no separate entry for managing sessions without an agent.
  const requireRelatedSessions = minimal && type === 'agent' && !permanent
  const shouldDeleteChildren =
    type === 'assistant' && !permanent ? archiveRelatedTopics : requireRelatedSessions || deleteChildren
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
          {builtinRole === BUILTIN_AGENT_ROLE.SUPPORT && (
            <p className="text-sm text-muted-foreground">
              {t(
                permanent
                  ? 'conversation_owner.delete_permanently.support_not_in_marketplace'
                  : 'conversation_owner.archive.support_not_in_marketplace'
              )}
            </p>
          )}
          <ControlRow
            as="div"
            control={
              <Checkbox
                id={checkboxId}
                checked={shouldDeleteChildren}
                disabled={pending || requireRelatedSessions}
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
            }>
            <Label htmlFor={checkboxId}>{checkboxLabel}</Label>
          </ControlRow>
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
  /** Plugin-provisioned workspace environment bound to the session, if any. */
  environment?: Pick<AgentWorkspaceEnvironmentEntity, 'id' | 'path' | 'releasedAt'> | null
  sessionId?: string
  /** The scheduled tasks bound to this conversation; the dialog offers to delete them too. */
  boundTaskNames?: readonly string[]
  name: string
  open: boolean
  pending: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (deleteBoundTask: boolean) => void | Promise<void>
}

export function PermanentConversationDeleteDialog({
  target,
  workspace,
  environment,
  sessionId,
  boundTaskNames = [],
  name,
  open,
  pending,
  onOpenChange,
  onConfirm
}: PermanentConversationDeleteDialogProps) {
  const { t } = useTranslation()
  const [deleteBoundTask, setDeleteBoundTask] = useState(false)
  const { runConfirm, handleOpenChange } = useDeletionConfirmGuard(open, pending, onOpenChange, () =>
    setDeleteBoundTask(false)
  )
  const displayName = name.trim() || t('common.unnamed')
  const releasableEnvironmentId = target === 'session' ? getReleasableWorkspaceEnvironmentId(environment) : null
  const environmentRelease = useWorkspaceEnvironmentRelease(releasableEnvironmentId, sessionId, open)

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
          {target === 'session' && workspace?.type === 'user' && !releasableEnvironmentId && (
            <p className="break-all text-muted-foreground">
              {t('conversation.delete_permanently.user_workspace', { path: workspace.path })}
            </p>
          )}
          {target === 'session' && environment && releasableEnvironmentId && (
            <WorkspaceEnvironmentReleaseSection path={environment.path} state={environmentRelease} disabled={pending} />
          )}
          <p className="text-muted-foreground">{t('conversation.delete_permanently.attachments')}</p>
          {boundTaskNames.length > 0 && (
            <BoundTaskDeleteOption
              taskNames={boundTaskNames}
              checked={deleteBoundTask}
              disabled={pending}
              onCheckedChange={setDeleteBoundTask}
            />
          )}
        </div>
      }
      confirmText={t('common.delete_permanently')}
      cancelText={t('common.cancel')}
      destructive
      cancelDisabled={pending}
      confirmLoading={pending}
      confirmDisabled={pending || environmentRelease.loading}
      onOpenChange={handleOpenChange}
      onConfirm={() =>
        runConfirm(async () => {
          await onConfirm(boundTaskNames.length > 0 && deleteBoundTask)
          await environmentRelease.release()
        })
      }
    />
  )
}

export interface DeleteConversationOwnerPopupParams {
  type: 'agent' | 'assistant'
  builtinRole?: BuiltinAgentRole
  action: (deleteChildren: boolean) => void | Promise<void>
}

function PopupContainer({
  open,
  resolve,
  type,
  builtinRole,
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
      builtinRole={builtinRole}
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
      environment?: PermanentConversationDeleteDialogProps['environment']
      sessionId?: string
      boundTaskNames?: readonly string[]
      name: string
      action: (deleteBoundTask: boolean) => void | Promise<void>
    }
  | {
      kind: 'owner'
      type: 'agent' | 'assistant'
      builtinRole?: BuiltinAgentRole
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
        environment={props.environment}
        sessionId={props.sessionId}
        boundTaskNames={props.boundTaskNames}
        name={props.name}
        open={open}
        pending={pending}
        onOpenChange={handleOpenChange}
        onConfirm={(deleteBoundTask) => runAction(async () => props.action(deleteBoundTask))}
      />
    )
  }

  return (
    <DeleteConversationOwnerConfirmDialog
      mode="permanent"
      type={props.type}
      builtinRole={props.builtinRole}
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
