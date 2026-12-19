import { GitBranch } from 'lucide-react'
import { useState } from 'react'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceInlineStatusProps } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cherrystudio/ui'

import type { GitRefItem, VcsRpcContract } from '../server/rpcContract'
import { GitRefPickerPopover } from './GitRefPickerPopover'
import { toQualifiedLocalRef } from './groupGitRefs'
import { useWorkspaceBranch } from './useWorkspaceBranch'

interface PendingDirtySwitch {
  readonly targetRef: string
  readonly targetKind: 'local' | 'remote'
  readonly targetBranchName: string
  readonly dirtyCount: number
}

// The plugin host rejects the entire notification when its description exceeds this limit.
const MAX_DESCRIPTION_LENGTH = 4096

function switchErrorDescription(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.length <= MAX_DESCRIPTION_LENGTH) return message
  // Avoid splitting a surrogate pair at the cut.
  const cut = MAX_DESCRIPTION_LENGTH - 1
  const end = message.codePointAt(cut - 1)! > 0xffff ? cut - 1 : cut
  return message.slice(0, end) + '…'
}

/**
 * Shows the active Git branch in the inline empty-session workspace bar and lets the
 * user switch branches safely (prompting when the working tree has uncommitted edits).
 */
export function GitBranchStatusPill(props: AgentWorkspaceInlineStatusProps) {
  return <WorkspaceBranchPill key={props.workspacePath} {...props} />
}

function WorkspaceBranchPill({ workspacePath, isIsolated }: AgentWorkspaceInlineStatusProps) {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const notify = (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
    try {
      windowApi?.notify(input)
    } catch {
      /* ignore when deactivating */
    }
  }
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [branch, setBranch] = useWorkspaceBranch(workspacePath, !isIsolated)
  const [switching, setSwitching] = useState(false)
  const [pendingSwitch, setPendingSwitch] = useState<PendingDirtySwitch | null>(null)

  const performSwitch = async (
    targetRef: string,
    targetKind: 'local' | 'remote',
    targetBranchName: string,
    strategy: 'normal' | 'stash'
  ) => {
    setSwitching(true)
    try {
      const res = await rpc.branch.switch({ workspacePath, targetRef, targetKind, strategy })
      if (res.branch) setBranch(res.branch)
      setPendingSwitch(null)
      notify({
        level: 'success',
        title: t(res.stashed ? 'branch.switch.stashed_success' : 'branch.switch.success', {
          branch: res.branch ?? targetBranchName
        })
      })
    } catch (error) {
      notify({
        level: 'error',
        title: t('branch.switch.failed'),
        description: switchErrorDescription(error)
      })
    } finally {
      setSwitching(false)
    }
  }

  const handleSelectBranch = async (item: GitRefItem) => {
    if (switching) return
    setSwitching(true)
    try {
      const inspected = await rpc.branch.inspectSwitch({
        workspacePath,
        targetRef: item.ref,
        targetKind: item.kind
      })
      if (inspected.isCurrent) {
        setBranch(inspected.targetBranchName)
        return
      }
      if (inspected.checkedOutInWorktree) {
        notify({
          level: 'warn',
          title: t('branch.switch.worktree_conflict', { branch: inspected.targetBranchName })
        })
        return
      }
      if (inspected.dirtyCount > 0) {
        setPendingSwitch({
          targetRef: item.ref,
          targetKind: item.kind,
          targetBranchName: inspected.targetBranchName,
          dirtyCount: inspected.dirtyCount
        })
        return
      }
      await performSwitch(item.ref, item.kind, inspected.targetBranchName, 'normal')
    } catch (error) {
      if (error instanceof PluginError && error.code === PluginErrorCode.CONFLICT) {
        notify({ level: 'error', title: t('branch.switch.failed') })
        return
      }
      notify({
        level: 'error',
        title: t('branch.switch.failed'),
        description: switchErrorDescription(error)
      })
    } finally {
      setSwitching(false)
    }
  }

  // A late detached HEAD can hide the label while a switch still needs confirmation.
  if (!branch && !pendingSwitch) return null

  if (isIsolated) {
    return (
      branch && (
        <span
          data-testid="git-branch-readonly-pill"
          title={branch}
          className="inline-flex h-6.5 max-w-56 items-center gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground">
          <GitBranch className="size-3.5 shrink-0" />
          <span className="truncate">{branch}</span>
        </span>
      )
    )
  }

  return (
    <>
      {branch && (
        <GitRefPickerPopover
          parentPath={workspacePath}
          activeRef={toQualifiedLocalRef(branch)}
          side="top"
          loadInitialBranch={false}
          triggerText={branch}
          triggerTestId="git-branch-switcher-trigger"
          triggerClassName="h-6.5 max-w-56 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-background/70 hover:text-foreground"
          disabled={switching}
          onCurrentBranchChange={setBranch}
          onSelect={(item) => void handleSelectBranch(item)}
        />
      )}
      <Dialog
        open={pendingSwitch !== null}
        onOpenChange={(open) => {
          if (!open && !switching) setPendingSwitch(null)
        }}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('branch.switch.dirty_title')}</DialogTitle>
            {pendingSwitch && (
              <DialogDescription>
                {t('branch.switch.dirty_description', {
                  count: pendingSwitch.dirtyCount,
                  branch: pendingSwitch.targetBranchName
                })}
              </DialogDescription>
            )}
          </DialogHeader>
          <DialogFooter className="flex-wrap gap-2 sm:justify-end">
            <Button type="button" variant="ghost" disabled={switching} onClick={() => setPendingSwitch(null)}>
              {t('branch.switch.cancel')}
            </Button>
            {pendingSwitch && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={switching}
                  data-testid="git-branch-switch-carry"
                  onClick={() =>
                    void performSwitch(
                      pendingSwitch.targetRef,
                      pendingSwitch.targetKind,
                      pendingSwitch.targetBranchName,
                      'normal'
                    )
                  }>
                  {t('branch.switch.action_carry')}
                </Button>
                <Button
                  type="button"
                  disabled={switching}
                  data-testid="git-branch-switch-stash"
                  onClick={() =>
                    void performSwitch(
                      pendingSwitch.targetRef,
                      pendingSwitch.targetKind,
                      pendingSwitch.targetBranchName,
                      'stash'
                    )
                  }>
                  {t('branch.switch.action_stash')}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
