export const GITHUB_CLONE_PROGRESS_EVENT = 'github.repo.clone.progress'

export interface GitHubCloneProgressPayload {
  readonly operationId: string
  readonly statusLine?: string
  readonly percent?: number
  readonly logLines?: readonly string[]
}
