import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { WorkspaceEnvironmentProgress } from '@shared/ipc/schemas/agent'

const logger = loggerService.withContext('AgentWorkspaceProvisioningService')

export const WORKSPACE_ENVIRONMENT_CANCELLED_CODE = 'WORKSPACE_ENVIRONMENT_CANCELLED'

export interface PendingEnvironmentProvision {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
  readonly options: unknown
}

export interface ProvisionerIdentity {
  readonly pluginId: string
  readonly provisionerId: string
}

export interface SessionProvisionProgress {
  readonly pluginId: string
  readonly value: WorkspaceEnvironmentProgress
}

export interface SessionProvisioningSnapshot {
  readonly workspaceId: string | null
  readonly pendingProvision: PendingEnvironmentProvision | null
  readonly operationId: string | null
  readonly progress: SessionProvisionProgress | null
  readonly environmentSwitching: boolean
}

export const EMPTY_SESSION_PROVISIONING_SNAPSHOT: SessionProvisioningSnapshot = {
  workspaceId: null,
  pendingProvision: null,
  operationId: null,
  progress: null,
  environmentSwitching: false
}

interface ActiveProvisioningOperation {
  readonly operationId: string
  readonly workspaceId: string
  readonly pluginId: string
}

interface SessionProvisioningRecord {
  snapshot: SessionProvisioningSnapshot
  activeOp: ActiveProvisioningOperation | null
}

export function getUserWorkspaceId(
  session: Pick<AgentSessionEntity, 'workspaceId'> & { readonly workspace?: AgentSessionEntity['workspace'] | null }
): string | null {
  return session.workspace?.type === 'user' && session.workspaceId ? session.workspaceId : null
}

/**
 * Owns per-session workspace environment drafts (`pendingProvision`) and
 * in-flight provisioning transactions outside React view lifecycles so tab
 * hiding (`<Activity>`), component remounts, and session round-trips never lose
 * active progress, cancellation, or first-turn dispatch.
 */
export class AgentWorkspaceProvisioningService {
  private readonly records = new Map<string, SessionProvisioningRecord>()
  private readonly listenersBySession = new Map<string, Set<() => void>>()
  private readonly sessionByOperationId = new Map<string, string>()
  private unsubscribeProgress: (() => void) | null = null

  getSnapshot(sessionId: string | null): SessionProvisioningSnapshot {
    if (!sessionId) return EMPTY_SESSION_PROVISIONING_SNAPSHOT
    return this.records.get(sessionId)?.snapshot ?? EMPTY_SESSION_PROVISIONING_SNAPSHOT
  }

