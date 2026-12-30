export const versionControlEvents = {
  changes: 'vcs.changes.updated',
  turn: 'vcs.turn-snapshots.updated',
  target: 'vcs.targetBranch.changed',
  clone: 'vcs.repo.clone.progress'
} as const

export interface VcsTurnSnapshotsUpdatedPayload {
  readonly sessionId: string
  readonly workspacePath: string
  readonly assistantMessageId: string
}
