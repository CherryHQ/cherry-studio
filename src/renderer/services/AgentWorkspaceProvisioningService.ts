import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { FileHandle } from '@shared/data/types/file'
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

export interface ProvisioningPreviewImage {
  readonly handle?: FileHandle
  readonly url: string
}

export interface ProvisioningActivity {
  readonly text: string
  readonly files: readonly string[]
  readonly images?: readonly ProvisioningPreviewImage[]
  readonly pluginId: string
  /** Set once the real first turn is visible, so later branch edits keep the marker. */
  readonly attached?: boolean
  readonly warningKey?: string
  readonly cleanupFailed?: boolean
  readonly logs: readonly string[]
  readonly stages: readonly WorkspaceEnvironmentProgress[]
  readonly status: 'running' | 'stopping' | 'failed' | 'completed' | 'switching'
}

type Decision = 'retry' | 'cancel' | 'skip'

export interface SessionProvisioningSnapshot {
  readonly activity?: ProvisioningActivity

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
  decision?: (choice: Decision) => void
  stop?: 'cancel' | 'skip'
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
 * hiding (`<Activity>`), transient center surfaces, component remounts, and
 * session switches never lose active progress, cancellation, session updates,
 * or first-turn dispatch.
 */
export class AgentWorkspaceProvisioningService {
  private readonly records = new Map<string, SessionProvisioningRecord>()
  private readonly listenersBySession = new Map<string, Set<() => void>>()
  private readonly initializedDefaults = new Set<string>()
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

  /**
   * Applies a project's default workspace mode once for each new empty session.
   * Later user choices (including Current checkout) are never overridden.
   */
  initializeDefaultProvision(
    sessionId: string,
    workspaceId: string,
    next: PendingEnvironmentProvision | null
  ): boolean {
    const key = `${sessionId}:${workspaceId}`
    if (this.initializedDefaults.has(key)) return false
    this.initializedDefaults.add(key)
    if (!next) return false
    const existing = this.records.get(sessionId)
    if (existing && (existing.activeOp || existing.snapshot.activity || existing.snapshot.pendingProvision))
      return false
    this.setPendingProvision(sessionId, workspaceId, next)
    return true
  }

