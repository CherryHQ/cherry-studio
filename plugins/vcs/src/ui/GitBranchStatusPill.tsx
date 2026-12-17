import { GitBranch } from 'lucide-react'
import { useEffect, useState } from 'react'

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

interface PendingDirtySwitch {
  readonly targetRef: string
  readonly targetKind: 'local' | 'remote'
  readonly targetBranchName: string
  readonly dirtyCount: number
}

/**
 * Shows the active Git branch in the inline empty-session workspace bar and lets the
 * user switch branches safely (prompting when the working tree has uncommitted edits).
 */
export function GitBranchStatusPill({ workspacePath, isIsolated }: AgentWorkspaceInlineStatusProps) {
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
  const [branch, setBranch] = useState<string | null>(null)
  const [switching, setSwitching] = useState(false)
  const [pendingSwitch, setPendingSwitch] = useState<PendingDirtySwitch | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setBranch(null)
    setPendingSwitch(null)
    rpc.worktree
      .getCurrentBranch({ workspacePath }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setBranch(res.branch)
      })
      .catch(() => {
        if (!controller.signal.aborted) setBranch(null)
      })
    return () => controller.abort()
  }, [rpc, workspacePath])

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
        description: error instanceof Error ? error.message : String(error)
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
      notify({
        level: 'error',
        title: t('branch.switch.failed'),
        description: error instanceof Error ? error.message : String(error)
      })
    } finally {
      setSwitching(false)
    }
  }

  if (!branch) return null

  if (isIsolated) {
    return (
      <span
        data-testid="git-branch-readonly-pill"
        title={branch}
        className="inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground">
        <GitBranch className="size-3.5 shrink-0" />
        <span className="truncate">{branch}</span>
      </span>
    )
  }

  return (
    <>
      <GitRefPickerPopover
        parentPath={workspacePath}
        activeRef={toQualifiedLocalRef(branch)}
        triggerText={branch}
        triggerTestId="git-branch-switcher-trigger"
        side="top"
        triggerClassName="h-7 max-w-56 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
        disabled={switching}
        loadInitialBranch={false}
        onCurrentBranchChange={setBranch}
        onSelect={(item) => void handleSelectBranch(item)}
      />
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
