import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { hasPendingRestore } from '@data/db/restore/restoreJournal'
import type { DbOrTx } from '@data/db/types'
import { agentService, BuiltinAgentAlreadyActiveError } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { type ArchivedSystemWorkspacesHook, agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { agentTaskService } from '@data/services/AgentTaskService'
import {
  evictAgentWorkbenchTabGroups,
  initAgentWorkbenchTabGroupsStore
} from '@data/services/agentWorkbenchTabGroupsStore'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { prepareAgentSessionWorkspaceDirectory } from '@main/ai/runtime/agentSessionWorkspace'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { protectLocalAgentEnvironment } from '@main/services/localAgentCredentials'
import { terminalConversationId } from '@main/services/terminal/contracts'
import {
  AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY,
  AGENT_SESSION_TASK_EVENTS_CACHE_KEY
} from '@shared/ai/agentSessionBackgroundTasks'
import { AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY } from '@shared/ai/agentSessionContextUsage'
import { AGENT_SESSION_COST_CACHE_KEY } from '@shared/ai/agentSessionCost'
import { AGENT_SESSION_FOLLOWUPS_CACHE_KEY } from '@shared/ai/agentSessionFollowups'
import { AGENT_SESSION_GOAL_CACHE_KEY } from '@shared/ai/agentSessionGoal'
import { AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY } from '@shared/ai/agentSessionRuntimeControls'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { LocalAgentLaunchSettings } from '@shared/ai/localAgent'
import { DataApiError, DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import {
  type AgentSessionEntity,
  getSessionWorkingDirectory,
  type ReusableAgentSessionPlaceholdersResponse,
  type ReuseOrCreateAgentSessionDto
} from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import { KeyedMutex } from '@shared/utils/async'

import { removeSessionSkillMounts } from '../runtime/localAgentSkillMount'
import {
  AGENT_WORKSPACE_ARCHIVE_QUEUE,
  ARCHIVE_SYSTEM_WORKSPACE_JOB_KEY_PREFIX
} from './agentArchiveWorkspaceJobHandler'
import { removeAgentDataDirectory } from './agentDataDirectory'
import {
  enqueueScopedAutoGc,
  isSweepableAgentDirectory,
  reclaimPurgedRuntimeSessions,
  sweepAgentOrphans
} from './agentOrphanSweep'
import { loadBuiltinAgentEnsureInput } from './ensureBuiltinAgent'
import { workspaceEnvironmentService } from './WorkspaceEnvironmentService'

const logger = loggerService.withContext('AgentLifecycleService')
const RETRY_AGENT_SESSION_ARCHIVE = Symbol('retry-agent-session-archive')

function resumeTokensForDeletedSessions(
  ids: readonly string[],
  tokensBySession: Map<string, Set<string>>
): Set<string> {
  return new Set(ids.flatMap((id) => [...(tokensBySession.get(id) ?? [])]))
}

export interface AddBackAssistantResult {
  agentId: string
  outcome: 'existing' | 'restored' | 'created'
}

export class AgentSessionArchiveBusyError extends Error {
  constructor(readonly sessionIds: string[]) {
    super(`Cannot archive Agent Sessions with unsettled work: ${sessionIds.join(', ')}`)
    this.name = 'AgentSessionArchiveBusyError'
  }
}

export class AgentLifecyclePausedError extends Error {
  constructor() {
    super('Agent lifecycle writes are paused')
    this.name = 'AgentLifecyclePausedError'
  }
}

@Injectable('AgentLifecycleService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'AgentJobsService',
  'AgentImportService',
  'AgentSessionDeliveryService',
  'AgentDelegationService',
  'AgentSessionRuntimeService',
  'AiStreamManager',
  'ChannelManager',
  'PluginRegistryService',
  'TerminalService',
  'AgentWorkspaceStorageService'
])
export class AgentLifecycleService extends BaseService {
  private readonly agentLocks = new KeyedMutex()
  private readonly sessionLocks = new KeyedMutex()
  private readonly builtinRoleLocks = new KeyedMutex()
  private readonly ingressHolds = new Set<symbol>()
  private readonly inFlight = new Map<Promise<unknown>, string>()
  private isShuttingDown = false

  protected override onInit(): void {
    this.isShuttingDown = false
    // The Claude runtime owns workspace recovery; the data layer only holds the hook. It is loaded
    // here rather than imported so this module does not drag the whole Claude runtime into every
    // consumer of the lifecycle service.
    void import('@main/ai/runtime/claudeCode')
      .then(async ({ recoverClaudeWorkspaceHistory }) => {
        const { registerClaudeWorkspaceRecovery } = await import('@data/services/AgentSessionService')
        registerClaudeWorkspaceRecovery(recoverClaudeWorkspaceHistory)
      })
      .catch((error) => logger.error('Failed to register Claude workspace recovery', error as Error))
    this.registerDisposable(initAgentWorkbenchTabGroupsStore())
    this.registerDisposable(
      application
        .get('PluginRegistryService')
        .registerProtectedDataPathsProvider((pluginId) =>
          agentWorkspaceEnvironmentService.listAllByPlugin(pluginId).map((env) => env.path)
        )
    )
  }

  protected override onReady(): void {
    application.get('DbService').withWriteTx((tx) => this.reconcileSchedulesTx(tx))
    agentSessionContextService.setReclaimableObserver((targets) => enqueueScopedAutoGc(targets))
  }

  protected override async onStop(): Promise<void> {
    this.isShuttingDown = true
    agentSessionContextService.setReclaimableObserver(undefined)
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight.keys()])
  }

  /**
   * Reassign a settled Session to another Agent without mutating existing contexts, checkpoints, or messages.
   * Keeps warm live runtime connections intact so A -> B (no send) -> A stays warm; actual harness cutover
   * waits for the next committed turn.
   */
  reassignSession(sessionId: string, { agentId }: { agentId: string }): Promise<AgentSessionEntity> {
    return this.runOperation('reassign-session:' + sessionId, () =>
      this.sessionLocks.runExclusive(sessionId, async () => {
        const current = agentSessionService.getConversationById(sessionId)
        if (agentId === current.agentId) return current
        const targetAgent = agentService.getAgent(agentId)
        if (!targetAgent) throw DataApiErrorFactory.notFound('Agent', agentId)

        const runtimeService = application.isReady() ? application.get('AgentSessionRuntimeService') : undefined
        if (runtimeService?.getSessionBusyState?.(sessionId, { scope: 'teardown' }).busy) {
          throw DataApiErrorFactory.resourceLocked('Agent session', sessionId, 'an active turn or queued input')
        }
        if (agentSessionMessageService.hasUnsettledWork(sessionId)) {
          throw DataApiErrorFactory.resourceLocked('Agent session', sessionId, 'unsettled work')
        }

        const updated = agentSessionService.update(sessionId, { agentId })
        if (application.isReady()) {
          const cache = application.get('CacheService')
          cache.deleteShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId))
          cache.deleteShared(AGENT_SESSION_GOAL_CACHE_KEY(sessionId))
          cache.deleteShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId))
          cache.deleteShared(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(sessionId))
          cache.deleteShared(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(sessionId))
          cache.deleteShared(AGENT_SESSION_TASK_EVENTS_CACHE_KEY(sessionId))
          cache.deleteShared(AGENT_SESSION_COST_CACHE_KEY(sessionId))
          cache.deleteShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(buildAgentSessionTopicId(sessionId)))
        }
        return updated
      })
    )
  }

  archiveAgent(agentId: string, options: { archiveSessions: boolean }) {
    return this.runOperation('archive-agent:' + agentId, () =>
      this.agentLocks.runExclusive(agentId, () => this.deleteAgentInternal(agentId, options.archiveSessions, false))
    )
  }

  purgeAgent(agentId: string) {
    return this.runOperation('purge-agent:' + agentId, () =>
      this.agentLocks.runExclusive(agentId, () => this.deleteAgentInternal(agentId, false, true))
    )
  }

  deleteActiveAgentPermanently(agentId: string, deleteSessions: boolean) {
    return this.runOperation('delete-active-agent:' + agentId, () =>
      this.agentLocks.runExclusive(agentId, () => this.deleteAgentInternal(agentId, deleteSessions, true, 'active'))
    )
  }

  restoreAgent(agentId: string, launchSettings?: LocalAgentLaunchSettings) {
    return this.runOperation('restore-agent:' + agentId, () =>
      this.agentLocks.runExclusive(agentId, () =>
        this.withOperationLocks(agentSessionService.listIdsByAgent(agentId), async () => {
          // Refuse before any archived workspace is unpacked; the write transaction checks again.
          agentService.assertBuiltinRoleAvailableTx(application.get('DbService').getDb(), agentId)
          const workspaces = agentSessionService
            .listSystemWorkspaceSessions(agentSessionService.listIdsByAgent(agentId))
            .filter((workspace) => workspace.deletedAt !== null && workspace.deletedAt === workspace.agentDeletedAt)
          const archiveHold = this.acquireWorkspaceArchiveHold(workspaces)
          try {
            await this.settlePendingWorkspaceArchives(workspaces)
            const retained = agentSessionService.listActiveIdsByAgent(agentId, { sessionTypes: ['conversation'] })
            for (const id of [...retained, ...agentSessionService.listIdsTrashedWithAgent(agentId)])
              await application.get('TerminalService').prepareReopenConversation(terminalConversationId.parse(id))
            const { agent, scheduleIds, restoredSessionIds, cascadedAgentIds } = await application
              .get('AgentWorkspaceStorageService')
              .restoreWorkspaces(
                workspaces,
                () => {
                  const settings = launchSettings && protectLocalAgentEnvironment(launchSettings, agentId)
                  return application.get('DbService').withWriteTx((tx) => {
                    const {
                      agent,
                      restoredSessionIds,
                      cascadedAgentIds = [],
                      cascadedScheduleIds = []
                    } = agentService.restoreAgentTx(tx, agentId, settings)
                    const enabled = agent.type !== 'local' || agent.localRuntime?.enabled
                    return {
                      agent,
                      restoredSessionIds,
                      cascadedAgentIds,
                      scheduleIds: [
                        ...new Set([
                          ...agentTaskService.setOwnerStateTx(tx, agentId, enabled ? 'active' : 'trashed', Date.now())
                            .scheduleIds,
                          ...cascadedScheduleIds
                        ])
                      ]
                    }
                  })
                },
                this.quiesceWorkspace
              )
            // Cancel the queued packs only after activation committed (see
            // restoreSession; issue #21645).
            await this.cancelQueuedWorkspaceArchives(workspaces, 'Workspace restored before its archive ran')
            for (const id of new Set([...retained, ...restoredSessionIds])) {
              await application.get('TerminalService').reopenConversation(terminalConversationId.parse(id))
            }
            this.syncSchedules(scheduleIds)
            application.get('ChannelManager').reconcileAgent(agentId)
            for (const siblingId of cascadedAgentIds) {
              application.get('ChannelManager').reconcileAgent(siblingId)
            }
            agentSessionService.notifyReadModelChange(restoredSessionIds, 'membership')
            agentService.notifyReadModelChange([agentId], 'membership')
            if (cascadedAgentIds.length > 0) {
              agentService.notifyReadModelChange(cascadedAgentIds, 'projection')
              agentService.notifyLocalCascadeUpdated(
                cascadedAgentIds,
                agent.type !== 'local' || Boolean(agent.localRuntime?.enabled)
              )
            }
            return agent
          } finally {
            archiveHold?.dispose()
          }
        })
      )
    )
  }

  /**
   * Make Cherry Assistant active again: return the active one, else restore the most recently
   * archived one, else create one. `createSession` adds an empty session to a created Assistant,
   * for callers that do not start a session themselves.
   */
  addBackAssistant({ createSession }: { createSession: boolean }): Promise<AddBackAssistantResult> {
    const role = BUILTIN_AGENT_ROLE.ASSISTANT
    return this.runOperation('add-back-assistant', () =>
      this.builtinRoleLocks.runExclusive(role, async () => {
        const defaults = loadBuiltinAgentEnsureInput(role)
        const sessionId = createSession ? uuidv4() : undefined
        const found = application.get('DbService').withWriteTx((tx) => {
          const active = agentService.findBuiltinAgentByRoleTx(tx, role)
          if (active) return { outcome: 'existing' as const, agentId: active.id }
          const archivedId = agentService.findLatestArchivedBuiltinAgentIdTx(tx, role)
          if (archivedId) return { outcome: 'restored' as const, agentId: archivedId }

          const { agent } = agentService.ensureBuiltinAgentTx(tx, defaults)
          if (sessionId) {
            agentSessionService.createTx(tx, sessionId, {
              agentId: agent.id,
              name: '',
              workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
            })
          }
          return { outcome: 'created' as const, agentId: agent.id, agent }
        })

        if (found.outcome === 'created') {
          agentService.emitAgentCreated(found.agent)
          if (sessionId) agentSessionService.notifyReadModelChange([sessionId], 'membership')
        } else if (found.outcome === 'restored') {
          try {
            await this.restoreAgent(found.agentId)
          } catch (error) {
            // A restore from the Recycle Bin can win while this one waits for the Agent's lock.
            const lostRace =
              error instanceof BuiltinAgentAlreadyActiveError ||
              (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND)
            const active = lostRace && agentService.findBuiltinAgentByRoleTx(application.get('DbService').getDb(), role)
            if (!active) throw error
            return { agentId: active.id, outcome: 'existing' }
          }
        }
        return { agentId: found.agentId, outcome: found.outcome }
      })
    )
  }

  /**
   * Delete a task: its run sessions permanently and, with `deleteConversations`, its related
   * conversations to the Recycle Bin, then the schedule, whose audit records and conversation links
   * cascade. Otherwise its conversations stay as they are, no longer linked to the task.
   */
  deleteTaskWithSessions(
    taskId: string,
    options: { deleteConversations?: boolean; onAdmitted?: () => Promise<void> } = {}
  ) {
    return this.runOperation('delete-task:' + taskId, async () => {
      const taskSessionIds = () =>
        options.deleteConversations ? agentTaskService.listRelatedConversationIds(taskId) : []
      return this.withStableSessions(
        taskSessionIds,
        async (stableSessionIds) => {
          await options.onAdmitted?.()
          const runSessionIds = agentSessionService.listTaskSessionIds(taskId)
          if (runSessionIds.length > 0) await this.deleteSessionsInternal(runSessionIds, true, 'active', true, true)
          await Promise.all(
            stableSessionIds.map((id) => application.get('AgentSessionRuntimeService').closeSessionForArchive(id))
          )
          const hasSystemWorkspaces = agentSessionService.listSystemWorkspaceSessions(stableSessionIds).length > 0
          const archiveHold = hasSystemWorkspaces
            ? application.get('JobManager').suspendQueue(AGENT_WORKSPACE_ARCHIVE_QUEUE)
            : undefined
          try {
            const result = application.get('DbService').withWriteTx((tx) => {
              const linkedSessionIds = agentTaskConversationService.listLinkedSessionIdsTx(tx, taskId)
              const trashed = agentSessionService.trashByIdsTx(tx, stableSessionIds, {
                onArchivedSystemWorkspacesTx: this.enqueueWorkspaceArchivesTx
              })
              const deleted = agentTaskService.deleteScheduleTx(tx, taskId)
              return { ...trashed, deleted, linkedSessionIds }
            })
            this.syncSchedules([taskId])
            agentSessionService.notifyReadModelChange(result.trashedIds, 'membership')
            agentSessionService.notifySessionsDeleted(result.trashedIds, false)
            if (result.deleted) {
              const trashedSet = new Set(result.trashedIds)
              for (const sessionId of result.linkedSessionIds) {
                if (!trashedSet.has(sessionId)) {
                  agentSessionService.notifySessionUpdated(sessionId, false)
                }
              }
            }
            // An archived conversation can be another task's bound conversation, which it leaves.
            agentTaskService.notifyReadModelChange(result.taskScheduleIds)
            await this.finishDeletion(result.trashedIds, result.deliveryResults)
            return result.deleted
          } finally {
            archiveHold?.dispose()
          }
        },
        // Conversations the user chose to delete are archived like any other: one still replying blocks it.
        false
      )
    })
  }

  archiveSessions(ids: string[]): Promise<{ deletedIds: string[] }> {
    return this.runOperation('archive-sessions:' + ids.join(','), async () => {
      const { deletedIds } = await this.deleteSessionsInternal([...new Set(ids)], false)
      return { deletedIds }
    })
  }

  archiveConversation(sessionId: string): Promise<{ deletedIds: string[]; deletedAt: string }> {
    return this.runOperation('archive-conversation:' + sessionId, async () => {
      agentSessionService.getConversationById(sessionId)
      const result = await this.deleteSessionsInternal([sessionId], false)
      if (!result.deletedIds.includes(sessionId)) {
        throw DataApiErrorFactory.notFound('Session', sessionId)
      }
      const deletedAt =
        result.deletedAt != null
          ? new Date(result.deletedAt).toISOString()
          : (agentSessionService.getDeletedAt(sessionId) ?? new Date().toISOString())
      return { deletedIds: result.deletedIds, deletedAt }
    })
  }

  purgeSessions(ids: string[]): Promise<{ deletedIds: string[] }> {
    return this.runOperation('purge-sessions:' + ids.join(','), async () => {
      const { deletedIds } = await this.deleteSessionsInternal([...new Set(ids)], true)
      return { deletedIds }
    })
  }

  deleteActiveSessionsPermanently(ids: string[]): Promise<{ deletedIds: string[] }> {
    return this.runOperation('delete-active-sessions:' + ids.join(','), async () => {
      const { deletedIds } = await this.deleteSessionsInternal([...new Set(ids)], true, 'active')
      return { deletedIds }
    })
  }

  async retryWorkspaceCleanup(id: string): Promise<{ status: 'confirmed' | 'unconfirmed' | 'unavailable' }> {
    const storage = application.get('AgentWorkspaceStorageService')
    const record = storage.listUnconfirmedUsage().find((item) => item.id === id)
    if (!record) return { status: 'confirmed' }
    const owner = record.owner
    if (owner.kind === 'runtime' && (await application.get('AgentSessionRuntimeService').retryWorkspaceCleanup(id))) {
      storage.releaseUsage(id)
      return { status: 'confirmed' }
    }
    if (owner.kind === 'terminal') {
      const terminal = application.get('TerminalService')
      const resource = terminal
        .list(terminalConversationId.parse(record.sessionId))
        .find((item) => item.id === owner.resourceId && item.host.generation === owner.generation)
      if (!resource) return { status: 'unavailable' }
      const receipt = await terminal.mutate(
        { host: resource.host, id: resource.id },
        {
          kind: 'stop',
          id: resource.id,
          actor: { kind: 'user' },
          controlRevision: resource.controlRevision,
          cancelRevision: resource.cancelRevision,
          reason: 'user'
        },
        crypto.randomUUID()
      )
      if (receipt.kind !== 'resource' || receipt.resource.cleanup !== 'confirmed') return { status: 'unconfirmed' }
      storage.releaseUsage(id)
      return { status: 'confirmed' }
    }
    return { status: 'unavailable' }
  }

  createUserTerminal(input: {
    sessionId: string
    shell: 'default' | 'posix' | 'bash' | 'powershell'
    operationId: string
  }) {
    return this.runOperation('create-user-terminal:' + input.sessionId, async () => {
      const session = agentSessionService.getById(input.sessionId)
      const terminal = application.get('TerminalService')
      const revision = terminal.workspaceRevision(input.sessionId)
      return terminal.createUserTerminal(
        input.sessionId,
        getSessionWorkingDirectory(session),
        input.shell,
        input.operationId,
        revision,
        () => prepareAgentSessionWorkspaceDirectory(session)
      )
    })
  }

  setSessionWorkspace(id: string, source: AgentSessionWorkspaceSource) {
    return this.runOperation('set-session-workspace:' + id, () =>
      this.sessionLocks.runExclusive(id, async () => {
        const current = agentSessionService.getConversationById(id)
        const unchanged =
          source.type === 'system'
            ? current.workspace.type === 'system'
            : current.workspace.type === 'user' && current.workspaceId === source.workspaceId
        if (unchanged) {
          agentSessionService.assertWorkspaceChangeAllowed(id)
          return current
        }
        // Probing the bound folder and the conversation's native history can touch a stalled mount, so
        // it happens before the change is attempted; a missing folder is the one case that unlocks a
        // started conversation.
        const preflight = await agentSessionService.prepareWorkspaceRecovery(id, source)
        if (preflight.currentAccessible) agentSessionService.assertWorkspaceChangeAllowed(id)
        return application
          .get('AgentSessionRuntimeService')
          .changeWorkspace(id, () =>
            application
              .get('TerminalService')
              .changeWorkspace(id, () => agentSessionService.setWorkspace(id, source, preflight))
          )
      })
    )
  }

  /** Delete task run sessions. Nobody is asked about their environments, so unreferenced ones are released. */
  deleteRunSessionsPermanently(ids: string[]) {
    return this.runOperation('delete-run-sessions:' + ids.join(','), () =>
      this.deleteSessionsInternal([...new Set(ids)], true, 'active', false, true)
    )
  }

  restoreSession(id: string) {
    return this.runOperation('restore-session:' + id, () =>
      this.sessionLocks.runExclusive(id, () => this.restoreSessionUnlocked(id))
    )
  }

  restoreConversation(sessionId: string) {
    return this.runOperation('restore-conversation:' + sessionId, () =>
      this.sessionLocks.runExclusive(sessionId, () => {
        agentSessionService.assertRestorableConversation(sessionId)
        return this.restoreSessionUnlocked(sessionId, { requireActiveAgent: true })
      })
    )
  }

  private async restoreSessionUnlocked(id: string, options?: { requireActiveAgent?: boolean }) {
    const workspaces = agentSessionService
      .listSystemWorkspaceSessions([id])
      .filter((workspace) => workspace.deletedAt !== null)
    const archiveHold = this.acquireWorkspaceArchiveHold(workspaces)
    try {
      await this.settlePendingWorkspaceArchives(workspaces)
      await application.get('TerminalService').prepareReopenConversation(terminalConversationId.parse(id))
      const restored = await application
        .get('AgentWorkspaceStorageService')
        .restoreWorkspaces(
          workspaces,
          () => (options ? agentSessionService.restore(id, options) : agentSessionService.restore(id)),
          this.quiesceWorkspace
        )
      // Cancel the queued packs only after activation committed: a rollback
      // leaves them replayable so the still-archived session packs later
      // (issue #21645).
      await this.cancelQueuedWorkspaceArchives(workspaces, 'Workspace restored before its archive ran')
      await application.get('TerminalService').reopenConversation(terminalConversationId.parse(id))
      return restored
    } finally {
      archiveHold?.dispose()
    }
  }

  archiveAgentSessions(agentId: string) {
    return this.runOperation('archive-agent-sessions:' + agentId, () =>
      this.agentLocks.runExclusive(agentId, () => this.deleteAgentSessionsInternal(agentId))
    )
  }

  deleteWorkspace(workspaceId: string) {
    return this.runOperation('delete-workspace:' + workspaceId, () => this.deleteWorkspaceInternal(workspaceId))
  }

  reuseOrCreateSession(input: ReuseOrCreateAgentSessionDto) {
    return this.runOperation('reuse-or-create:' + input.agentId, () => this.reuseOrCreateSessionInternal(input))
  }

  purgeExpiredSessions(cutoffMs: number, limit: number) {
    return this.runOperation('purge-expired-sessions', () => this.purgeExpiredSessionsInternal(cutoffMs, limit))
  }

  purgeExpiredAgents(cutoffMs: number, limit: number, options?: { cascadeCustomAcpOrphans?: boolean }) {
    const cascadeCustomAcpOrphans = options?.cascadeCustomAcpOrphans === true
    return this.runOperation('purge-expired-agents', async () => {
      const ids = agentService.listExpiredTrashIds(cutoffMs, limit, {
        skipProtectedBases: !cascadeCustomAcpOrphans
      })
      const purgedIds: string[] = []
      for (const id of ids) {
        const lockIds = cascadeCustomAcpOrphans
          ? agentService.listCascadeAgentIdsForDeletion(id, { permanent: true, cascadeCustomAcpOrphans: true }).sort()
          : [id]
        const acquire = (index: number): Promise<void> => {
          const current = lockIds[index]
          if (!current) {
            return (async () => {
              if (!agentService.isExpiredTrash(id, cutoffMs)) return
              try {
                const result = await this.deleteAgentInternal(id, false, true, 'trashed', {
                  cascadeCustomAcpOrphans
                })
                if (result.deleted) purgedIds.push(id)
              } catch (error) {
                if (!cascadeCustomAcpOrphans && error instanceof DataApiError && error.code === 'INVALID_OPERATION') {
                  logger.info('Skipping protected local runtime during Empty Archive', { agentId: id })
                  return
                }
                throw error
              }
            })()
          }
          return this.agentLocks.runExclusive(current, () => acquire(index + 1))
        }
        await acquire(0)
      }
      return { purgedIds, hasMore: ids.length === limit }
    })
  }

  reconcile() {
    return this.runOperation('reconcile-agent-schedules', () => {
      const ids = application.get('DbService').withWriteTx((tx) => this.reconcileSchedulesTx(tx))
      this.syncSchedules(ids)
      return ids.length
    })
  }

  sweepOrphans(signal?: AbortSignal) {
    return this.runOperation('sweep-agent-orphans', async () => {
      if (hasPendingRestore()) return sweepAgentOrphans(signal)
      for (const { id } of agentSessionService.listSystemWorkspaceSessions()) {
        signal?.throwIfAborted()
        await this.sessionLocks.runExclusive(id, async () => {
          for (const workspace of agentSessionService.listSystemWorkspaceSessions([id])) {
            // A workspace another live session uses stays as it is, whatever this session's state.
            const active = workspace.deletedAt === null || workspace.sharedWithLiveSession
            try {
              await application.get('AgentWorkspaceStorageService').reconcileWorkspace(
                workspace,
                active ? 'active' : 'archived',
                this.quiesceWorkspace,
                active
                  ? {}
                  : {
                      // AC6: the archive queue owns every pack. The sweep only
                      // enqueues, so firing during a batch archive never starts
                      // a third concurrent compression; the queued job retries.
                      pack: async () => this.enqueueWorkspaceArchive(workspace.id)
                    }
              )
            } catch (error) {
              logger.warn('Workspace storage operation retained for retry', { workspace: workspace.path, error })
            }
          }
        })
      }
      return sweepAgentOrphans(signal)
    })
  }

  pauseIngress(reason?: string): Disposable {
    const token = Symbol(reason)
    this.ingressHolds.add(token)
    const channelHold = application.get('ChannelManager').pause(reason)
    const importHold = application.get('AgentImportService').pause(reason)
    return {
      dispose: () => {
        if (!this.ingressHolds.delete(token)) return
        importHold.dispose()
        channelHold.dispose()
      }
    }
  }

  pauseExecution(reason?: string): Disposable {
    const delivery = application.get('AgentSessionDeliveryService').pause(reason)
    const runtime = application.get('AgentSessionRuntimeService').pause(reason)
    return {
      dispose: () => {
        runtime.dispose()
        delivery.dispose()
      }
    }
  }

  async drainIngress(options: { timeoutMs: number }): Promise<{ stragglerIds: string[] }> {
    const verdicts = await Promise.all([
      application.get('ChannelManager').drainInFlight(options),
      application.get('AgentImportService').drainInFlight(options),
      this.drainOperations(options)
    ])
    return { stragglerIds: verdicts.flatMap((verdict) => verdict.stragglerIds) }
  }

  async drainInFlight(options: { timeoutMs: number }): Promise<{ stragglerIds: string[] }> {
    const verdicts = await Promise.all([
      this.drainIngress(options),
      application.get('AgentSessionDeliveryService').drainInFlight(options),
      application.get('AgentSessionRuntimeService').drainInFlight(options)
    ])
    return { stragglerIds: verdicts.flatMap((verdict) => verdict.stragglerIds) }
  }

  listActiveWork(): Array<{ id: string; summary: string }> {
    return [
      ...[...this.inFlight.values()].map((id) => ({ id, summary: 'Agent lifecycle operation' })),
      ...application.get('ChannelManager').listActiveWork(),
      ...application.get('AgentImportService').listActiveWork(),
      ...application.get('AgentSessionDeliveryService').listActiveWork(),
      ...application.get('AgentSessionRuntimeService').listActiveWork()
    ]
  }

  private runOperation<T>(id: string, operation: () => T | Promise<T>): Promise<T> {
    if (this.isShuttingDown || this.ingressHolds.size > 0 || application.get('AiStreamManager').isWriteQuiesced) {
      return Promise.reject(new AgentLifecyclePausedError())
    }
    const work = Promise.resolve().then(operation)
    this.inFlight.set(work, id)
    void work.finally(() => this.inFlight.delete(work)).catch(() => {})
    return work
  }

  private async drainOperations({ timeoutMs }: { timeoutMs: number }): Promise<{ stragglerIds: string[] }> {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, timeoutMs)
    })
    try {
      await Promise.race([
        deadline,
        (async () => {
          while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight.keys()])
        })()
      ])
      return { stragglerIds: [...this.inFlight.values()] }
    } finally {
      clearTimeout(timeout)
    }
  }

  private syncSchedules(ids: string[]): void {
    for (const id of ids) application.get('JobManager').syncJobScheduleTimerById(id)
    agentTaskService.notifyReadModelChange(ids, 'membership')
  }

  private reconcileSchedulesTx(tx: DbOrTx): string[] {
    return agentTaskService.reconcileOwnerStatesTx(tx, Date.now()).scheduleIds
  }

  private async withOperationLocks<T>(ids: string[], operation: () => T | Promise<T>): Promise<T> {
    const releases: Array<() => void> = []
    try {
      for (const id of [...new Set(ids)].sort()) releases.push(await this.sessionLocks.acquire(id))
      return await operation()
    } finally {
      for (const release of releases.reverse()) release()
    }
  }

  private async drainSessions(ids: string[]): Promise<void> {
    const results = await Promise.allSettled(
      ids.map(async (id) => {
        await application.get('AiStreamManager').abortAndDrain(buildAgentSessionTopicId(id), 'agent-session-purge')
        await application.get('AgentSessionDeliveryService').drainSessionQueues([id])
      })
    )
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failure) throw failure.reason
  }

  private async purgeExpiredSessionsInternal(
    cutoffMs: number,
    limit: number
  ): Promise<{ purgedIds: string[]; hasMore: boolean; deferredWorkspacePaths: string[] }> {
    const hold = application.get('AgentSessionDeliveryService').pause('trash-purge')
    try {
      const sessionIds = agentSessionService.listExpiredTrashIds(cutoffMs, limit)
      if (sessionIds.length === 0) return { purgedIds: [], hasMore: false, deferredWorkspacePaths: [] }

      const releases: Array<() => void> = []
      try {
        for (const sessionId of [...sessionIds].sort()) {
          releases.push(await this.sessionLocks.acquire(sessionId))
        }

        const expiredSessionIds = sessionIds.filter((sessionId) =>
          agentSessionService.isExpiredTrash(sessionId, cutoffMs)
        )
        const drains = await Promise.allSettled(
          expiredSessionIds.map(async (sessionId) => {
            await application
              .get('AiStreamManager')
              .abortAndDrain(buildAgentSessionTopicId(sessionId), 'agent-session-retention-purge')
            await application.get('AgentSessionDeliveryService').drainSessionQueues([sessionId])
          })
        )
        const failedDrain = drains.find((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failedDrain) throw failedDrain.reason

        const workspaces = agentSessionService.listSystemWorkspaceSessions(expiredSessionIds)
        const tokensBySession = agentSessionMessageService.listRuntimeResumeTokensBySession(expiredSessionIds)
        const envBySession = agentWorkspaceEnvironmentService.listEnvironmentIdsBySessions(expiredSessionIds)
        const agentBySession = agentSessionService.listAgentIdsBySessionIds(expiredSessionIds)
        const purgedSystemWorkspacePaths: string[] = []
        const purgedIds =
          expiredSessionIds.length === 0
            ? []
            : application.get('DbService').withWriteTx((tx) =>
                agentSessionService.purgeExpiredByIdsTx(tx, expiredSessionIds, cutoffMs, {
                  purgedSystemWorkspacePaths
                })
              )
        agentSessionService.notifyPurged(purgedIds)
        // Protected deletion has committed: release the global delivery pause
        // before waiting on in-flight workspace packs, so an unrelated Session
        // keeps delivering while a pack settles (issue #21645). dispose() is
        // idempotent; the outer finally becomes a no-op.
        hold.dispose()
        const deferredWorkspacePaths = await this.removePurgedSystemWorkspaces(
          workspaces.filter(({ path }) => purgedSystemWorkspacePaths.includes(path))
        )
        await reclaimPurgedRuntimeSessions(resumeTokensForDeletedSessions(purgedIds, tokensBySession))
        await Promise.allSettled(
          purgedIds.flatMap((sessionId) => {
            const agentId = agentBySession.get(sessionId)
            return agentId ? [removeSessionSkillMounts(agentId, sessionId)] : []
          })
        )
        const purgedEnvIds = collectEnvironmentIds(envBySession, purgedIds)
        if (purgedEnvIds.length > 0) void workspaceEnvironmentService.releaseUnreferenced(purgedEnvIds)
        return { purgedIds, hasMore: sessionIds.length === limit, deferredWorkspacePaths }
      } finally {
        for (const release of releases.reverse()) release()
      }
    } finally {
      hold.dispose()
    }
  }

  private async deleteSessionsInternal(
    ids: string[],
    permanent: boolean,
    targetState: 'active' | 'trashed' = 'trashed',
    abortRunning = false,
    releaseEnvironments = targetState === 'trashed'
  ): Promise<{ deletedIds: string[]; deletedAt?: number }> {
    const deleteSessions = async () => {
      await application.get('AgentDelegationService').cancelOwnedBy(ids)
      const workspaces = agentSessionService.listSystemWorkspaceSessions(ids)
      const tokensBySession = permanent
        ? agentSessionMessageService.listRuntimeResumeTokensBySession(ids)
        : new Map<string, Set<string>>()
      const envBySession =
        permanent && releaseEnvironments
          ? agentWorkspaceEnvironmentService.listEnvironmentIdsBySessions(ids)
          : new Map<string, string>()
      const agentBySession = permanent ? agentSessionService.listAgentIdsBySessionIds(ids) : new Map<string, string>()
      const archiveHold =
        !permanent && workspaces.length > 0
          ? application.get('JobManager').suspendQueue(AGENT_WORKSPACE_ARCHIVE_QUEUE)
          : undefined
      try {
        const result = agentSessionService.deleteByIdsWithImpact(ids, {
          permanent,
          onArchivedSystemWorkspacesTx: this.enqueueWorkspaceArchivesTx,
          ...(targetState === 'active' ? { targetState } : {})
        })
        await this.finishDeletion(result.deletedIds, result.deliveryResults, [], !permanent)
        await this.removePurgedSystemWorkspaces(
          workspaces.filter(({ path }) => result.purgedSystemWorkspacePaths.includes(path))
        )
        if (permanent) {
          await reclaimPurgedRuntimeSessions(resumeTokensForDeletedSessions(result.deletedIds, tokensBySession))
          await Promise.allSettled(
            result.deletedIds.flatMap((sessionId) => {
              const agentId = agentBySession.get(sessionId)
              return agentId ? [removeSessionSkillMounts(agentId, sessionId)] : []
            })
          )
          // Direct permanent deletion asks the user about the workspace environment instead.
          if (releaseEnvironments && result.deletedIds.length > 0) {
            const deletedEnvIds = collectEnvironmentIds(envBySession, result.deletedIds)
            if (deletedEnvIds.length > 0) void workspaceEnvironmentService.releaseUnreferenced(deletedEnvIds)
          }
        }
        return { deletedIds: result.deletedIds, ...(result.deletedAt != null ? { deletedAt: result.deletedAt } : {}) }
      } finally {
        archiveHold?.dispose()
      }
    }
    if (permanent && targetState === 'trashed')
      return this.withOperationLocks(ids, async () => {
        const eligibleIds = ids.filter((id) => agentSessionService.isExpiredTrash(id, Number.MAX_SAFE_INTEGER))
        await this.drainSessions(eligibleIds)
        ids = eligibleIds
        return deleteSessions()
      })

    if (abortRunning)
      return this.withOperationLocks(ids, async () => {
        await this.drainSessions(ids)
        return deleteSessions()
      })

    return this.withSessionLocks(ids, async () => {
      this.assertSessionsSettled(ids)
      return deleteSessions()
    })
  }

  private async reuseOrCreateSessionInternal(
    input: ReuseOrCreateAgentSessionDto
  ): Promise<ReusableAgentSessionPlaceholdersResponse> {
    const result = agentSessionService.reuseOrCreatePlaceholderWithImpact(input)
    await this.finishDeletion(result.deletedDuplicateSessionIds, result.deliveryResults)
    return {
      session: result.session,
      created: result.created,
      deletedDuplicateSessionIds: result.deletedDuplicateSessionIds
    }
  }

  private async deleteAgentInternal(
    agentId: string,
    deleteSessions: boolean,
    permanent: boolean,
    targetState: 'active' | 'trashed' = 'trashed',
    options?: { cascadeCustomAcpOrphans?: boolean }
  ): Promise<{ deleted: boolean; deletedSessionIds?: string[] }> {
    if (permanent && agentService.getLifecycleState(agentId) !== targetState) return { deleted: false }
    agentService.assertDeletable(agentId)
    const deleteAgent = async (lockedSessionIds: string[]) => {
      await application.get('AgentDelegationService').cancelOwnedBy(lockedSessionIds)
      const workspaces = agentSessionService.listSystemWorkspaceSessions(lockedSessionIds)
      const tokensBySession = permanent
        ? agentSessionMessageService.listRuntimeResumeTokensBySession(lockedSessionIds)
        : new Map<string, Set<string>>()
      const envBySession = permanent
        ? agentWorkspaceEnvironmentService.listEnvironmentIdsBySessions(lockedSessionIds)
        : new Map<string, string>()
      const archiveHold =
        !permanent && deleteSessions && workspaces.length > 0
          ? application.get('JobManager').suspendQueue(AGENT_WORKSPACE_ARCHIVE_QUEUE)
          : undefined
      try {
        const { result, scheduleIds } = application.get('DbService').withWriteTx((tx) => {
          const result = agentService.deleteAgentStateTx(tx, agentId, {
            deleteSessions,
            permanent,
            targetState,
            cascadeCustomAcpOrphans: options?.cascadeCustomAcpOrphans,
            onArchivedSystemWorkspacesTx: this.enqueueWorkspaceArchivesTx
          })
          const { scheduleIds } = result.deleted
            ? agentTaskService.setOwnerStateTx(tx, agentId, permanent ? 'missing' : 'trashed', Date.now())
            : { scheduleIds: [] }
          return { result, scheduleIds: [...new Set([...scheduleIds, ...result.taskScheduleIds])] }
        })
        agentService.notifyDeleted(agentId, result)
        this.syncSchedules(scheduleIds)
        application.get('ChannelManager').reconcileAgent(agentId, true)
        for (const siblingId of [...(result.cascadedAgentIds ?? []), ...(result.cascadedPurgedIds ?? [])]) {
          application.get('ChannelManager').reconcileAgent(siblingId, true)
        }
        const manager = application.get('AiStreamManager')
        for (const sessionId of new Set([...result.affectedSessionIds, ...(result.cascadedSessionIds ?? [])])) {
          manager.pauseRuntimeTurn(buildAgentSessionTopicId(sessionId), 'target-agent-deleted')
        }
        const purgedSessionIds = result.purgedSessionIds ?? (deleteSessions ? (result.deletedSessionIds ?? []) : [])
        const retainedSessionIds = result.retainedSessionIds ?? (deleteSessions ? [] : result.affectedSessionIds)
        // Sessions that outlive the agent (trashed or permanently deleted) keep
        // their queue — kick it so pending deliveries re-evaluate against the gone agent.
        await this.finishDeletion(
          result.affectedSessionIds,
          result.deliveryResults,
          retainedSessionIds,
          !permanent && deleteSessions
        )
        await this.removePurgedSystemWorkspaces(
          workspaces.filter(({ path }) => result.purgedSystemWorkspacePaths.includes(path))
        )
        if (permanent && purgedSessionIds.length > 0) {
          await reclaimPurgedRuntimeSessions(resumeTokensForDeletedSessions(purgedSessionIds, tokensBySession))
        }
        if (permanent && deleteSessions) {
          const deletedSessionIds = result.deletedSessionIds ?? []
          if (deletedSessionIds.length > 0) evictAgentWorkbenchTabGroups(deletedSessionIds)
        }
        if (permanent && purgedSessionIds.length > 0) {
          const deletedEnvIds = collectEnvironmentIds(envBySession, purgedSessionIds)
          if (deletedEnvIds.length > 0) void workspaceEnvironmentService.releaseUnreferenced(deletedEnvIds)
        }
        if (permanent && result.deleted) {
          const agentsDataRoot = application.getPath('feature.agents.data')
          if (agentsDataRoot) {
            for (const removedId of [agentId, ...(result.cascadedPurgedIds ?? [])]) {
              try {
                await removeAgentDataDirectory(agentsDataRoot, removedId)
              } catch (error) {
                logger.warn('Failed to remove deleted agent data directory', {
                  agentId: removedId,
                  retriedByOrphanSweep: isSweepableAgentDirectory(removedId),
                  error
                })
              }
            }
          }
        }
        return {
          deleted: result.deleted,
          ...(result.deletedSessionIds ? { deletedSessionIds: result.deletedSessionIds } : {})
        }
      } finally {
        archiveHold?.dispose()
      }
    }

    return this.withStableSessions(
      () => {
        const targetAgentIds = agentService.listCascadeAgentIdsForDeletion(agentId, {
          permanent,
          cascadeCustomAcpOrphans: options?.cascadeCustomAcpOrphans
        })
        return [...new Set(targetAgentIds.flatMap((id) => agentSessionService.listIdsByAgent(id)))]
      },
      deleteAgent,
      permanent && targetState === 'trashed'
    )
  }

  /** Non-transactional twin used by the orphan sweep. */
  private enqueueWorkspaceArchive(sessionId: string): void {
    application
      .get('JobManager')
      .enqueue(
        'agent.archive-system-workspace',
        { sessionId },
        { idempotencyKey: ARCHIVE_SYSTEM_WORKSPACE_JOB_KEY_PREFIX + sessionId }
      )
  }

  /**
   * Enqueue one background archive task per archived system workspace inside
   * the caller's trash transaction (issue #21645): the trash commit and the job
   * commit or roll back together, and the request resolves without waiting for
   * the compression. The handler re-reads the business state before packing, so
   * a restored workspace is never re-archived by a stale task. Orchestration
   * lives here, not in the data services, which only report the sessions.
   */
  private readonly enqueueWorkspaceArchivesTx: ArchivedSystemWorkspacesHook = (tx, sessionIds) => {
    const jobManager = application.get('JobManager')
    for (const sessionId of sessionIds) {
      jobManager.enqueueTx(
        tx,
        'agent.archive-system-workspace',
        { sessionId },
        { idempotencyKey: ARCHIVE_SYSTEM_WORKSPACE_JOB_KEY_PREFIX + sessionId }
      )
    }
  }

  /**
   * Undo side of the background workspace archive (issue #21645): while a
   * restore reactivates archived workspaces, hold the archive queue
   * ({@link acquireWorkspaceArchiveHold}) so queued packs cannot be claimed,
   * wait out any pack running in this process (an in-flight compression is
   * never aborted mid-pack), then let the caller cancel the still-queued tasks
   * after activation commits ({@link cancelQueuedWorkspaceArchives}). A queued
   * task is cancelled only after the restore commits: on rollback it stays
   * replayable so the still-archived workspace is packed later (the handler's
   * business-state re-read is the backstop).
   *
   * One deadline covers the whole settle batch: workspaces archived together
   * pack together, so each one getting a fresh deadline would let a restore
   * outlive the documented wait bound by a multiple of the workspace count.
   */
  private async settlePendingWorkspaceArchives(workspaces: Array<{ id: string; path: string }>): Promise<void> {
    const deadline = Date.now() + AgentLifecycleService.ARCHIVE_RESTORE_WAIT_TIMEOUT_MS
    for (const workspace of workspaces) {
      const active = jobService.findActiveByIdempotencyKey(ARCHIVE_SYSTEM_WORKSPACE_JOB_KEY_PREFIX + workspace.id)
      if (!active || active.status !== 'running') continue
      const remainingMs = Math.max(0, deadline - Date.now())
      // Wait only for a pack running in this process: prior-process zombie rows
      // return true immediately without stalling on startup recovery.
      const settled = await application.get('JobManager').waitForLocalExecution(active.id, remainingMs)
      if (!settled) {
        throw DataApiErrorFactory.conflict(
          'Workspace archive is still in progress; retry the restore shortly',
          'Workspace'
        )
      }
    }
  }

  /**
   * Suspends claims on the archive queue while a restore (or purge) settles
   * and reactivates workspaces, so a queued pack cannot start against a
   * workspace mid-restore. Returns undefined when no workspace has an active
   * archive row: a restore with no queued archive never touches the job
   * runtime. Dispose the hold once the operation finishes (commit or
   * rollback); disposing kicks dispatch, so tasks kept for rollback replay
   * are claimed normally afterwards.
   */
  private acquireWorkspaceArchiveHold(workspaces: Array<{ id: string; path: string }>): Disposable | undefined {
    const hasActiveArchive = workspaces.some((workspace) =>
      jobService.findActiveByIdempotencyKey(ARCHIVE_SYSTEM_WORKSPACE_JOB_KEY_PREFIX + workspace.id)
    )
    return hasActiveArchive ? application.get('JobManager').suspendQueue(AGENT_WORKSPACE_ARCHIVE_QUEUE) : undefined
  }

  /**
   * Cancels each workspace's queued `agent.archive-system-workspace` task
   * after the caller's operation (restore or purge) committed. Rows running
   * in this process are left to settle on their own (an in-flight pack is
   * never aborted mid-pack); the handler's business-state re-read skips a
   * pack whose workspace is no longer archived.
   */
  private async cancelQueuedWorkspaceArchives(
    workspaces: Array<{ id: string; path: string }>,
    cancelReason: string
  ): Promise<void> {
    for (const workspace of workspaces) {
      const active = jobService.findActiveByIdempotencyKey(ARCHIVE_SYSTEM_WORKSPACE_JOB_KEY_PREFIX + workspace.id)
      if (!active) continue
      const jobManager = application.get('JobManager')
      if (active.status === 'running') {
        const notLocal = await jobManager.waitForLocalExecution(active.id, 0)
        if (!notLocal) continue
      }
      await jobManager.cancel(active.id, cancelReason)
    }
  }

  /**
   * Returns the paths whose filesystem cleanup was deferred (reservation held
   * by an in-flight pack, or a failed removal): the orphan sweep reclaims them
   * later, and callers reporting reclamation success must treat them as
   * outstanding.
   */
  private async removePurgedSystemWorkspaces(workspaces: Array<{ id: string; path: string }>): Promise<string[]> {
    if (!workspaces.length) return []
    // A purge racing the background archive pack loses the workspace's storage
    // reservation to it: purgeWorkspace then silently skips filesystem cleanup
    // while the deleted session's archive publishes unclaimed. Settle first,
    // the same way a restore does — cancel a queued pack, wait out a running
    // one — so the purge below actually reclaims the directory. A settle that
    // times out keeps the old fallback: purge skips and the orphan sweep
    // reclaims the directory later.
    const archiveHold = this.acquireWorkspaceArchiveHold(workspaces)
    try {
      await this.settlePendingWorkspaceArchives(workspaces)
      await this.cancelQueuedWorkspaceArchives(workspaces, 'Workspace permanently deleted before its archive ran')
    } catch (error) {
      logger.warn('Workspace archive still in progress during permanent delete; purge may defer to orphan sweep', {
        workspacePaths: workspaces.map(({ path }) => path),
        error
      })
    } finally {
      archiveHold?.dispose()
    }
    const deferred: string[] = []
    for (const workspace of workspaces) {
      try {
        if (!(await application.get('AgentWorkspaceStorageService').purgeWorkspace(workspace, this.quiesceWorkspace))) {
          deferred.push(workspace.path)
          logger.warn('Workspace cleanup deferred to the orphan sweep', { workspacePath: workspace.path })
        }
      } catch (error) {
        deferred.push(workspace.path)
        logger.warn('Failed to remove purged Agent Session workspace', { workspacePath: workspace.path, error })
      }
    }
    return deferred
  }

  private async deleteAgentSessionsInternal(agentId: string): Promise<{ deletedIds: string[] }> {
    // Scope both sameIds and assertSessionsSettled to conversations so a running
    // task run outside this archive cannot trigger a retry or block admission.
    return this.withStableSessions(
      () => agentSessionService.listActiveIdsByAgent(agentId, { sessionTypes: ['conversation'] }),
      async () => {
        // Recycle Bin moves: the only caller is the "clear this agent's sessions" command, which is undoable.
        const targetIds = agentSessionService.listActiveIdsByAgent(agentId, { sessionTypes: ['conversation'] })
        await application.get('AgentDelegationService').cancelOwnedBy(targetIds)
        const hasSystemWorkspaces = agentSessionService.listSystemWorkspaceSessions(targetIds).length > 0
        const archiveHold = hasSystemWorkspaces
          ? application.get('JobManager').suspendQueue(AGENT_WORKSPACE_ARCHIVE_QUEUE)
          : undefined
        try {
          const result = agentSessionService.deleteByAgentIdWithImpact(agentId, {
            permanent: false,
            sessionTypes: ['conversation'],
            onArchivedSystemWorkspacesTx: this.enqueueWorkspaceArchivesTx
          })
          await this.finishDeletion(result.deletedIds, result.deliveryResults, [], true)
          return { deletedIds: result.deletedIds }
        } finally {
          archiveHold?.dispose()
        }
      },
      false
    )
  }

  private async deleteWorkspaceInternal(workspaceId: string): Promise<{ deletedIds: string[] }> {
    return this.withStableSessions(
      () => agentSessionService.listIdsByWorkspace(workspaceId),
      async () => {
        await application
          .get('AgentDelegationService')
          .cancelOwnedBy(agentSessionService.listIdsByWorkspace(workspaceId))
        const workspaceEnvIds = agentWorkspaceEnvironmentService.listActiveByWorkspace(workspaceId).map((env) => env.id)
        const result = agentSessionService.deleteWorkspaceCascadeWithImpact(workspaceId)
        await this.finishDeletion(result.deletedIds, result.deliveryResults)
        if (workspaceEnvIds.length > 0) void workspaceEnvironmentService.releaseUnreferenced(workspaceEnvIds)
        return { deletedIds: result.deletedIds }
      },
      true
    )
  }

  readonly quiesceWorkspace = async (sessionId: string): Promise<void> => {
    const terminals = await application
      .get('TerminalService')
      .closeConversation(terminalConversationId.parse(sessionId))
    const runtime = application.get('AgentSessionRuntimeService')
    await runtime.cancelSessionForks(sessionId)
    await runtime.closeSessionForArchive(sessionId)
    if (terminals.some((state) => state.cleanup !== 'confirmed'))
      throw new Error('Terminal cleanup remains unconfirmed')
  }

  private async finishDeletion(
    sessionIds: string[],
    deliveryResults: AgentSessionMessageEntity[],
    retrySessionIds: string[] = [],
    archiveClose = false
  ): Promise<void> {
    const closed = await Promise.allSettled(
      sessionIds.map(async (sessionId) => {
        await application.get('TerminalService').closeConversation(terminalConversationId.parse(sessionId))
        const runtime = application.get('AgentSessionRuntimeService')
        await runtime.cancelSessionForks(sessionId)
        // An archive acknowledgement must wait for strict teardown (warm-query
        // disposal and the closing barrier), not just the permissive close: the
        // pack worker's own strict barrier must not be the only one (issue
        // #21645). Purges keep the permissive close.
        if (archiveClose) await runtime.closeSessionForArchive(sessionId)
        else await runtime.closeSession(sessionId)
      })
    )
    await application
      .get('AgentSessionRuntimeService')
      .recoverSessionForks()
      .catch((error) => logger.warn('Fork cleanup remains pending after session deletion', { error }))
    for (const deliveryResult of deliveryResults)
      application.get('AgentSessionDeliveryService').kick(deliveryResult.sessionId)
    retrySessionIds.forEach((sessionId) => application.get('AgentSessionDeliveryService').kick(sessionId))

    closed.forEach((result, index) => {
      if (result.status !== 'rejected') return
      // The directory is retained and the archive task stays queued for retry:
      // a failed close must not drop the workspace archive (issue #21645).
      logger.error('Failed to close deleted Agent Session runtime', {
        sessionId: sessionIds[index],
        error: result.reason
      })
    })
  }

  private static readonly ARCHIVE_RESTORE_WAIT_TIMEOUT_MS = 5 * 60 * 1000

  private async withStableSessions<T>(
    readIds: () => string[],
    operation: (sessionIds: string[]) => T | Promise<T>,
    permanent: boolean
  ): Promise<T> {
    for (;;) {
      const sessionIds = readIds()
      const apply = async () => {
        if (permanent) await this.drainSessions(sessionIds)
        const currentSessionIds = readIds()
        if (!this.sameIds(sessionIds, currentSessionIds)) return RETRY_AGENT_SESSION_ARCHIVE
        if (!permanent) this.assertSessionsSettled(sessionIds)
        return operation(sessionIds)
      }
      const result = await (permanent
        ? this.withOperationLocks(sessionIds, apply)
        : this.withSessionLocks(sessionIds, apply))
      if (result !== RETRY_AGENT_SESSION_ARCHIVE) return result
    }
  }

  private withSessionLocks<T>(sessionIds: string[], operation: () => T | Promise<T>): Promise<T> {
    const manager = application.get('AiStreamManager')
    const ids = [...new Set(sessionIds)].sort()
    const acquire = (index: number): Promise<T> => {
      const sessionId = ids[index]
      if (!sessionId) return Promise.resolve(operation())
      return manager.withDispatchLock(buildAgentSessionTopicId(sessionId), () => acquire(index + 1))
    }
    return this.withOperationLocks(ids, () => acquire(0))
  }

  private assertSessionsSettled(sessionIds: string[]): void {
    const manager = application.get('AiStreamManager')
    const runtime = application.get('AgentSessionRuntimeService')
    const busySessionIds = sessionIds.filter(
      (sessionId) =>
        manager.hasUnsettledTopicWork(buildAgentSessionTopicId(sessionId)) ||
        runtime.getSessionBusyState(sessionId, { scope: 'archive' }).busy
    )
    if (busySessionIds.length > 0) throw new AgentSessionArchiveBusyError(busySessionIds)
  }

  private sameIds(first: string[], second: string[]): boolean {
    return first.length === second.length && first.every((id, index) => id === second[index])
  }
}

function collectEnvironmentIds(envBySession: Map<string, string>, sessionIds: readonly string[]): string[] {
  const result = new Set<string>()
  for (const sessionId of sessionIds) {
    const envId = envBySession.get(sessionId)
    if (envId) result.add(envId)
  }
  return [...result]
}
