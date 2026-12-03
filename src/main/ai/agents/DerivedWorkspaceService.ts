import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import type { StandardSchemaV1 } from '@cherrystudio/plugin-sdk'
import {
  type AgentWorkspaceProvisioner,
  agentWorkspaceProvisionerToken,
  type DerivedWorkspaceReleaseOption,
  type DerivedWorkspaceReleaseRisk
} from '@cherrystudio/plugin-sdk/server/agent'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { UniqueModelId } from '@shared/data/types/model'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'

const logger = loggerService.withContext('DerivedWorkspaceService')

/** Plugin entity-state namespace holding each derived workspace's provisioner state, keyed by provisioner id. */
const PROVISIONER_STATE_NAMESPACE = 'agent.workspace.provisioner'

export const DerivedWorkspaceErrorCode = {
  PROVISIONER_NOT_FOUND: 'DERIVED_WORKSPACE_PROVISIONER_NOT_FOUND',
  CANCELLED: 'DERIVED_WORKSPACE_CANCELLED',
  IN_USE: 'DERIVED_WORKSPACE_IN_USE',
  RELEASE_RISKS: 'DERIVED_WORKSPACE_RELEASE_RISKS'
} as const

export interface DerivedWorkspaceProvisionerInfo {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
}

export interface DerivedWorkspaceReleaseInspection {
  /** False when the provisioning plugin is not active: only `keepFiles` releases are possible. */
  readonly available: boolean
  /** True while a bound session is not trashed or still settling; release is refused. */
  readonly inUse: boolean
  readonly pluginId: string
  readonly risks: DerivedWorkspaceReleaseRisk[]
  readonly options: DerivedWorkspaceReleaseOption[]
}

export interface CreateDerivedSessionInput {
  readonly operationId: string
  readonly sessionId?: string
  readonly agentId: string
  readonly name: string
  readonly model?: UniqueModelId | null
  readonly parentWorkspaceId: string
  readonly pluginId: string
  readonly provisionerId: string
  readonly options: unknown
}

interface ResolvedProvisioner {
  readonly pluginId: string
  readonly provider: AgentWorkspaceProvisioner
}

/**
 * Creates Agent Sessions in workspaces that plugins provision from a user
 * workspace, and releases those directories through the same plugin. The host
 * owns the workspace row and its session binding; the provisioner's state is
 * stored as plugin entity state on the derived workspace.
 */
export class DerivedWorkspaceService {
  private readonly operations = new Map<string, { controller: AbortController; result: Promise<AgentSessionEntity> }>()
  private releaseSweep: Promise<void> = Promise.resolve()

  async listProvisioners(parentWorkspaceId: string): Promise<DerivedWorkspaceProvisionerInfo[]> {
    const parent = agentWorkspaceService.getById(parentWorkspaceId)
    const registry = application.get('PluginRegistryService')
    const entries = registry.getProviderEntries(agentWorkspaceProvisionerToken)
    const applicable = await Promise.all(
      entries.map(async ({ pluginId, provider }) => {
        try {
          return await provider.isApplicable({ parentPath: parent.path }, registry.makeCallContext(pluginId))
        } catch (error) {
          logger.warn(`Provisioner "${pluginId}:${provider.id}" applicability check failed`, error as Error)
          return false
        }
      })
    )
    return entries
      .filter((_, index) => applicable[index])
      .map(({ pluginId, provider }) => ({ pluginId, provisionerId: provider.id, labelKey: provider.labelKey }))
  }

  listByParent(parentWorkspaceId: string): { parentPath: string; workspaces: AgentWorkspaceEntity[] } {
    const parent = agentWorkspaceService.getById(parentWorkspaceId)
    return {
      parentPath: parent.path,
      workspaces: agentWorkspaceService.listDerivedByParent(parentWorkspaceId)
    }
  }

  /** Concurrent calls with the same `operationId` share one provisioning run. */
  createSession(input: CreateDerivedSessionInput): Promise<AgentSessionEntity> {
    const existing = this.operations.get(input.operationId)
    if (existing) return existing.result
    const controller = new AbortController()
    const result = this.runCreateSession(input, controller.signal).finally(() =>
      this.operations.delete(input.operationId)
    )
    this.operations.set(input.operationId, { controller, result })
    return result
  }

  cancel(operationId: string): boolean {
    const operation = this.operations.get(operationId)
    if (!operation) return false
    operation.controller.abort()
    return true
  }

  /** `excludeSessionId` is a session about to be deleted, so it does not count as using the workspace. */
  async inspectRelease(workspaceId: string, excludeSessionId?: string): Promise<DerivedWorkspaceReleaseInspection> {
    const workspace = this.getUnreleased(workspaceId)
    const inUse = this.isInUse(workspaceId, excludeSessionId)
    const { pluginId, provisionerId } = parseOrigin(workspace)
    const unavailable = { available: false, inUse, pluginId, risks: [], options: [] }
    const resolved = this.findProvisioner(pluginId, provisionerId)
    if (!resolved) return unavailable
    const state = await this.readState(workspace.id, resolved)
    if (!state.ok) {
      logger.warn(`Derived workspace ${workspaceId} has invalid provisioner state: ${state.message}`)
      return unavailable
    }
    const { risks, options } = await resolved.provider.inspectRelease(
      { path: workspace.path, state: state.value },
      application.get('PluginRegistryService').makeCallContext(pluginId)
    )
    return { available: true, inUse, pluginId, risks: [...risks], options: [...options] }
  }

