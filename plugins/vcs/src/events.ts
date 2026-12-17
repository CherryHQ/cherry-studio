export const VCS_TURN_SNAPSHOTS_UPDATED_EVENT = 'vcs.turn-snapshots.updated'

export interface VcsTurnSnapshotsUpdatedPayload {
  readonly sessionId: string
  readonly workspacePath: string
  readonly assistantMessageId: string
}
