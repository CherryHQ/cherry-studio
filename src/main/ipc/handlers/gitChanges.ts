import { GitChangesError, gitChangesService } from '@main/services/git'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { gitChangesRequestSchemas } from '@shared/ipc/schemas/gitChanges'
import type { IpcHandlersFor } from '@shared/ipc/types'

async function exposeGitChangesError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof GitChangesError) {
      throw new IpcError(error.code, error.message, error.details)
    }
    throw error
  }
}

export const gitChangesHandlers: IpcHandlersFor<typeof gitChangesRequestSchemas> = {
  'git.changes.status': ({ workspaceId }) => exposeGitChangesError(() => gitChangesService.getStatus(workspaceId)),
  'git.changes.diff': ({ workspaceId, path, oldPath }) =>
    exposeGitChangesError(() => gitChangesService.getFileDiff(workspaceId, path, oldPath)),
  'git.changes.undo': ({ workspaceId, path, oldPath }) =>
    exposeGitChangesError(() => gitChangesService.undoFile(workspaceId, path, oldPath)),
  'git.changes.commit': (input) => exposeGitChangesError(() => gitChangesService.commit(input)),
  'git.changes.push': (input) => exposeGitChangesError(() => gitChangesService.push(input)),
  'git.changes.generate_commit_message': (input) =>
    exposeGitChangesError(() => gitChangesService.generateCommitMessage(input)),
  'git.changes.switch_branch': (input) => exposeGitChangesError(() => gitChangesService.switchBranch(input)),
  'git.changes.stash_pop': ({ workspaceId, ref }) =>
    exposeGitChangesError(() => gitChangesService.stashPop(workspaceId, ref)),
  'git.changes.stash_drop': ({ workspaceId, ref }) =>
    exposeGitChangesError(() => gitChangesService.stashDrop(workspaceId, ref))
}
