import { Check, ChevronDown } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { usePluginEvent, usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
import type { AgentDiffHeaderActionProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@cherrystudio/ui'

import { VCS_TURN_SNAPSHOTS_UPDATED_EVENT, type VcsTurnSnapshotsUpdatedPayload } from '../events'
import type { GitRefItem, VcsRpcContract } from '../server/rpcContract'
import { type BranchOption, GitRefPicker, useGitRefPicker } from './GitRefPickerPopover'
import { formatRefDisplayName } from './groupGitRefs'
import { notifyVcsChangesUpdated } from './vcsChangesEvents'
import { parseVcsTargetScopeId } from './vcsDiffScopeIds'

function CompareRemoteMenu({ row, activeRef }: { readonly row: BranchOption; readonly activeRef?: string }) {
  const { t } = usePluginTranslation()
  const { actions } = useGitRefPicker()
  const alternatives = row.local ? row.remotes : row.remotes.slice(1)
  if (alternatives.length === 0) return null
  const selectedRemote = alternatives.find((remote) => remote.ref === activeRef)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="mr-1 h-6 shrink-0 px-1 text-xs text-muted-foreground"
          onClick={(e) => e.stopPropagation()}>
          {selectedRemote && <Check className="size-3" />}
          <span className="max-w-28 truncate">{selectedRemote?.name ?? t('worktree.ref.remote')}</span>
          <ChevronDown className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {alternatives.map((remote) => (
          <DropdownMenuItem key={remote.ref} onSelect={() => actions.selectItem(remote)}>
            {remote.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function VcsDiffHeaderActions({ scope, scopeDescriptor, refresh }: AgentDiffHeaderActionProps) {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const workspacePath = scope.workspacePath
  const targetFromScope = parseVcsTargetScopeId(scopeDescriptor.id)
  const [confirmedTarget, setConfirmedTarget] = useState<string | null>(targetFromScope)
  const confirmedTargetRef = useRef<string | null>(targetFromScope)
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

  const handleTurnSnapshotsUpdated = useCallback(
    (payload: VcsTurnSnapshotsUpdatedPayload, eventScope?: Readonly<Record<string, string>>) => {
      const eventSessionId = eventScope?.sessionId ?? payload.sessionId
      if (scope.sessionId && eventSessionId !== scope.sessionId) return
      if (!scope.sessionId && workspacePath && payload.workspacePath !== workspacePath) return
      if (workspacePath && payload.workspacePath && payload.workspacePath !== workspacePath) return
      refresh()
    },
    [refresh, scope.sessionId, workspacePath]
  )
  usePluginEvent<VcsTurnSnapshotsUpdatedPayload>(VCS_TURN_SNAPSHOTS_UPDATED_EVENT, handleTurnSnapshotsUpdated)

  const handleSelectTargetRef = useCallback(
    (item: GitRefItem) => {
      if (!workspacePath) return
      const nextRef = item.ref
      if (!scope.sessionId) {
        confirmedTargetRef.current = nextRef
        setConfirmedTarget(nextRef)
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
          confirmedTargetRef.current = res.branch
          if (saveSeqRef.current === seq) {
            setConfirmedTarget(res.branch)
            notifyVcsChangesUpdated(targetWorkspace)
            refresh()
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

  const activeRef = confirmedTarget ?? targetFromScope
  return (
    <div className="flex min-w-0 items-center gap-0.5 text-xs text-muted-foreground">
      <span className="shrink-0 text-[11px]">{t('changes.compare_prefix')}</span>
      <GitRefPicker.Root parentPath={workspacePath} activeRef={activeRef} onSelect={handleSelectTargetRef}>
        <GitRefPicker.Trigger
          text={formatRefDisplayName(activeRef)}
          testId="vcs-diff-base-ref-picker"
          className="h-7 max-w-44 gap-1 rounded-md px-1.5 font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        />
        <GitRefPicker.Content>
          <GitRefPicker.List>
            {(row) => (
              <GitRefPicker.BranchRow row={row} trailing={<CompareRemoteMenu row={row} activeRef={activeRef} />} />
            )}
          </GitRefPicker.List>
        </GitRefPicker.Content>
      </GitRefPicker.Root>
    </div>
  )
}
