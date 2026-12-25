import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { AgentWorkspaceEnvironmentEntity } from '@shared/data/api/schemas/agentWorkspaceEnvironments'

const logger = loggerService.withContext('WorkspaceEnvironmentCatalogService')

export interface ProvisionerInfo {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
}

interface Snapshot {
  readonly workspaceId: string | null
  readonly workspacePath: string | null
  readonly provisioners: readonly ProvisionerInfo[]
  readonly environments: readonly AgentWorkspaceEnvironmentEntity[]
  readonly loading: boolean
}

interface Entry {
  snapshot: Snapshot
  listeners: Set<() => void>
  revision: number
}

const empty: Snapshot = { workspaceId: null, workspacePath: null, provisioners: [], environments: [], loading: false }
const pending = { ...empty, loading: true }

export class WorkspaceEnvironmentCatalogService {
  private readonly entries = new Map<string, Entry>()
  private disposers: (() => void)[] = []

  getSnapshot(workspaceId: string | null): Snapshot {
    return workspaceId ? (this.entries.get(workspaceId)?.snapshot ?? pending) : empty
  }

  subscribe(workspaceId: string | null, listener: () => void) {
    if (!workspaceId) return () => {}
    if (!this.entries.size) {
      this.disposers = [
        ipcApi.on('agent.workspace.environment.changed', (event) => this.refresh(event.workspaceId)),
        ipcApi.on('plugin.state_changed', () => {
          for (const id of this.entries.keys()) this.refresh(id)
        })
      ]
    }
    let entry = this.entries.get(workspaceId)
    if (!entry) {
      entry = { snapshot: pending, listeners: new Set(), revision: 0 }
      this.entries.set(workspaceId, entry)
      this.refresh(workspaceId)
    }
    entry.listeners.add(listener)
    return () => {
      if (!entry.listeners.delete(listener) || entry.listeners.size) return
      this.entries.delete(workspaceId)
      if (!this.entries.size) for (const dispose of this.disposers.splice(0)) dispose()
    }
  }

  refresh(workspaceId: string | null) {
    if (!workspaceId) return
    const entry = this.entries.get(workspaceId)
    if (!entry) return
    const revision = ++entry.revision
    const publish = (snapshot: Snapshot) => {
      if (entry.revision !== revision || this.entries.get(workspaceId) !== entry) return
      entry.snapshot = snapshot
      for (const listener of entry.listeners) listener()
    }
    // Keep mounted controls and provider option forms alive during revalidation.
    if (!entry.snapshot.loading) publish({ ...entry.snapshot, loading: true })
    void Promise.all([
      ipcApi.request('agent.workspace.environment.list_provisioners', { workspaceId }),
      ipcApi.request('agent.workspace.environment.list_by_workspace', { workspaceId })
    ]).then(
      ([provisioners, data]) => {
        publish({
          workspaceId,
          workspacePath: data?.workspacePath ?? null,
          provisioners: provisioners ?? [],
          environments: data?.environments ?? [],
          loading: false
        })
      },
      (error: unknown) => {
        logger.warn('Failed to load workspace environment options', error as Error)
        publish(empty)
      }
    )
  }
}

export const workspaceEnvironmentCatalogService = new WorkspaceEnvironmentCatalogService()
