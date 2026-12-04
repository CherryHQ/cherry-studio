const GITHUB_REFRESH_EVENT = 'cherry:plugin-github:refresh'

export interface SelectedGitHubPr {
  readonly workspacePath: string
  readonly number: number
}

let selectedPr: SelectedGitHubPr | null = null
const selectedPrListeners = new Set<(next: SelectedGitHubPr | null) => void>()

export function setSelectedGitHubPr(next: SelectedGitHubPr | null): void {
  selectedPr = next
  for (const listener of selectedPrListeners) listener(next)
}

export function getSelectedGitHubPr(workspacePath: string | null | undefined): number | null {
  if (!workspacePath || !selectedPr || selectedPr.workspacePath !== workspacePath) return null
  return selectedPr.number
}

export function subscribeSelectedGitHubPr(
  workspacePath: string | null | undefined,
  onChange: (prNumber: number | null) => void
): () => void {
  if (!workspacePath) return () => {}
  const listener = (next: SelectedGitHubPr | null) => {
    onChange(next && next.workspacePath === workspacePath ? next.number : null)
  }
  selectedPrListeners.add(listener)
  return () => {
    selectedPrListeners.delete(listener)
  }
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
