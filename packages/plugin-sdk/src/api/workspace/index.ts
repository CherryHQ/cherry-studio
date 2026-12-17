import type { WorkspaceEnvironmentProgress, WorkspaceSummary } from '@cherrystudio/protocol/domain/agent-session'

import type { AbortSignalLike } from '../../shared'

export type { WorkspaceEnvironmentProgress, WorkspaceSummary }

export interface WorkspaceOperationOptions {
  readonly onProgress?: (progress: WorkspaceEnvironmentProgress) => void
  readonly signal?: AbortSignalLike & { throwIfAborted(): void }
}

export interface WorkspaceApi {
  list(): Promise<readonly WorkspaceSummary[]>
  register(path: string, name?: string): Promise<WorkspaceSummary>
}
