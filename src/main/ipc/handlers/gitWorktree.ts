import { application } from '@application'
import { GitWorktreeError } from '@main/services/git'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { gitWorktreeRequestSchemas } from '@shared/ipc/schemas/gitWorktree'
import type { IpcHandlersFor } from '@shared/ipc/types'

async function exposeGitWorktreeError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof GitWorktreeError) {
      throw new IpcError(error.code, error.message, error.details)
    }
    throw error
  }
}

export const gitWorktreeHandlers: IpcHandlersFor<typeof gitWorktreeRequestSchemas> = {
  'git.worktree.create_session': (input) =>
    exposeGitWorktreeError(() => application.get('GitWorktreeService').createWorktreeSession(input)),
  'git.worktree.inspect_workspace': ({ workspaceId }) =>
    exposeGitWorktreeError(() => application.get('GitWorktreeService').inspectWorkspace(workspaceId)),
  'git.worktree.cancel_create': async ({ operationId }) => ({
    cancelled: application.get('GitWorktreeService').cancelCreate(operationId)
  }),
  'git.worktree.inspect_removal': ({ workspaceId }) =>
    exposeGitWorktreeError(() => application.get('GitWorktreeService').inspectRemoval(workspaceId)),
  'git.worktree.remove': (input) =>
    exposeGitWorktreeError(() => application.get('GitWorktreeService').removeWorktree(input)),
  'git.worktree.reconcile': () => exposeGitWorktreeError(() => application.get('GitWorktreeService').reconcileNow()),
  'git.worktree.clean_safe': () =>
    exposeGitWorktreeError(() => application.get('GitWorktreeService').cleanSafeWorktrees()),
  'git.worktree.overview': () => exposeGitWorktreeError(() => application.get('GitWorktreeService').getOverview())
}
