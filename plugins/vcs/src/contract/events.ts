export const VCS_TURN_SNAPSHOTS_UPDATED_EVENT = 'vcs.turn-snapshots.updated'
export const VCS_CLONE_PROGRESS_EVENT = 'vcs.repo.clone.progress'

export interface VcsTurnSnapshotsUpdatedPayload {
  readonly sessionId: string
  readonly workspacePath: string
  readonly assistantMessageId: string
}

export interface VcsCloneProgressPayload {
  readonly operationId: string
  readonly statusLine?: string
  readonly percent?: number
  readonly logLines?: readonly string[]
}
