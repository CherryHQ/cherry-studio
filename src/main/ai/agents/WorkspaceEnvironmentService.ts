import path from 'node:path'

import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { PluginError, PluginErrorCode, type StandardSchemaV1 } from '@cherrystudio/plugin-sdk'
import {
  type AgentWorkspaceProvisioner,
  agentWorkspaceProvisionerToken,
  type WorkspaceEnvironmentProgress,
  type WorkspaceEnvironmentReleaseOption,
  type WorkspaceEnvironmentReleaseRisk
} from '@cherrystudio/plugin-sdk/server/agent'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  agentWorkspaceEnvironmentService,
  containsResolvedPath,
  resolvePathVariantsSafe
} from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { AgentSessionForkError } from '@main/ai/runtime/fork'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEnvironmentEntity } from '@shared/data/api/schemas/agentWorkspaceEnvironments'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { UniqueModelId } from '@shared/data/types/model'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import { WorkspaceEnvironmentErrorCode } from '@shared/ipc/errors/workspaceEnvironment'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import type { AgentWorkspaceStorageService } from './AgentWorkspaceStorageService'
import { protectedEnvironmentPaths } from './workspaceStoragePaths'

function hasOtherClaims(environment: AgentWorkspaceEnvironmentEntity) {
  if (agentWorkspaceEnvironmentService.isClaimedByWorkspace(environment.path)) return true
  const target = resolvePathVariantsSafe(environment.path)
  return protectedEnvironmentPaths(environment.id).some((path) => {
    const claim = resolvePathVariantsSafe(path)
    return containsResolvedPath(target, claim) || containsResolvedPath(claim, target)
  })
}

const logger = loggerService.withContext('WorkspaceEnvironmentService')

export { WorkspaceEnvironmentErrorCode }

export interface WorkspaceEnvironmentProvisionerInfo {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
}

export interface WorkspaceEnvironmentReleaseInspection {
  /** False when the provisioning plugin is not active: only `keepFiles` releases are possible. */
  readonly available: boolean
  /** Release is blocked by a session, directory claim, live usage or pending operation. */
  readonly inUse: boolean
  readonly pluginId: string
  readonly risks: WorkspaceEnvironmentReleaseRisk[]
  readonly options: WorkspaceEnvironmentReleaseOption[]
}

export interface WorkspaceEnvironmentDefault {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
  readonly options: unknown
}

export type WorkspaceEnvironmentDefaultSelection =
  | { readonly kind: 'current' }
  | {
      readonly kind: 'provision'
      readonly pluginId: string
      readonly provisionerId: string
      readonly options: unknown
    }

export interface CreateWorkspaceEnvironmentSessionInput {
  readonly operationId: string
  readonly sessionId?: string
  readonly agentId: string
  readonly name: string
  readonly model?: UniqueModelId | null
  readonly workspaceId: string
  readonly pluginId: string
  readonly provisionerId: string
  readonly options: unknown
}

type ProvisionSource = NonNullable<Parameters<AgentWorkspaceProvisioner['provision']>[0]['source']>

export interface ForkProvisioning {
  readonly signal: AbortSignal
  provision(input: {
    parentPath: string
    environment: Pick<AgentWorkspaceEnvironmentEntity, 'id' | 'pluginId' | 'provisionerId' | 'path'> | null
    options: unknown
    operationId: string
    prepareDirectory: ProvisionSource['prepareDirectory']
  }): ReturnType<AgentWorkspaceProvisioner['provision']>
  validateState(state: unknown): Promise<unknown>
  rollback(input: Parameters<AgentWorkspaceProvisioner['rollback']>[0]): Promise<void>
}

interface ResolvedProvisioner {
  readonly pluginId: string
  readonly provider: AgentWorkspaceProvisioner
}

/**
 * Provisions isolated execution environments for Agent Sessions through plugins
 * and owns their binding and release lifecycle. The host owns both the
 * `agent_workspace_environment` row (including its opaque `provisioner_state_json`)
 * and `agent_session.environment_id`; optional plugin-owned annotations may still
 * be attached via `plugin_entity_state`.
 */
