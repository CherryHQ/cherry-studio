import { GitBranch } from 'lucide-react'
import { useState } from 'react'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type { VcsRefItem, VcsSwitchPlan } from '@cherrystudio/protocol/domain/version-control'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cherrystudio/ui'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@renderer/hooks/plugins/pluginScope'
import type { AgentWorkspaceInlineStatusProps } from '@renderer/utils/agentPluginSlots'

import { useWorkspaceBranch } from './useWorkspaceBranch'
import type { ChangeEvent } from './vcsChangesEvents'
import { VcsRefPicker } from './VcsRefPickerPopover'

type PendingDirtySwitch = Extract<VcsSwitchPlan, { action: 'confirm' }> & {
  targetRef: string
  targetKind: VcsRefItem['kind']
}

/**
 * Shows the active branch in the inline empty-session workspace bar and lets the
 * user switch branches safely (prompting when the working tree has uncommitted edits).
 */
type Props = AgentWorkspaceInlineStatusProps & { changeEvent?: ChangeEvent }

export function VcsBranchStatusPill(props: Props) {
  return <WorkspaceBranchPill key={props.workspacePath} {...props} />
}

function WorkspaceBranchPill({ workspacePath, isIsolated, changeEvent }: Props) {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const notify = (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
    try {
      windowApi?.notify(input)
    } catch {
      /* ignore when deactivating */
    }
  }
  const rpc = usePluginRpcClient<VersionControlContract>()
  const [branch, setBranch] = useWorkspaceBranch(workspacePath, !isIsolated, changeEvent)
  const [switching, setSwitching] = useState(false)
  const [pendingSwitch, setPendingSwitch] = useState<PendingDirtySwitch | null>(null)

  const performSwitch = async (
    targetRef: string,
    targetKind: 'local' | 'remote',
    targetBranchName: string,
    strategy: string
  ) => {
    setSwitching(true)
    try {
      const res = await rpc.branch.switch({ workspacePath, targetRef, targetKind, strategy })
      if (res.branch) setBranch(res.branch)
      setPendingSwitch(null)
      notify({
        level: 'success',
        title: t(res.labelKey, {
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

  const handleSelectBranch = async (item: VcsRefItem) => {
    if (switching) return
    setSwitching(true)
    try {
      const inspected = await rpc.branch.inspectSwitch({
        workspacePath,
        targetRef: item.ref,
        targetKind: item.kind
      })
      if (inspected.action === 'current') {
        setBranch(inspected.targetBranchName)
        return
      }
      if (inspected.action === 'blocked') {
        notify({
          level: 'warn',
          title: t(inspected.reasonKey, { branch: inspected.targetBranchName })
        })
        return
      }
      if (inspected.action === 'confirm') {
        setPendingSwitch({
          targetRef: item.ref,
          targetKind: item.kind,
          ...inspected
        })
        return
      }
      await performSwitch(item.ref, item.kind, inspected.targetBranchName, inspected.strategy)
    } catch (error) {
      if (error instanceof PluginError && error.code === PluginErrorCode.CONFLICT) {
        notify({ level: 'error', title: t('branch.switch.failed') })
        return
      }
      notify({
        level: 'error',
        title: t('branch.switch.failed'),
        description: error instanceof Error ? error.message : String(error)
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
          data-testid="vcs-branch-readonly-pill"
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
        <VcsRefPicker.Root
          parentPath={workspacePath}
          disabled={switching}
          onCurrentBranchChange={setBranch}
          onSelect={(item) => void handleSelectBranch(item)}>
          <VcsRefPicker.Trigger
            text={branch}
            testId="vcs-branch-switcher-trigger"
            className="h-6.5 max-w-56 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-background/70 hover:text-foreground"
          />
          <VcsRefPicker.Content side="top">
            <VcsRefPicker.List />
          </VcsRefPicker.Content>
        </VcsRefPicker.Root>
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
            {pendingSwitch?.choices.map((choice, index) => (
              <Button
                key={choice.value}
                type="button"
                variant={index === pendingSwitch.choices.length - 1 ? undefined : 'outline'}
                disabled={switching}
                onClick={() =>
                  void performSwitch(
                    pendingSwitch.targetRef,
                    pendingSwitch.targetKind,
                    pendingSwitch.targetBranchName,
                    choice.value
                  )
                }>
                {t(choice.labelKey)}
              </Button>
            ))}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
