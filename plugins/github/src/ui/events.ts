import type { WorkspaceGitHubStatus } from '../server/rpcContract'

const GITHUB_REFRESH_EVENT = 'cherry:plugin-github:refresh'

export interface SelectedGitHubPr {
  readonly workspacePath?: string
  readonly owner?: string
  readonly repo?: string
  readonly number: number
}

export type ResolvedRightPanelPrTarget =
  | { readonly mode: 'repo'; readonly owner: string; readonly repo: string; readonly number: number }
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

export function resolveSelectedPrRepoScope(
  selected: SelectedGitHubPr | null,
  status: WorkspaceGitHubStatus | null
): ResolvedRightPanelPrTarget | null {
  if (selected?.owner && selected?.repo) {
    return { mode: 'repo', owner: selected.owner, repo: selected.repo, number: selected.number }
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
  if (selected.owner && selected.repo && status.owner && status.repo) {
    return (
      selected.owner.toLowerCase() !== status.owner.toLowerCase() ||
      selected.repo.toLowerCase() !== status.repo.toLowerCase()
    )
  }
  return false
}

export function dispatchGitHubWorkspaceRefresh(workspacePath: string): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<{ workspacePath: string }>(GITHUB_REFRESH_EVENT, { detail: { workspacePath } }))
}

export function subscribeGitHubWorkspaceRefresh(
  workspacePath: string | null | undefined,
  onRefresh: () => void
): () => void {
  if (typeof window === 'undefined' || !workspacePath) return () => {}
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ workspacePath?: string }>).detail
    if (!detail?.workspacePath || detail.workspacePath === workspacePath) {
      onRefresh()
    }
  }
  window.addEventListener(GITHUB_REFRESH_EVENT, handler)
  return () => window.removeEventListener(GITHUB_REFRESH_EVENT, handler)
}
