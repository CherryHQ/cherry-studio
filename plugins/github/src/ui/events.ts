const workspaceRefreshListeners = new Set<(workspacePath: string) => void>()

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