  setPendingProvision(sessionId: string, workspaceId: string | null, next: PendingEnvironmentProvision | null): void {
    const existing = this.records.get(sessionId)
    if (existing?.activeOp || existing?.snapshot.activity) return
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

  reconcileSession(
    sessionId: string,
    workspaceId: string | null,
    isEmptyConversation: boolean,
    firstMessageId?: string
  ): void {
    const existing = this.records.get(sessionId)
    if (!existing) return

    if (existing.snapshot.workspaceId !== null && existing.snapshot.workspaceId !== workspaceId) {
      existing.decision?.('cancel')
      existing.decision = undefined
      existing.stop = undefined
      if (existing.activeOp) {
        this.releaseOperation(existing.activeOp.operationId)
        existing.activeOp = null
      }
      existing.snapshot = {
        ...existing.snapshot,
        activity: undefined,
        workspaceId,
        pendingProvision: null,
        operationId: null,
        progress: null
      }
      this.pruneIfIdle(sessionId)
      this.notifySession(sessionId)
      return
    }

    const activity = existing.snapshot.activity
    if (
      activity?.status === 'completed' &&
      firstMessageId &&
      (!activity.attached || activity.text || activity.files.length > 0 || (activity.images?.length ?? 0) > 0)
    ) {
      existing.snapshot = {
        ...existing.snapshot,
        activity: { ...activity, attached: true, text: '', files: [], images: [] }
      }
      this.notifySession(sessionId)
    }
    if (activity?.status === 'completed' && activity.attached && isEmptyConversation) {
      this.updateActivity(sessionId, existing)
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
    if (!existing || existing.activeOp !== null || existing.snapshot.activity) return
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

  decide(sessionId: string, choice: Decision): void {
    const record = this.records.get(sessionId)
    if (!record) return
    if (record.decision) {
      record.decision(choice)
      record.decision = undefined
    } else if (choice !== 'retry' && record.activeOp && !record.stop) {
      record.stop = choice
      this.updateActivity(sessionId, record, 'stopping')
      this.cancel(sessionId)
    }
  }

  private updateActivity(
    sessionId: string,
    record: SessionProvisioningRecord,
    status?: ProvisioningActivity['status']
  ) {
    const activity = record.snapshot.activity
    if (!activity) return
    record.snapshot = { ...record.snapshot, activity: status ? { ...activity, status } : undefined }
    this.pruneIfIdle(sessionId)
    this.notifySession(sessionId)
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
    readonly onSessionUpdated?: (session: AgentSessionEntity) => void
    readonly onError?: (error: unknown) => void
  }): Promise<boolean> {
    const { sessionId, environmentId, onSessionUpdated, onError } = params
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
      onSessionUpdated?.(updated)
      return true
    } catch (error) {
      logger.error('Failed to update session workspace environment', error as Error)
      record.snapshot = { ...record.snapshot, environmentSwitching: false }
      this.pruneIfIdle(sessionId)
      this.notifySession(sessionId)
      onError?.(error)
      return false
    }
  }

  async sendWithProvision(params: {
    readonly preview?: Pick<ProvisioningActivity, 'text' | 'files' | 'images'>

    readonly session: AgentSessionEntity
    readonly isEmptyConversation: boolean
    readonly onSessionUpdated?: (session: AgentSessionEntity) => void
    readonly onProvisionError?: (error: unknown) => void
    readonly dispatch: () => Promise<boolean>
  }): Promise<boolean> {
    const { session, isEmptyConversation, onSessionUpdated, onProvisionError, dispatch } = params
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
      if (record.snapshot.activity) return false
      const { id: sessionId, agentId } = session
      const owned = () => this.records.get(sessionId) === record && record.snapshot.workspaceId === userWorkspaceId
      let choice: Decision = 'retry'
      while (choice !== 'cancel' && owned()) {
        const skipping = choice === 'skip'
        const operationId = crypto.randomUUID()
        record.stop = undefined
        record.activeOp = { operationId, workspaceId: userWorkspaceId, pluginId: pending.pluginId }
        this.sessionByOperationId.set(operationId, sessionId)
        this.ensureProgressSubscription()
        record.snapshot = {
          ...record.snapshot,
          operationId,
          progress: null,
          activity: params.preview && {
            ...params.preview,
            pluginId: pending.pluginId,
            logs: [],
            stages: [],
            status: skipping ? 'switching' : 'running'
          }
        }
        this.notifySession(sessionId)
        let updated: AgentSessionEntity | undefined
        let failure: unknown
        try {
          updated = skipping
            ? await ipcApi.request('agent.workspace.environment.set_session_environment', {
                sessionId,
                environmentId: null
              })
            : await ipcApi.request('agent.workspace.environment.create_session', {
                operationId,
                sessionId,
                agentId,
                name: session.name,
                model: session.model ?? null,
                workspaceId: userWorkspaceId,
                pluginId: pending.pluginId,
                provisionerId: pending.provisionerId,
                options: pending.options as never
              })
        } catch (error) {
          failure = error
        } finally {
          this.releaseOperation(operationId)
        }
        if (!owned() || record.activeOp?.operationId !== operationId) return false
        const stop = record.stop as 'cancel' | 'skip' | undefined
        record.activeOp = null
        record.stop = undefined
        record.snapshot = { ...record.snapshot, operationId: null, progress: null }
        if (updated) {
          onSessionUpdated?.(updated)
          if (
            updated.id !== sessionId ||
            updated.workspaceId !== userWorkspaceId ||
            (skipping && (updated.environmentId || updated.environment))
          ) {
            this.updateActivity(sessionId, record)
            this.notifySession(sessionId)
            return false
          }
          record.snapshot = { ...record.snapshot, pendingProvision: null }
        }
        const cleanupFailed =
          (failure as { code?: string } | undefined)?.code === 'WORKSPACE_ENVIRONMENT_ROLLBACK_FAILED'
        if (cleanupFailed && record.snapshot.activity) {
          record.snapshot = { ...record.snapshot, activity: { ...record.snapshot.activity, cleanupFailed: true } }
        }
        if (stop === 'skip' && !cleanupFailed) {
          choice = 'skip'
          continue
        }
        const cancelled =
          (stop === 'cancel' && !cleanupFailed) ||
          (failure as { code?: string } | undefined)?.code === WORKSPACE_ENVIRONMENT_CANCELLED_CODE
        if (updated || cancelled || !params.preview) {
          if (!updated && !cancelled) onProvisionError?.(failure)
          record.snapshot = {
            ...record.snapshot,
            activity:
              updated && !cancelled && !skipping && record.snapshot.activity
                ? {
                    ...record.snapshot.activity,
                    status: 'completed',
                    warningKey: record.snapshot.activity.stages.find((stage) => stage.warningKey)?.warningKey,
                    stages: [],
                    logs: []
                  }
                : undefined
          }
          this.pruneIfIdle(sessionId)
          this.notifySession(sessionId)
          if (!updated || cancelled) return false
          let sent = false
          try {
            sent = await dispatch()
            return sent
          } finally {
            if (!sent && owned()) this.updateActivity(sessionId, record)
          }
        }
        logger.error('Failed to prepare workspace environment', failure as Error)
        choice = await new Promise<Decision>((resolve) => {
          record.decision = resolve
          this.updateActivity(sessionId, record, 'failed')
        })
      }
      if (owned()) this.updateActivity(sessionId, record)
      return false
    }

    return dispatch()
  }

  reset(): void {
    this.unsubscribeProgress?.()
    this.unsubscribeProgress = null
    this.sessionByOperationId.clear()
    this.initializedDefaults.clear()
    const affectedSessions = new Set([...this.records.keys(), ...this.listenersBySession.keys()])
    for (const record of this.records.values()) record.decision?.('cancel')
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
      const activity = record.snapshot.activity
      const stages = activity?.stages ?? []
      const { logLine, ...stage } = event.progress
      const previous = stages.at(-1)?.stageKey === stage.stageKey ? stages.slice(0, -1) : stages
      const logs = activity?.logs ?? []
      record.snapshot = {
        ...record.snapshot,
        activity: activity && {
          ...activity,
          logs: logLine ? [...logs.slice(-99), logLine.slice(0, 512)] : logs,
          stages: [...previous, stage]
        },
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
      !record.snapshot.activity &&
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