  /**
   * Releases a derived workspace whose sessions are all trashed or gone.
   * `keepFiles` only stops tracking it and leaves the directory to the user;
   * otherwise the provisioner removes it, refusing reported risks unless `force`.
   */
  async release(
    workspaceId: string,
    input: {
      readonly keepFiles: boolean
      readonly force: boolean
      readonly options: Readonly<Record<string, boolean>>
    }
  ): Promise<void> {
    const workspace = this.getUnreleased(workspaceId)
    if (this.isInUse(workspaceId)) {
      throw new IpcError(DerivedWorkspaceErrorCode.IN_USE, 'Derived workspace still has active sessions')
    }
    const { pluginId, provisionerId } = parseOrigin(workspace)
    if (!input.keepFiles) {
      const resolved = this.findProvisioner(pluginId, provisionerId)
      if (!resolved) {
        throw new IpcError(
          DerivedWorkspaceErrorCode.PROVISIONER_NOT_FOUND,
          `Provisioner "${workspace.derived?.origin}" is not available`
        )
      }
      const registry = application.get('PluginRegistryService')
      const stored = await this.readState(workspace.id, resolved)
      if (!stored.ok) throw new IpcError(IpcErrorCode.VALIDATION_FAILED, stored.message)
      const state = stored.value
      if (!input.force) {
        const { risks } = await resolved.provider.inspectRelease(
          { path: workspace.path, state },
          registry.makeCallContext(pluginId)
        )
        if (risks.length > 0) {
          throw new IpcError(DerivedWorkspaceErrorCode.RELEASE_RISKS, 'Releasing would lose work', { risks })
        }
      }
      await resolved.provider.release(
        { path: workspace.path, state, force: input.force, options: input.options },
        registry.makeCallContext(pluginId)
      )
    }
    const released = application.get('DbService').withWriteTx((tx) => {
      pluginStorageService.deleteEntityTx(
        tx,
        pluginId,
        'workspace',
        workspaceId,
        PROVISIONER_STATE_NAMESPACE,
        provisionerId
      )
      return agentWorkspaceService.markDerivedReleasedTx(tx, workspaceId)
    })
    if (released) this.notifyReleased(workspaceId)
  }

  /**
   * After sessions are purged: release derived workspaces left without sessions
   * whose provisioner reports no risks. Sweeps run one at a time.
   */
  releaseUnreferenced(): Promise<void> {
    this.releaseSweep = this.releaseSweep.then(() => this.sweepUnreferenced())
    return this.releaseSweep
  }

  private async sweepUnreferenced(): Promise<void> {
    let workspaces: AgentWorkspaceEntity[]
    try {
      workspaces = agentWorkspaceService.listUnreferencedDerived()
    } catch (error) {
      logger.warn('Listing unreferenced derived workspaces failed', error as Error)
      return
    }
    for (const workspace of workspaces) {
      try {
        const inspection = await this.inspectRelease(workspace.id)
        if (!inspection.available || inspection.inUse || inspection.risks.length > 0) continue
        const options = Object.fromEntries(inspection.options.map((option) => [option.id, option.defaultChecked]))
        await this.release(workspace.id, { keepFiles: false, force: false, options })
      } catch (error) {
        logger.warn(`Automatic release of derived workspace ${workspace.id} failed`, error as Error)
      }
    }
  }

