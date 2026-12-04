const GITHUB_REFRESH_EVENT = 'cherry:plugin-github:refresh'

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
