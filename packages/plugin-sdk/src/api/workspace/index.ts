import type { WorkspaceEnvironmentProgress, WorkspaceSummary } from '@cherrystudio/protocol/domain/agent-session'

import type { AbortSignalLike } from '../../shared'
import type { Activation } from '../activation'

export type { WorkspaceEnvironmentProgress, WorkspaceSummary }

export interface WorkspaceOperationOptions {
  readonly onProgress?: (progress: WorkspaceEnvironmentProgress) => void
  readonly signal?: AbortSignalLike & { throwIfAborted(): void }
}

export interface WorkspaceApi {
  list(): Promise<readonly WorkspaceSummary[]>
  register(path: string, name?: string): Promise<WorkspaceSummary>
}

export interface WorkspaceHost {
  listWorkspaces: WorkspaceApi['list']
  registerWorkspace: WorkspaceApi['register']
}

export function createWorkspaceApi(host: WorkspaceHost, { bind }: Activation): WorkspaceApi {
  return {
    list: bind(() => host.listWorkspaces()),
    register: bind((path, name) => host.registerWorkspace(path, name || undefined))
  }
}