  subscribeSession(sessionId: string, listener: () => void): () => void {
    let listeners = this.listenersBySession.get(sessionId)
    if (!listeners) {
      listeners = new Set()
      this.listenersBySession.set(sessionId, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.listenersBySession.get(sessionId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) {
        this.listenersBySession.delete(sessionId)
      }
    }
  }

  setPendingProvision(sessionId: string, workspaceId: string | null, next: PendingEnvironmentProvision | null): void {
    const existing = this.records.get(sessionId)
    if (existing?.activeOp !== null && existing?.activeOp !== undefined) return
    if (next === null) {
      if (!existing || existing.snapshot.pendingProvision === null) return
      existing.snapshot = { ...existing.snapshot, pendingProvision: null }
      this.pruneIfIdle(sessionId)
      this.notifySession(sessionId)
      return
    }
    if (existing) {
      existing.snapshot = { ...existing.snapshot, workspaceId, pendingProvision: next }
    } else {
      this.records.set(sessionId, {
        snapshot: { ...EMPTY_SESSION_PROVISIONING_SNAPSHOT, workspaceId, pendingProvision: next },
        activeOp: null
      })
    }
    this.notifySession(sessionId)
  }

  reconcileSession(sessionId: string, workspaceId: string | null, isEmptyConversation: boolean): void {
    const existing = this.records.get(sessionId)
    if (!existing) return

    if (existing.snapshot.workspaceId !== null && existing.snapshot.workspaceId !== workspaceId) {
      if (existing.activeOp) {
        this.releaseOperation(existing.activeOp.operationId)
        existing.activeOp = null
      }
      existing.snapshot = {
        ...existing.snapshot,
        workspaceId,
        pendingProvision: null,
        operationId: null,
        progress: null
      }
      this.pruneIfIdle(sessionId)
      this.notifySession(sessionId)
      return
    }

    if (!isEmptyConversation && existing.activeOp === null && existing.snapshot.pendingProvision !== null) {
      existing.snapshot = { ...existing.snapshot, pendingProvision: null }
      this.pruneIfIdle(sessionId)
      this.notifySession(sessionId)
    }
  }

  reconcileAvailableProvisioners(
    sessionId: string,
    workspaceId: string,
    provisioners: readonly ProvisionerIdentity[]
  ): void {
    const existing = this.records.get(sessionId)
    if (!existing || existing.activeOp !== null) return
    const pending = existing.snapshot.pendingProvision
    if (!pending || existing.snapshot.workspaceId !== workspaceId) return
    const stillAvailable = provisioners.some(
      (item) => item.pluginId === pending.pluginId && item.provisionerId === pending.provisionerId
    )
    if (!stillAvailable) {
      existing.snapshot = { ...existing.snapshot, pendingProvision: null }
      this.pruneIfIdle(sessionId)
      this.notifySession(sessionId)
    }
  }

  cancel(sessionId: string): boolean {
    const operationId = this.records.get(sessionId)?.activeOp?.operationId
    if (!operationId) return false
    void ipcApi.request('agent.workspace.environment.cancel', { operationId }).catch((error: unknown) => {
      logger.warn('Failed to cancel workspace environment creation', { operationId, error })
    })
    return true
  }

  async selectEnvironment(params: {
    readonly sessionId: string
    readonly environmentId: string | null
    readonly isStillActive?: () => boolean
    readonly onSessionUpdated?: (session: AgentSessionEntity) => void
    readonly onError?: (error: unknown) => void
  }): Promise<boolean> {
    const { sessionId, environmentId, isStillActive, onSessionUpdated, onError } = params
    const existing = this.records.get(sessionId)
    if (existing && (existing.activeOp !== null || existing.snapshot.environmentSwitching)) {
      return false
    }

    const record: SessionProvisioningRecord = existing ?? {
      snapshot: { ...EMPTY_SESSION_PROVISIONING_SNAPSHOT },
      activeOp: null
    }
    record.snapshot = { ...record.snapshot, environmentSwitching: true }
    this.records.set(sessionId, record)
    this.notifySession(sessionId)

    try {
      const updated = await ipcApi.request('agent.workspace.environment.set_session_environment', {
        sessionId,
        environmentId
      })
      record.snapshot = {
        ...record.snapshot,
        pendingProvision: null,
        environmentSwitching: false
      }
      this.pruneIfIdle(sessionId)
      this.notifySession(sessionId)
      if (!isStillActive || isStillActive()) {
        onSessionUpdated?.(updated)
      }
      return true
    } catch (error) {
      logger.error('Failed to update session workspace environment', error as Error)
      record.snapshot = { ...record.snapshot, environmentSwitching: false }
      this.pruneIfIdle(sessionId)
      this.notifySession(sessionId)
      if (!isStillActive || isStillActive()) {
        onError?.(error)
      }
      return false
    }
  }

  async sendWithProvision(params: {
    readonly session: AgentSessionEntity
    readonly isEmptyConversation: boolean
    readonly isStillActive?: () => boolean
    readonly onSessionUpdated?: (session: AgentSessionEntity) => void
    readonly onProvisionError?: (error: unknown) => void
    readonly dispatch: () => Promise<boolean>
  }): Promise<boolean> {
    const { session, isEmptyConversation, isStillActive, onSessionUpdated, onProvisionError, dispatch } = params
    const record = this.records.get(session.id)
    if (record && (record.activeOp !== null || record.snapshot.environmentSwitching)) {
      return false
    }

    const userWorkspaceId = getUserWorkspaceId(session)
    const pending = record?.snapshot.pendingProvision ?? null

    if (
      pending &&
      record &&
      record.snapshot.workspaceId === userWorkspaceId &&
      isEmptyConversation &&
      userWorkspaceId &&
      session.agentId
    ) {
      const operationId = crypto.randomUUID()
      record.activeOp = {
        operationId,
        workspaceId: userWorkspaceId,
        pluginId: pending.pluginId
      }
      this.sessionByOperationId.set(operationId, session.id)
      this.ensureProgressSubscription()
      record.snapshot = { ...record.snapshot, operationId, progress: null }
      this.notifySession(session.id)

      try {
        const updated = await ipcApi.request('agent.workspace.environment.create_session', {
          operationId,
          sessionId: session.id,
          agentId: session.agentId,
          name: session.name,
          model: session.model ?? null,
          workspaceId: userWorkspaceId,
          pluginId: pending.pluginId,
          provisionerId: pending.provisionerId,
          options: pending.options as never
        })
        const stillOwned = record.activeOp?.operationId === operationId
        this.releaseOperation(operationId)
        if (stillOwned) {
          record.activeOp = null
          record.snapshot = {
            ...record.snapshot,
            pendingProvision: null,
            operationId: null,
            progress: null
          }
          this.pruneIfIdle(session.id)
          this.notifySession(session.id)
        }
        if (!stillOwned) return false
        if (isStillActive && !isStillActive()) return false
        onSessionUpdated?.(updated)
      } catch (error) {
        const stillOwned = record.activeOp?.operationId === operationId
        this.releaseOperation(operationId)
        if (stillOwned) {
          record.activeOp = null
          record.snapshot = {
            ...record.snapshot,
            operationId: null,
            progress: null
          }
          this.pruneIfIdle(session.id)
          this.notifySession(session.id)
        }
        if (
          stillOwned &&
          (!isStillActive || isStillActive()) &&
          (error as { code?: string }).code !== WORKSPACE_ENVIRONMENT_CANCELLED_CODE
        ) {
          logger.error('Failed to create workspace environment session', error as Error)
          onProvisionError?.(error)
        }
        return false
      }
    }

    return dispatch()
  }

  reset(): void {
    this.unsubscribeProgress?.()
    this.unsubscribeProgress = null
    this.sessionByOperationId.clear()
    const affectedSessions = new Set([...this.records.keys(), ...this.listenersBySession.keys()])
    this.records.clear()
    for (const sessionId of affectedSessions) {
      this.notifySession(sessionId)
    }
  }

  private ensureProgressSubscription(): void {
    if (this.unsubscribeProgress || this.sessionByOperationId.size === 0) return
    this.unsubscribeProgress = ipcApi.on('agent.workspace.environment.progress', (event) => {
      const sessionId = this.sessionByOperationId.get(event.operationId)
      if (!sessionId) return
      const record = this.records.get(sessionId)
      if (!record?.activeOp || record.activeOp.operationId !== event.operationId) return
      record.snapshot = {
        ...record.snapshot,
        progress: { pluginId: record.activeOp.pluginId, value: event.progress }
      }
      this.notifySession(sessionId)
    })
  }

  private releaseOperation(operationId: string): void {
    this.sessionByOperationId.delete(operationId)
    if (this.sessionByOperationId.size === 0 && this.unsubscribeProgress) {
      this.unsubscribeProgress()
      this.unsubscribeProgress = null
    }
  }

  private pruneIfIdle(sessionId: string): void {
    const record = this.records.get(sessionId)
    if (!record) return
    if (
      record.activeOp === null &&
      record.snapshot.pendingProvision === null &&
      !record.snapshot.environmentSwitching
    ) {
      this.records.delete(sessionId)
    }
  }

  private notifySession(sessionId: string): void {
    const listeners = this.listenersBySession.get(sessionId)
    if (!listeners) return
    for (const listener of [...listeners]) {
      listener()
    }
  }
}

export const agentWorkspaceProvisioningService = new AgentWorkspaceProvisioningService()
