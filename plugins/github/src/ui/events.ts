import { useCallback, useRef } from 'react'

import { usePluginEvent } from '@cherrystudio/plugin-sdk/ui'
import { vcsTargetBranchChangedEvent, type VcsTargetBranchChangedPayload } from '@cherrystudio/plugin-vcs-git/contract'

import type { WorkspaceGitHubStatus } from '../server/rpcContract'

const workspaceRefreshListeners = new Set<(workspacePath: string) => void>()

export interface SelectedGitHubPr {
  readonly workspacePath?: string
  readonly host?: string
  readonly owner?: string
  readonly repo?: string
  readonly number: number
}

export interface SessionBoundPrRef {
  readonly host?: string
  readonly owner: string
  readonly repo: string
  readonly number: number
}

export type ResolvedRightPanelPrTarget =
  | {
      readonly mode: 'repo'
      readonly host?: string
      readonly owner: string
      readonly repo: string
      readonly number: number
    }
  | { readonly mode: 'workspace'; readonly number: number }

let selectedPr: SelectedGitHubPr | null = null
const selectedPrListeners = new Set<(next: SelectedGitHubPr | null) => void>()

function matchesSelectedPrWorkspace(
  selected: SelectedGitHubPr | null,
  workspacePath: string | null | undefined
): boolean {
  if (!selected) return false
  if (selected.workspacePath) {
    return selected.workspacePath === workspacePath
  }
  return !workspacePath
}

export function setSelectedGitHubPr(next: SelectedGitHubPr | null): void {
  selectedPr = next
  for (const listener of selectedPrListeners) listener(next)
}

export function getSelectedGitHubPr(workspacePath: string | null | undefined): SelectedGitHubPr | null {
  return matchesSelectedPrWorkspace(selectedPr, workspacePath) ? selectedPr : null
}

export function subscribeSelectedGitHubPr(
  workspacePath: string | null | undefined,
  onChange: (pr: SelectedGitHubPr | null) => void
): () => void {
  const listener = (next: SelectedGitHubPr | null) => {
    onChange(matchesSelectedPrWorkspace(next, workspacePath) ? next : null)
  }
  selectedPrListeners.add(listener)
  return () => {
    selectedPrListeners.delete(listener)
  }
}

export function parseSessionPrBindingKey(prKey: string): SessionBoundPrRef | null {
  const sep = prKey.lastIndexOf('\0')
  const identityPart = sep >= 0 ? prKey.slice(0, sep) : ''
  const repoPart = sep >= 0 ? prKey.slice(sep + 1) : prKey
  const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(repoPart)
  if (!match) return null
  const num = Number(match[3])
  if (!Number.isSafeInteger(num) || num <= 0) return null
  const hostSep = identityPart.indexOf('::')
  const rawHost = hostSep > 0 ? identityPart.slice(0, hostSep).trim().toLowerCase() : ''
  return {
    ...(rawHost ? { host: rawHost } : {}),
    owner: match[1],
    repo: match[2],
    number: num
  }
}

export function getSessionBoundPrs(
  sessionsByPr: Readonly<Record<string, readonly string[]>>,
  sessionId: string | null | undefined
): SessionBoundPrRef[] {
  if (!sessionId) return []
  const refs: SessionBoundPrRef[] = []
  for (const [prKey, sessionIds] of Object.entries(sessionsByPr)) {
    if (!sessionIds.includes(sessionId)) continue
    const parsed = parseSessionPrBindingKey(prKey)
    if (parsed) refs.push(parsed)
  }
  return refs
}

export function resolveSelectedPrRepoScope(
  selected: SelectedGitHubPr | null,
  status: WorkspaceGitHubStatus | null
): ResolvedRightPanelPrTarget | null {
  if (selected?.owner && selected?.repo) {
    return {
      mode: 'repo',
      ...(selected.host ? { host: selected.host } : {}),
      owner: selected.owner,
      repo: selected.repo,
      number: selected.number
    }
  }
  if (status?.isGitHubRepo && status.ghInstalled && status.ghAuthenticated) {
    const number = selected?.number ?? status.pr?.number ?? null
    if (number !== null) {
      return { mode: 'workspace', number }
    }
  }
  return null
}

export function isSelectedPrDifferentFromWorkspacePr(
  selected: SelectedGitHubPr | null,
  status: WorkspaceGitHubStatus | null
): boolean {
  if (!selected || !status?.pr) return false
  if (selected.number !== status.pr.number) return true
  if (selected.host && status.host && selected.host.toLowerCase() !== status.host.toLowerCase()) {
    return true
  }
  if (selected.owner && selected.repo && status.owner && status.repo) {
    return (
      selected.owner.toLowerCase() !== status.owner.toLowerCase() ||
      selected.repo.toLowerCase() !== status.repo.toLowerCase()
    )
  }
  return false
}

export function useVcsTargetBranchChanged(
  workspacePath: string | null | undefined,
  sessionId: string | null | undefined,
  onChanged: (payload: VcsTargetBranchChangedPayload) => void
): void {
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged
  const handleEvent = useCallback(
    (payload: VcsTargetBranchChangedPayload) => {
      if (!workspacePath || !payload || payload.workspacePath !== workspacePath) return
      if (sessionId && payload.sessionId && payload.sessionId !== sessionId) return
      onChangedRef.current(payload)
    },
    [sessionId, workspacePath]
  )
  usePluginEvent(vcsTargetBranchChangedEvent, handleEvent)
}

export function dispatchGitHubWorkspaceRefresh(workspacePath: string): void {
  for (const listener of [...workspaceRefreshListeners]) {
    listener(workspacePath)
  }
}

export function subscribeGitHubWorkspaceRefresh(
  workspacePath: string | null | undefined,
  onRefresh: () => void
): () => void {
  if (!workspacePath) return () => {}
  const handler = (changedPath: string) => {
    if (!changedPath || changedPath === workspacePath) {
      onRefresh()
    }
  }
  workspaceRefreshListeners.add(handler)
  return () => {
    workspaceRefreshListeners.delete(handler)
  }
}
