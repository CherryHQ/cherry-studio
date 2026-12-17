import type { WorkspaceEnvironmentProgress, WorkspaceSummary } from '@cherrystudio/protocol/domain/agent-session'

import type { AbortSignalLike } from '../../shared'
import type { Activation } from '../activation'
import type { HostApiTransport, HostOperation } from '../contract'

export type { WorkspaceEnvironmentProgress, WorkspaceSummary }

export type WorkspaceHostContract = {
  readonly list: HostOperation<void, readonly WorkspaceSummary[]>
  readonly register: HostOperation<{ readonly path: string; readonly name?: string }, WorkspaceSummary>
}

export interface WorkspaceOperationOptions {
  readonly onProgress?: (progress: WorkspaceEnvironmentProgress) => void
  readonly signal?: AbortSignalLike & { throwIfAborted(): void }
}

export interface WorkspaceApi {
  list(): Promise<readonly WorkspaceSummary[]>
  register(path: string, name?: string): Promise<WorkspaceSummary>
}

export function createWorkspaceApi(
  host: HostApiTransport<{ readonly workspace: WorkspaceHostContract }>,
  { bind }: Activation
): WorkspaceApi {
  return {
    list: bind((signal) => host.call(['workspace', 'list'], undefined, { signal })),
    register: bind((signal, path, name) =>
      host.call(['workspace', 'register'], name ? { path, name } : { path }, { signal })
    )
  }
}