  private async runCreateSession(input: CreateDerivedSessionInput, signal: AbortSignal): Promise<AgentSessionEntity> {
    const parent = agentWorkspaceService.getById(input.parentWorkspaceId)
    if (input.sessionId) agentSessionService.assertEmptySession(input.sessionId)
    const resolved = this.findProvisioner(input.pluginId, input.provisionerId)
    if (!resolved) {
      throw new IpcError(
        DerivedWorkspaceErrorCode.PROVISIONER_NOT_FOUND,
        `Provisioner "${input.pluginId}:${input.provisionerId}" is not available`
      )
    }
    const { provider: provisioner } = resolved
    const options = await validate(provisioner.optionsSchema, input.options)
    if (!options.ok) throw new IpcError(IpcErrorCode.VALIDATION_FAILED, options.message)

    const registry = application.get('PluginRegistryService')
    const ctx = registry.makeCallContext(input.pluginId, signal)
    const provisioned = await provisioner.provision(
      {
        parentPath: parent.path,
        options: options.value,
        onProgress: (progress) =>
          application
            .get('IpcApiService')
            .broadcast('agent.workspace.derived.progress', { operationId: input.operationId, progress })
      },
      ctx
    )

    const rollback = async () => {
      try {
        await provisioner.rollback(
          { path: provisioned.path, state: provisioned.state },
          registry.makeCallContext(input.pluginId)
        )
      } catch (error) {
        logger.error(`Rollback of provisioned workspace ${provisioned.path} failed`, error as Error)
      }
    }
    if (signal.aborted) {
      await rollback()
      throw new IpcError(DerivedWorkspaceErrorCode.CANCELLED, 'Derived workspace creation was cancelled')
    }

    const targetSessionId = input.sessionId ?? uuidv4()
    try {
      const state = await validate(provisioner.stateSchema, provisioned.state)
      if (!state.ok) throw new Error(`Provisioner returned invalid state: ${state.message}`)
      const intents = [
        {
          target: 'created-workspace' as const,
          namespace: PROVISIONER_STATE_NAMESPACE,
          key: provisioner.id,
          value: state.value
        },
        ...(provisioned.entityWrites ?? [])
      ].map((intent) => ({ pluginId: input.pluginId, intent }) as const)
      application.get('DbService').withWriteTx((tx) => {
        const workspace = agentWorkspaceService.createDerivedWorkspaceTx(tx, {
          parentId: parent.id,
          origin: `${input.pluginId}:${provisioner.id}`,
          path: provisioned.path,
          name: provisioned.name
        })
        if (input.sessionId) {
          agentSessionService.setWorkspaceTx(tx, input.sessionId, {
            type: AGENT_WORKSPACE_TYPE.USER,
            workspaceId: workspace.id
          })
        } else {
          agentSessionService.createTx(tx, targetSessionId, {
            agentId: input.agentId,
            name: input.name,
            ...(input.model !== undefined ? { model: input.model } : {}),
            workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: workspace.id }
          })
        }
        pluginStorageService.applyEntityWriteIntentsTx(
          tx,
          { 'created-session': targetSessionId, 'created-workspace': workspace.id },
          intents
        )
      })
    } catch (error) {
      await rollback()
      throw error
    }
    if (input.sessionId) {
      agentSessionService.notifyWorkspaceUpdated(targetSessionId)
    } else {
      agentSessionService.notifyReadModelChange([targetSessionId], 'membership')
    }
    return agentSessionService.getById(targetSessionId)
  }

  private findProvisioner(pluginId: string, provisionerId: string): ResolvedProvisioner | undefined {
    return application
      .get('PluginRegistryService')
      .getProviderEntries(agentWorkspaceProvisionerToken)
      .find((entry) => entry.pluginId === pluginId && entry.provider.id === provisionerId)
  }

  private getUnreleased(workspaceId: string): AgentWorkspaceEntity {
    const workspace = agentWorkspaceService.getById(workspaceId, { includeSystem: true })
    if (
      workspace.type !== AGENT_WORKSPACE_TYPE.DERIVED ||
      !workspace.derived ||
      workspace.derived.releasedAt !== null
    ) {
      throw new IpcError(
        IpcErrorCode.VALIDATION_FAILED,
        `Workspace ${workspaceId} is not an unreleased derived workspace`
      )
    }
    return workspace
  }

  private readState(workspaceId: string, { pluginId, provider }: ResolvedProvisioner) {
    const record = pluginStorageService.getEntity(
      pluginId,
      'workspace',
      workspaceId,
      PROVISIONER_STATE_NAMESPACE,
      provider.id
    )
    return validate(provider.stateSchema, record?.value)
  }

  /** Any bound session that is not trashed, or still settling work, keeps the directory in use. */
  private isInUse(workspaceId: string, excludeSessionId?: string): boolean {
    const usage = agentWorkspaceService.listSessionUsage(workspaceId).filter(({ id }) => id !== excludeSessionId)
    if (usage.some((session) => !session.trashed)) return true
    const manager = application.get('AiStreamManager')
    const runtime = application.get('AgentSessionRuntimeService')
    return usage.some(
      ({ id }) => manager.hasUnsettledTopicWork(buildAgentSessionTopicId(id)) || runtime.isSessionBusyForArchive(id)
    )
  }

  private notifyReleased(workspaceId: string): void {
    const sessionIds = agentWorkspaceService.listSessionUsage(workspaceId).map((session) => session.id)
    if (sessionIds.length > 0) agentSessionService.notifyReadModelChange(sessionIds, 'projection')
    logger.info(`Released derived workspace ${workspaceId}`)
  }
}

async function validate<T>(
  schema: StandardSchemaV1<unknown, T>,
  value: unknown
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }> {
  const result = await schema['~standard'].validate(value)
  if (result.issues) return { ok: false, message: result.issues.map((issue) => issue.message).join('; ') }
  return { ok: true, value: result.value }
}

function parseOrigin(workspace: AgentWorkspaceEntity): { pluginId: string; provisionerId: string } {
  const origin = workspace.derived?.origin ?? ''
  const separator = origin.lastIndexOf(':')
  return { pluginId: origin.slice(0, separator), provisionerId: origin.slice(separator + 1) }
}

export const derivedWorkspaceService = new DerivedWorkspaceService()
