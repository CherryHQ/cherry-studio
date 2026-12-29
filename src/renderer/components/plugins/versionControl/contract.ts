// The host shares the wire contract and pure input helpers, never the server implementation.
export {
  type BranchPage,
  type BranchRow,
  type CurrentBranchInput,
  type GitRefItem,
  isValidGitBranchName,
  type ParsedGitRemoteUrl,
  parseGitRemoteUrl,
  REF_LIST_LIMIT,
  REF_PAGE_SIZE,
  VCS_CLONE_PROGRESS_EVENT,
  VCS_TURN_SNAPSHOTS_UPDATED_EVENT,
  type VcsChangedFileDto,
  type VcsCloneProgressPayload,
  type VcsCommitDto,
  type VcsDiffScopeDto,
  type VcsEnvStatus,
  type VcsRpcContract,
  type VcsStatusDto,
  type VcsTurnSnapshotDto,
  type VcsTurnSnapshotsUpdatedPayload
} from '@cherrystudio/plugin-vcs/controls'