export class WorkspaceEnvironmentService {
  private readonly operations = new Map<string, { controller: AbortController; result: Promise<AgentSessionEntity> }>()
  private releaseSweep: Promise<void> = Promise.resolve()

  /** Pin one provider until the caller finishes publication or compensation, even if its registration changes. */
  withForkProvisioner<T>(
    { pluginId, provisionerId }: Pick<WorkspaceEnvironmentProvisionerInfo, 'pluginId' | 'provisionerId'>,
    run: (operation: ForkProvisioning) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const registry = application.get('PluginRegistryService')
    return registry.runPluginOperation(
      pluginId,
      async (ctx) => {
        const resolved = this.findProvisioner(pluginId, provisionerId)
        if (!resolved) throw new AgentSessionForkError('workspace_changed')
        const { provider } = resolved
        return run({
          signal: ctx.signal,
          provision: async ({ parentPath, environment, options, operationId, prepareDirectory }) => {
            const parsed = await validateProvisionerInput(provider.optionsSchema, options)
            if (!parsed.ok) throw new AgentSessionForkError('operation_failed', parsed.message)
            if (!(await provider.isApplicable({ parentPath }, ctx)))
              throw new AgentSessionForkError('workspace_changed')
            let environmentState: unknown
            if (environment?.pluginId === pluginId && environment.provisionerId === provisionerId) {
              const state = await this.readState(environment.id, resolved)
              if (!state.ok) throw new AgentSessionForkError('workspace_changed')
              environmentState = state.value
            }
            ctx.signal.throwIfAborted()
            return provider.provision(
              {
                parentPath,
                options: parsed.value,
                source: {
                  kind: 'fork',
                  workingDirectory: environment?.path ?? parentPath,
                  environmentState,
                  prepareDirectory
                },
                onProgress: (progress) =>
                  application
                    .get('IpcApiService')
                    .broadcast('agent.workspace.environment.progress', { operationId, progress })
              },
              ctx
            )
          },
          validateState: async (state) => {
            const parsed = await validateProvisionerInput(provider.stateSchema, state)
            if (!parsed.ok) throw new AgentSessionForkError('operation_failed', parsed.message)
            return parsed.value
          },
          rollback: (input) => provider.rollback(input, { ...ctx, signal: new AbortController().signal })
        })
      },
      signal
    )
  }

