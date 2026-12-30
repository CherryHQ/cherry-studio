import { useCallback, useEffect, useRef, useState } from 'react'

import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type { VcsRefItem } from '@cherrystudio/protocol/domain/version-control'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@renderer/hooks/plugins/pluginScope'
import type { AgentDiffHeaderActionProps } from '@renderer/utils/agentPluginSlots'

import { VcsRefPicker } from './VcsRefPickerPopover'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function VcsDiffHeaderActions({ scope, scopeDescriptor, refresh }: AgentDiffHeaderActionProps) {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const rpc = usePluginRpcClient<VersionControlContract>()
  const workspacePath = scope.workspacePath
  const targetFromScope = scopeDescriptor.comparisonRef
  const [confirmedTarget, setConfirmedTarget] = useState(targetFromScope)
  const confirmedTargetRef = useRef(targetFromScope)
  const saveSeqRef = useRef(0)
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve())
  const latestScopeRef = useRef({ workspacePath, sessionId: scope.sessionId })
  latestScopeRef.current = { workspacePath, sessionId: scope.sessionId }

  useEffect(() => {
    if (!targetFromScope) return
    confirmedTargetRef.current = targetFromScope
    setConfirmedTarget(targetFromScope)
  }, [targetFromScope])

  const notify = useCallback(
    (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
      try {
        windowApi?.notify(input)
      } catch {
        /* ignore when deactivating */
      }
    },
    [windowApi]
  )

  const handleSelectTargetRef = useCallback(
    (item: VcsRefItem) => {
      if (!workspacePath) return
      const nextRef = item.ref
      if (!scope.sessionId) {
        confirmedTargetRef.current = { value: nextRef, label: item.name }
        setConfirmedTarget(confirmedTargetRef.current)
        refresh()
        return
      }
      const seq = ++saveSeqRef.current
      const targetWorkspace = workspacePath
      const targetSessionId = scope.sessionId
      const prevTarget = confirmedTargetRef.current

      const run = saveQueueRef.current
        .catch(() => {})
        .then(async () => {
          if (saveSeqRef.current !== seq) return
          const res = await rpc.changes.setTargetBranch({
            workspacePath: targetWorkspace,
            sessionId: targetSessionId,
            targetBranch: nextRef
          })
          if (
            latestScopeRef.current.workspacePath !== targetWorkspace ||
            latestScopeRef.current.sessionId !== targetSessionId
          ) {
            return
          }
          confirmedTargetRef.current = { value: res.branch, label: res.label }
          if (saveSeqRef.current === seq) {
            setConfirmedTarget(confirmedTargetRef.current)
          }
        })
        .catch((err) => {
          if (
            latestScopeRef.current.workspacePath !== targetWorkspace ||
            latestScopeRef.current.sessionId !== targetSessionId
          ) {
            return
          }
          if (saveSeqRef.current === seq) {
            const rollbackTarget = confirmedTargetRef.current ?? prevTarget
            confirmedTargetRef.current = rollbackTarget
            setConfirmedTarget(rollbackTarget)
            notify({ level: 'error', title: t('changes.scope.select_base'), description: errorMessage(err) })
          }
        })
      saveQueueRef.current = run
    },
    [notify, refresh, rpc, scope.sessionId, t, workspacePath]
  )

  if (!workspacePath || scopeDescriptor.kind !== 'comparison' || !targetFromScope) return null

  const { value: activeRef, label } = confirmedTarget ?? targetFromScope
  return (
    <div className="flex min-w-0 items-center text-xs text-muted-foreground">
      <VcsRefPicker.Root parentPath={workspacePath} activeRef={activeRef} onSelect={handleSelectTargetRef}>
        <VcsRefPicker.Trigger
          text={label}
          testId="vcs-diff-base-ref-picker"
          className="h-7 max-w-44 gap-1 rounded-md px-1.5 font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        />
        <VcsRefPicker.Content>
          <VcsRefPicker.List>
            {(row) => (
              <VcsRefPicker.BranchRow
                row={row}
                trailing={
                  <VcsRefPicker.RemoteMenu
                    alternatives={row.local ? row.remotes : row.remotes.slice(1)}
                    activeRef={activeRef}
                  />
                }
              />
            )}
          </VcsRefPicker.List>
        </VcsRefPicker.Content>
      </VcsRefPicker.Root>
    </div>
  )
}

export const VcsDiffScopeAdornment = VcsDiffHeaderActions