  async listProvisioners(workspaceId: string): Promise<WorkspaceEnvironmentProvisionerInfo[]> {
    const workspace = agentWorkspaceService.getById(workspaceId, { includeSystem: true })
    if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) return []
    const registry = application.get('PluginRegistryService')
    const entries = registry.getProviderEntries(agentWorkspaceProvisionerToken)
    const applicable = await Promise.all(
      entries.map(async ({ pluginId, provider }) => {
        try {
          return await registry.runPluginOperation(pluginId, (ctx) =>
            provider.isApplicable({ parentPath: workspace.path }, ctx)
          )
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

  /** Project-level default isolated environment for new sessions, if a plugin provisioner selects one. */
  async getWorkspaceDefault(workspaceId: string): Promise<WorkspaceEnvironmentDefault | null> {
    const workspace = agentWorkspaceService.getById(workspaceId, { includeSystem: true })
    if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) return null
    const registry = application.get('PluginRegistryService')
    for (const { pluginId, provider } of registry.getProviderEntries(agentWorkspaceProvisionerToken)) {
      if (!provider.getSessionDefault) continue
      try {
        const selected = await registry.runPluginOperation(pluginId, async (ctx) => {
          if (!(await provider.isApplicable({ parentPath: workspace.path }, ctx))) return null
          return provider.getSessionDefault!({ workspaceId: workspace.id, parentPath: workspace.path }, ctx)
        })
        if (selected === null) continue
        const options = await validateProvisionerInput(provider.optionsSchema, selected)
        if (!options.ok) {
          logger.warn(`Provisioner "${pluginId}:${provider.id}" returned invalid default options: ${options.message}`)
          continue
        }
        return {
          pluginId,
          provisionerId: provider.id,
          labelKey: provider.labelKey,
          options: options.value
        }
      } catch (error) {
        logger.warn(`Default workspace environment from plugin "${pluginId}" failed`, error as Error)
      }
    }
    return null
  }

  /** Persists the project-level default isolated environment inferred from the user's workspace-mode choice. */
  async setWorkspaceDefault(workspaceId: string, selection: WorkspaceEnvironmentDefaultSelection): Promise<void> {
    const workspace = agentWorkspaceService.getById(workspaceId, { includeSystem: true })
    if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Workspace defaults are only supported for user projects')
    }
    const registry = application.get('PluginRegistryService')
    if (selection.kind === 'provision') {
      const resolved = this.findProvisioner(selection.pluginId, selection.provisionerId)
      if (!resolved) {
        throw new IpcError(
          WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND,
          `Provisioner "${selection.pluginId}:${selection.provisionerId}" is not available`
        )
      }
      const { pluginId, provider } = resolved
      if (!provider.setSessionDefault) return
      const options = await validateProvisionerInput(provider.optionsSchema, selection.options)
      if (!options.ok) throw new IpcError(IpcErrorCode.VALIDATION_FAILED, options.message)
      await registry.runPluginOperation(pluginId, async (ctx) => {
        if (!(await provider.isApplicable({ parentPath: workspace.path }, ctx))) {
          throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Provisioner is not applicable to this project')
        }
        await provider.setSessionDefault!(
          {
            workspaceId: workspace.id,
            parentPath: workspace.path,
            options: options.value
          },
          ctx
        )
      })
      return
    }
    for (const { pluginId, provider } of registry.getProviderEntries(agentWorkspaceProvisionerToken)) {
      if (!provider.setSessionDefault) continue
      try {
        await registry.runPluginOperation(pluginId, async (ctx) => {
          if (!(await provider.isApplicable({ parentPath: workspace.path }, ctx))) return
          await provider.setSessionDefault!(
            {
              workspaceId: workspace.id,
              parentPath: workspace.path,
              options: null
            },
            ctx
          )
        })
      } catch (error) {
        logger.warn(`Clearing default workspace environment from plugin "${pluginId}" failed`, error as Error)
      }
    }
  }

  listByWorkspace(workspaceId: string): {
    workspacePath: string
    environments: AgentWorkspaceEnvironmentEntity[]
  } {
    const workspace = agentWorkspaceService.getById(workspaceId, { includeSystem: true })
    if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
      return { workspacePath: workspace.path, environments: [] }
    }
    return {
      workspacePath: workspace.path,
      environments: agentWorkspaceEnvironmentService.listActiveByWorkspace(workspaceId)
    }
  }

  setSessionEnvironment(sessionId: string, environmentId: string | null): AgentSessionEntity {
    return agentSessionService.setEnvironment(sessionId, environmentId)
  }

  /** Concurrent calls with the same `operationId` share one provisioning run. */
  createSession(
    input: CreateWorkspaceEnvironmentSessionInput,
    onProgress?: (progress: WorkspaceEnvironmentProgress) => void
  ): Promise<AgentSessionEntity> {
    const existing = this.operations.get(input.operationId)
    if (existing) return existing.result
    const controller = new AbortController()
    const result = this.runCreateSession(input, controller.signal, onProgress).finally(() =>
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

  /** `excludeSessionId` is a session about to be deleted, so it does not count as using the environment. */
  async inspectRelease(
    environmentId: string,
    excludeSessionId?: string
  ): Promise<WorkspaceEnvironmentReleaseInspection> {
    const environment = this.getUnreleased(environmentId)
    const inUse = () =>
      agentWorkspaceEnvironmentService.isReleasing(environmentId) ||
      this.isInUse(environmentId, excludeSessionId) ||
      hasOtherClaims(environment) ||
      application.get('AgentWorkspaceStorageService').hasRemovalConflict(environment.path)
    const { pluginId, provisionerId } = environment
    const unavailable = () => ({ available: false, inUse: inUse(), pluginId, risks: [], options: [] })
    const resolved = this.findProvisioner(pluginId, provisionerId)
    if (!resolved) return unavailable()
    const state = await this.readState(environment.id, resolved)
    if (!state.ok) {
      logger.warn(`Workspace environment ${environmentId} has invalid provisioner state: ${state.message}`)
      return unavailable()
    }
    try {
      const { risks, options } = await application.get('PluginRegistryService').runPluginOperation(pluginId, (ctx) =>
        resolved.provider.inspectRelease(
          {
            path: environment.path,
            state: state.value
          },
          ctx
        )
      )
      return { available: true, inUse: inUse(), pluginId, risks: [...risks], options: [...options] }
    } catch (error) {
      if (error instanceof PluginError && error.code === PluginErrorCode.UNAVAILABLE) {
        return unavailable()
      }
      throw error
    }
  }

  /**
   * Releases an environment that has zero remaining session references.
   * `keepFiles` only stops tracking it and leaves the directory to the user;
   * otherwise the provisioner removes it, refusing reported risks unless `force`.
   */
  async release(
    environmentId: string,
    input: {
      readonly keepFiles: boolean
      readonly force: boolean
      readonly options: Readonly<Record<string, boolean>>
      readonly confirmedRisks?: readonly WorkspaceEnvironmentReleaseRisk[]
    }
  ): Promise<void> {
    const releaseReservation = agentWorkspaceEnvironmentService.acquireReleaseReservation(environmentId)
    if (!releaseReservation) {
      throw new IpcError(WorkspaceEnvironmentErrorCode.IN_USE, 'Workspace environment is currently being released')
    }
    let pathReservation: ReturnType<AgentWorkspaceStorageService['reserveRemovalPath']> | undefined
    try {
      const environment = this.getUnreleased(environmentId)
      if (this.isInUse(environmentId)) {
        throw new IpcError(WorkspaceEnvironmentErrorCode.IN_USE, 'Workspace environment still has active sessions')
      }
      const { pluginId, provisionerId } = environment
      if (!input.keepFiles) {
        if (hasOtherClaims(environment)) {
          throw new IpcError(WorkspaceEnvironmentErrorCode.IN_USE, 'Workspace environment directory has another claim')
        }
        try {
          pathReservation = application.get('AgentWorkspaceStorageService').reserveRemovalPath(environment.path)
        } catch (cause) {
          throw new IpcError(WorkspaceEnvironmentErrorCode.IN_USE, 'Workspace environment directory is in use', {
            cause
          })
        }
        const resolved = this.findProvisioner(pluginId, provisionerId)
        if (!resolved) {
          throw new IpcError(
            WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND,
            `Provisioner "${pluginId}:${provisionerId}" is not available`
          )
        }
        const registry = application.get('PluginRegistryService')
        const stored = await this.readState(environment.id, resolved)
        if (!stored.ok) throw new IpcError(IpcErrorCode.VALIDATION_FAILED, stored.message)
        const state = stored.value
        try {
          await registry.runPluginOperation(pluginId, async (ctx) => {
            if (!input.force || input.confirmedRisks !== undefined) {
              const { risks } = await resolved.provider.inspectRelease(
                {
                  path: environment.path,
                  state
                },
                ctx
              )
              const confirmed =
                input.force &&
                (input.confirmedRisks === undefined || areReleaseRisksConfirmed(risks, input.confirmedRisks))
              if (risks.length > 0 && !confirmed) {
                throw new IpcError(WorkspaceEnvironmentErrorCode.RELEASE_RISKS, 'Releasing would lose work', { risks })
              }
            }
            const assertCurrent = () => {
              ctx.signal.throwIfAborted()
              if (this.findProvisioner(pluginId, provisionerId)?.provider !== resolved.provider) {
                throw new IpcError(WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND, 'Workspace provisioner changed')
              }
              if (!pathReservation?.isCurrent() || this.isInUse(environmentId) || hasOtherClaims(environment)) {
                throw new IpcError(
                  WorkspaceEnvironmentErrorCode.IN_USE,
                  'Workspace environment acquired a new reference'
                )
              }
            }
            assertCurrent()
            await resolved.provider.release(
              {
                path: environment.path,
                state,
                force: input.force,
                assertCurrent,
                options: input.options
              },
              ctx
            )
          })
        } catch (error) {
          if (error instanceof PluginError && error.code === PluginErrorCode.UNAVAILABLE) {
            throw new IpcError(
              WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND,
              `Provisioner "${pluginId}:${provisionerId}" is not available`
            )
          }
          throw error
        }
      }
      const released = application
        .get('DbService')
        .withWriteTx((tx) => agentWorkspaceEnvironmentService.markReleasedTx(tx, environmentId))
      if (released) this.notifyReleased(environmentId, environment.workspaceId)
    } finally {
      pathReservation?.()
      releaseReservation()
    }
  }

  /**
   * After sessions are purged: release environments left without sessions
   * whose provisioner reports no risks. Sweeps run one at a time.
   */
  releaseUnreferenced(environmentIds?: readonly string[]): Promise<void> {
    const scope = environmentIds ? [...new Set(environmentIds)] : undefined
    if (scope && scope.length === 0) return this.releaseSweep
    this.releaseSweep = this.releaseSweep.then(() => this.sweepUnreferenced(scope))
    return this.releaseSweep
  }

  private async sweepUnreferenced(environmentIds?: readonly string[]): Promise<void> {
    let environments: AgentWorkspaceEnvironmentEntity[]
    try {
      environments = agentWorkspaceEnvironmentService.listUnreferenced(environmentIds)
    } catch (error) {
      logger.warn('Listing unreferenced workspace environments failed', error as Error)
      return
    }
    for (const environment of environments) {
      try {
        const inspection = await this.inspectRelease(environment.id)
        if (!inspection.available || inspection.inUse || inspection.risks.length > 0) continue
        const options = Object.fromEntries(inspection.options.map((option) => [option.id, option.defaultChecked]))
        await this.release(environment.id, { keepFiles: false, force: false, options })
      } catch (error) {
        logger.warn(`Automatic release of workspace environment ${environment.id} failed`, error as Error)
      }
    }
  }

  private async runCreateSession(
    input: CreateWorkspaceEnvironmentSessionInput,
    signal: AbortSignal,
    onProgress?: (progress: WorkspaceEnvironmentProgress) => void
  ): Promise<AgentSessionEntity> {
    const workspace = agentWorkspaceService.getById(input.workspaceId, { includeSystem: true })
    if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Workspace environments are only supported for user projects')
    }
    if (input.sessionId) {
      agentSessionService.assertEmptySession(input.sessionId)
      const session = agentSessionService.getById(input.sessionId)
      if (session.workspaceId !== workspace.id) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          `Session ${input.sessionId} does not belong to workspace ${workspace.id}`
        )
      }
    }
    const resolved = this.findProvisioner(input.pluginId, input.provisionerId)
    if (!resolved) {
      throw new IpcError(
        WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND,
        `Provisioner "${input.pluginId}:${input.provisionerId}" is not available`
      )
    }
    const { provider: provisioner } = resolved
    const options = await validateProvisionerInput(provisioner.optionsSchema, input.options)
    if (!options.ok) throw new IpcError(IpcErrorCode.VALIDATION_FAILED, options.message)

    const registry = application.get('PluginRegistryService')
    const targetSessionId = input.sessionId ?? uuidv4()
    const pathReservations: Array<() => void> = []
    try {
      await registry.runPluginOperation(
        input.pluginId,
        async (ctx) => {
          let provisioned: Awaited<ReturnType<AgentWorkspaceProvisioner['provision']>>
          try {
            provisioned = await provisioner.provision(
              {
                workspaceId: workspace.id,
                parentPath: workspace.path,
                options: options.value,
                reserveDirectory: (directory) => {
                  const parsed = AbsoluteFilePathSchema.safeParse(directory.trim())
                  if (!parsed.success) {
                    throw new IpcError(
                      IpcErrorCode.VALIDATION_FAILED,
                      'Reserved environment directory must be an absolute path'
                    )
                  }
                  pathReservations.push(
                    application.get('AgentWorkspaceStorageService').reserveEnvironmentPath(path.resolve(parsed.data))
                  )
                },
                onProgress:
                  onProgress ??
                  ((progress) =>
                    application
                      .get('IpcApiService')
                      .broadcast('agent.workspace.environment.progress', { operationId: input.operationId, progress }))
              },
              ctx
            )
          } catch (error) {
            if (signal.aborted) {
              throw new IpcError(
                WorkspaceEnvironmentErrorCode.CANCELLED,
                'Workspace environment creation was cancelled'
              )
            }
            if (ctx.signal.aborted) {
              throw new IpcError(
                WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND,
                `Provisioner "${input.pluginId}:${input.provisionerId}" is not available`
              )
            }
            throw error
          }

          const rollback = async () => {
            try {
              // Give compensating cleanup a non-aborted signal while the registry holds plugin handles live.
              await provisioner.rollback(
                { path: provisioned.path, state: provisioned.state },
                { ...ctx, signal: new AbortController().signal }
              )
            } catch (error) {
              logger.error(`Rollback of provisioned workspace environment ${provisioned.path} failed`, error as Error)
              throw new IpcError(WorkspaceEnvironmentErrorCode.ROLLBACK_FAILED, 'Workspace environment cleanup failed')
            }
          }
          if (signal.aborted) {
            await rollback()
            throw new IpcError(WorkspaceEnvironmentErrorCode.CANCELLED, 'Workspace environment creation was cancelled')
          }
          if (ctx.signal.aborted) {
            await rollback()
            throw new IpcError(
              WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND,
              `Provisioner "${input.pluginId}:${input.provisionerId}" is not available`
            )
          }

          try {
            const state = await validateProvisionerInput(provisioner.stateSchema, provisioned.state)
            if (!state.ok) throw new Error(`Provisioner returned invalid state: ${state.message}`)
            if (signal.aborted) {
              throw new IpcError(
                WorkspaceEnvironmentErrorCode.CANCELLED,
                'Workspace environment creation was cancelled'
              )
            }
            if (ctx.signal.aborted) {
              throw new IpcError(
                WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND,
                `Provisioner "${input.pluginId}:${input.provisionerId}" is not available`
              )
            }
            const intents = (provisioned.entityWrites ?? []).map(
              (intent) => ({ pluginId: input.pluginId, intent }) as const
            )
            application.get('DbService').withWriteTx((tx) => {
              const environment = agentWorkspaceEnvironmentService.createTx(tx, {
                workspaceId: workspace.id,
                pluginId: input.pluginId,
                provisionerId: provisioner.id,
                provisionerStateJson: JSON.stringify(state.value),
                path: provisioned.path,
                name: provisioned.name
              })
              if (input.sessionId) {
                agentSessionService.setEnvironmentTx(tx, input.sessionId, environment.id)
              } else {
                agentSessionService.createTx(
                  tx,
                  targetSessionId,
                  {
                    agentId: input.agentId,
                    name: input.name,
                    ...(input.model !== undefined ? { model: input.model } : {}),
                    workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: workspace.id }
                  },
                  'conversation',
                  Date.now(),
                  null,
                  null,
                  environment.id
                )
              }
              if (intents.length > 0) {
                pluginStorageService.applyEntityWriteIntentsTx(
                  tx,
                  {
                    'created-session': targetSessionId,
                    'created-workspace': workspace.id,
                    'created-environment': environment.id
                  },
                  intents
                )
              }
            })
          } catch (error) {
            await rollback()
            throw error
          }
        },
        signal
      )
    } catch (error) {
      if (error instanceof PluginError && error.code === PluginErrorCode.UNAVAILABLE) {
        throw new IpcError(
          WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND,
          `Provisioner "${input.pluginId}:${input.provisionerId}" is not available`
        )
      }
      throw error
    } finally {
      for (const releaseReservation of pathReservations.reverse()) {
        releaseReservation()
      }
    }
    if (input.sessionId) {
      agentSessionService.notifyEnvironmentUpdated(input.sessionId)
    } else {
      agentSessionService.notifyReadModelChange([targetSessionId], 'membership')
    }
    application.get('IpcApiService').broadcast('agent.workspace.environment.changed', { workspaceId: workspace.id })
    return agentSessionService.getById(targetSessionId)
  }

  /** Obtains an optional display label from the owning provisioner without exposing opaque state to the host. */
  async describeEnvironmentLabel(
    environmentId: string,
    pluginId: string,
    provisionerId: string
  ): Promise<string | null> {
    const resolved = this.findProvisioner(pluginId, provisionerId)
    if (!resolved?.provider.describeState) return null
    const state = await this.readState(environmentId, resolved)
    if (!state.ok) return null
    try {
      const label = resolved.provider.describeState(state.value)?.label
      return typeof label === 'string' && label.trim() ? label.trim() : null
    } catch {
      return null
    }
  }

  private findProvisioner(pluginId: string, provisionerId: string): ResolvedProvisioner | undefined {
    const provider = application
      .get('PluginRegistryService')
      .getProvider(agentWorkspaceProvisionerToken, provisionerId, pluginId)
    return provider && { pluginId, provider }
  }

  private getUnreleased(environmentId: string): AgentWorkspaceEnvironmentEntity {
    const environment = agentWorkspaceEnvironmentService.getById(environmentId)
    if (environment.releasedAt !== null) {
      throw new IpcError(
        IpcErrorCode.VALIDATION_FAILED,
        `Workspace environment ${environmentId} has already been released`
      )
    }
    return environment
  }

  private readState(environmentId: string, { provider }: ResolvedProvisioner) {
    const stored = agentWorkspaceEnvironmentService.getProvisionerState(environmentId)
    return validateProvisionerInput(provider.stateSchema, stored)
  }

  /** Owned cascade descendants are deleted with `excludeSessionId`, so they do not keep the environment in use. */
  private isInUse(environmentId: string, excludeSessionId?: string): boolean {
    const usage = agentWorkspaceEnvironmentService.listSessionUsage(environmentId)
    if (!excludeSessionId) return usage.length > 0
    const excludedIds = new Set([excludeSessionId])
    let added = true
    while (added) {
      added = false
      for (const row of usage) {
        if (row.ownerSessionId && excludedIds.has(row.ownerSessionId) && !excludedIds.has(row.id)) {
          excludedIds.add(row.id)
          added = true
        }
      }
    }
    return usage.some(({ id }) => !excludedIds.has(id))
  }

  private notifyReleased(environmentId: string, workspaceId: string | null): void {
    const sessionIds = agentWorkspaceEnvironmentService.listSessionUsage(environmentId).map((session) => session.id)
    if (sessionIds.length > 0) agentSessionService.notifyReadModelChange(sessionIds, 'projection')
    const ipc = application.get('IpcApiService')
    if (workspaceId) {
      ipc.broadcast('agent.workspace.environment.changed', { workspaceId })
    }
    ipc.broadcast('app.local_storage.changed', { reason: 'environment_released' })
    logger.info(`Released workspace environment ${environmentId}`)
  }
}

function serializeReleaseRisk(risk: WorkspaceEnvironmentReleaseRisk): string {
  const sortedParams = risk.params
    ? Object.keys(risk.params)
        .sort()
        .map((key) => [key, risk.params![key]] as const)
    : undefined
  return JSON.stringify([risk.messageKey, sortedParams])
}

function areReleaseRisksConfirmed(
  current: readonly WorkspaceEnvironmentReleaseRisk[],
  confirmed: readonly WorkspaceEnvironmentReleaseRisk[]
): boolean {
  const remaining = new Map<string, number>()
  for (const risk of confirmed) {
    const key = serializeReleaseRisk(risk)
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  for (const risk of current) {
    const key = serializeReleaseRisk(risk)
    const count = remaining.get(key) ?? 0
    if (count === 0) return false
    remaining.set(key, count - 1)
  }
  return true
}

async function validateProvisionerInput<T>(
  schema: StandardSchemaV1<unknown, T>,
  value: unknown
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }> {
  const result = await schema['~standard'].validate(value)
  if (result.issues) return { ok: false, message: result.issues.map((issue) => issue.message).join('; ') }
  return { ok: true, value: result.value }
}

export const workspaceEnvironmentService = new WorkspaceEnvironmentService()
