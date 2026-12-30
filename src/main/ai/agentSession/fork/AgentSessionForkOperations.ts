import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, renameSync } from 'node:fs'
import { lstat, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { DbOrTx } from '@data/db/types'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import {
  AgentSessionForkSourceError,
  agentSessionForkService,
  type AgentSessionTaskRunForkTarget
} from '@data/services/AgentSessionForkService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { type AgentSessionMessageRecord, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { loggerService } from '@logger'
import { type ForkProvisioning, workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { type RuntimeForkCheckpoint, type RuntimeForkResult, RuntimeForkAnchorSchema } from '@main/ai/runtime/fork'
import { AgentSessionForkError } from '@main/ai/runtime/fork'
import { t } from '@main/i18n'
import { isOutsidePath } from '@main/utils/file'
import type { AgentSessionEditTarget } from '@shared/ai/agentSessionEdit'
import type { AgentSessionForkTargetEnvironment } from '@shared/ipc/schemas/ai'
import { Sequencer } from '@shared/utils/async'

import { runtimeDriverRegistry } from '../../runtime/registry'
import type { AgentSessionRuntimeDriver } from '../../runtime/types'
import { isForkableMessageRow, resolveEditAvailability } from '../historyModel'
import { isLiveRuntimeKind } from '../threadOwnership'
import { provisionForkEnvironment, rollbackForkEnvironment } from './environment'
import { copyForkWorkspace, forkFileIdentity, publishForkArtifact } from './files'
import { resolveForkBoundary } from './historyActions'
import { type AgentSessionForkResources, readForkResources, writeForkResources, removeForkResources } from './resources'
import { workspaceHasReferences } from './workspaceCleanup'

const logger = loggerService.withContext('AgentSessionForkOperations')

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function assertArtifactSource(directory: string, source: string): void {
  const relative = path.relative(directory, source)
  if (!relative || isOutsidePath(relative)) throw new Error('Unowned SDK fork artifact')
}

export type SessionForkArgs =
  | [target?: AgentSessionForkTargetEnvironment, requestId?: string]
  | [taskRun: AgentSessionTaskRunForkTarget, signal?: AbortSignal]

/** Owns native history publication for forks and in-place edits. */
export class AgentSessionForkOperations {
  private readonly recoveryQueue = new Sequencer()
  private readonly deferredPlugins = new Set<string>()
  readonly edits = new Map<string, { operationId: string; controller: AbortController; promise: Promise<unknown> }>()
  readonly pending = new Map<
    string,
    {
      sourceSessionId: string
      operationId: string
      requestId?: string
      promise: Promise<string>
      controller: AbortController
    }
  >()

  fork(sourceSessionId: string, messageId: string, ...args: SessionForkArgs): Promise<string> {
    const [destination, cancellation] = args
    const taskRun = destination && 'taskId' in destination ? destination : undefined
    const target = destination && 'kind' in destination ? destination : ({ kind: 'inherit' } as const)
    const requestId = typeof cancellation === 'string' ? cancellation : undefined
    const signal = typeof cancellation === 'string' ? undefined : cancellation
    const operationId = randomUUID()
    // Every task fire owns a separate background session.
    const key = taskRun ? operationId : JSON.stringify([sourceSessionId, messageId, target, requestId])
    const current = this.pending.get(key)
    if (current) return current.promise
    if (requestId && [...this.pending.values()].some((operation) => operation.requestId === requestId)) {
      return Promise.reject(new AgentSessionForkError('operation_failed'))
    }
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason ?? new AgentSessionForkError('cancelled'))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    // Register before any asynchronous work can escape the host's backup/shutdown drain.
    const promise = Promise.resolve()
      .then(() =>
        target.kind === 'provision'
          ? workspaceEnvironmentService.withForkProvisioner(
              target,
              (operation) =>
                this.run(sourceSessionId, messageId, operationId, operation.signal, target, {
                  requestId,
                  provisioning: operation
                }),
              controller.signal
            )
          : this.run(sourceSessionId, messageId, operationId, controller.signal, target, { taskRun })
      )
      .finally(() => {
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(key)
      })
    this.pending.set(key, { sourceSessionId, operationId, requestId, promise, controller })
    return promise
  }

  cancelOperation(requestId: string): boolean {
    const operation = [...this.pending.values()].find((entry) => entry.requestId === requestId)
    if (!operation) return false
    operation.controller.abort(new AgentSessionForkError('cancelled'))
    return true
  }

  async cancel(sourceSessionId?: string): Promise<void> {
    const operations = [...this.pending.values()].filter(
      (value) => !sourceSessionId || value.sourceSessionId === sourceSessionId
    )
    for (const operation of operations) operation.controller.abort(new AgentSessionForkError('cancelled'))
    const edits = [...this.edits.entries()].filter(([sessionId]) => !sourceSessionId || sessionId === sourceSessionId)
    for (const [, edit] of edits) edit.controller.abort(new AgentSessionForkError('cancelled'))
    await Promise.allSettled([...operations.map((value) => value.promise), ...edits.map(([, edit]) => edit.promise)])
  }

  edit<T>(
    sessionId: string,
    target: AgentSessionEditTarget,
    closeSource: () => Promise<void>,
    persist: (
      tx: DbOrTx,
      nativeSessionId: string,
      nativeContextId?: string,
      sourceBackendId?: string,
      nativeEdit?: boolean,
      nativeLocalProviderId?: string
    ) => T
  ): Promise<T> {
    if (this.edits.has(sessionId)) return Promise.reject(new AgentSessionEditError('busy'))
    const operationId = randomUUID()
    const controller = new AbortController()
    const promise = Promise.resolve()
      .then(() => this.runEdit(sessionId, target, operationId, controller.signal, closeSource, persist))
      .finally(() => this.edits.delete(sessionId))
    this.edits.set(sessionId, { operationId, controller, promise })
    return promise
  }

  private async runEdit<T>(
    sessionId: string,
    target: AgentSessionEditTarget,
    operationId: string,
    signal: AbortSignal,
    closeSource: () => Promise<void>,
    persist: (
      tx: DbOrTx,
      nativeSessionId: string,
      nativeContextId?: string,
      sourceBackendId?: string,
      nativeEdit?: boolean,
      nativeLocalProviderId?: string
    ) => T
  ): Promise<T> {
    const database = application.get('DbService')
    const source = database.withWriteTx((tx) =>
      agentSessionMessageService.readEditSnapshotTx(tx, sessionId, target.messageId)
    )
    if (source.version !== target.version) throw new AgentSessionEditError('history_changed')
    const agent = source.session.agentId ? agentService.getAgent(source.session.agentId) : undefined
    const driver = agent ? runtimeDriverRegistry.getAgentSessionDriver(agent.type) : undefined
    const editFailure = resolveEditAvailability(source.plan.resolution)
    if (editFailure) throw new AgentSessionEditError(editFailure)
    // oxlint-disable-next-line no-restricted-globals -- Fork once: detach the selected prefix before rewriting IDs and metadata.
    const prefix = structuredClone(source.prefix)
    const bindings = database.withWriteTx((tx) =>
      agentSessionForkService.readBindingsTx(tx, sessionId, target.messageId)
    )
    let nativeSessionId: string = randomUUID()
    let nativeEdit = false
    let nativeLocalProviderId: string | undefined
    let editedDurableStoreId: string | null | undefined
    let nativeContextId: string | undefined
    let resources: AgentSessionForkResources | undefined
    let orphanedContexts: AgentSessionContextRow[] = []
    let remappedGroupRowIds: Set<string> | undefined
    try {
      // Native fork is preferred when the preceding boundary carries a valid checkpoint;
      // otherwise the edit rebuilds a fresh native context from reference history.
      if (prefix.length > 0 && source.boundary) {
        const boundary = resolveForkBoundary(driver, source.boundary)
        if (boundary.reason === null && !driver?.isHeadOnlyForkCheckpoint?.(boundary.anchor.checkpoint)) {
          try {
            const row = source.boundary
            const { anchor } = boundary
            if (anchor.excludedMessageIds?.some((id) => prefix.some((row) => row.id === id)))
              throw new AgentSessionForkError('history_changed')
            const group = groupNativeHistory(prefix, bindings, driver).find((group) => group.rows.at(-1)?.id === row.id)
            if (!group || group.context.runtimeKind !== driver?.type)
              throw new AgentSessionForkError('unsupported_checkpoint')
            if (group.context.runtimeKind === 'local') {
              const currentProviderId = database.withWriteTx((tx) =>
                agent ? agentProviderService.getBindingTx(tx, agent.id)?.providerId : undefined
              )
              if (!currentProviderId || group.context.localProviderId !== currentProviderId)
                throw new AgentSessionForkError('unsupported_checkpoint')
              nativeLocalProviderId = currentProviderId
            }
            const checkpoints = group.rows.map((row) => RuntimeForkAnchorSchema.parse(row.forkAnchor).checkpoint)
            if (group.context.runtimeKind === 'pi-durable') editedDurableStoreId = group.context.durableStoreId
            const groupBackendId = group.context.durableStoreId ?? group.context.id
            remappedGroupRowIds = new Set(group.rows.map((item) => item.id))
            resources = {
              version: 1,
              operationId,
              targetSessionId: sessionId,
              resumeToken: '',
              createdAt: Date.now(),
              artifactDirectory: path.join(application.getPath('feature.agents.forks'), operationId),
              published: []
            }
            await this.prepareResources(resources)
            const native = await boundary.fork({
              sourceSessionId: sessionId,
              sourceBackendId: groupBackendId,
              sourceContextId: group.context.id,
              isContextHead: false,
              checkpoint: anchor.checkpoint,
              checkpoints,
              targetSessionId: nativeSessionId,
              recordNativePreparation: async (contextId) => {
                resources!.nativePreparations = [{ backendId: groupBackendId, contextId }]
                await writeForkResources(resources!)
              },
              targetCwd: source.environment?.path ?? source.workspace.path,
              artifactDirectory: resources.artifactDirectory,
              signal
            })
            if (!native.resumeToken.trim() || native.checkpoints.length !== checkpoints.length)
              throw new AgentSessionForkError('history_corrupt')
            nativeSessionId = native.resumeToken
            nativeContextId = native.contextId
            nativeEdit = true
            resources.resumeToken = native.resumeToken
            await writeForkResources(resources)
            remapNativeHistory(prefix, [{ group, result: native }])
            await this.publish(resources, native.publish, signal)
          } catch (error) {
            if (!isRebuildFallback(error)) throw error
            if (resources) {
              await this.cleanup(resources).catch((cleanupError) =>
                logger.warn('Edit rollback requires recovery', { operationId, error: cleanupError })
              )
              resources = undefined
            }
            nativeSessionId = randomUUID()
            nativeEdit = false
            nativeLocalProviderId = undefined
            nativeContextId = undefined
            editedDurableStoreId = undefined
            remappedGroupRowIds = undefined
          }
        }
      }
      signal.throwIfAborted()
      await closeSource()
      signal.throwIfAborted()
      const editResult = database.withWriteTx((tx) => {
        if (
          JSON.stringify(agentSessionForkService.readBindingsTx(tx, sessionId, target.messageId)) !==
          JSON.stringify(bindings)
        )
          throw new AgentSessionEditError('history_changed')
        if (nativeEdit && nativeLocalProviderId) {
          const liveAgentId = agentSessionForkService.readSessionAgentIdTx(tx, sessionId)
          const liveProviderId = liveAgentId
            ? agentProviderService.getBindingTx(tx, liveAgentId)?.providerId
            : undefined
          if (liveAgentId !== source.session.agentId || liveProviderId !== nativeLocalProviderId)
            throw new AgentSessionEditError('history_changed')
        }
        // The first Claude binding can be anchored to the reply being deleted below.
        const sourceHead = agent?.type === 'claude-code' && prefix.length === 0 && getAgentSessionHead(tx, sessionId)
        const sourceBackendId = sourceHead
          ? agentSessionContextService.resolveBranchContextTx(tx, sessionId, sourceHead, 'claude-code').branchContext
              ?.row.id
          : undefined
        orphanedContexts = agentSessionMessageService.replaceEditBranchTx(tx, sessionId, source.plan)
        const result = persist(tx, nativeSessionId, nativeContextId, sourceBackendId, nativeEdit, nativeLocalProviderId)
        if (resources) {
          const preferredKind = agent && isLiveRuntimeKind(agent.type) ? agent.type : undefined
          const targetContext = agentSessionContextService.resolveBranchContextTx(
            tx,
            sessionId,
            getAgentSessionHead(tx, sessionId)!,
            preferredKind
          ).branchContext?.row
          const entries = prefix.flatMap((row) => {
            const anchor = RuntimeForkAnchorSchema.safeParse(row.forkAnchor)
            return anchor.success && (remappedGroupRowIds?.has(row.id) || row.contextId === targetContext?.id)
              ? [{ messageId: row.id, checkpoint: anchor.data }]
              : []
          })
          if (targetContext?.nativeThreadId === nativeSessionId) {
            agentSessionContextService.saveCheckpointsTx(tx, targetContext.id, entries)
            agentSessionContextService.activateContextTx(tx, targetContext.id, nativeSessionId, {
              supersedeSession: false
            })
          } else {
            agentSessionContextService.publishBranchTx(
              tx,
              sessionId,
              nativeSessionId,
              Object.fromEntries(entries.map((e) => [e.messageId, e.checkpoint.checkpoint]))
            )
          }
        }
        return result
      })
      if (orphanedContexts.length) agentSessionContextService.notifyReclaimable(orphanedContexts)
      if (editedDurableStoreId)
        await driver
          ?.compactDurableBackend?.(editedDurableStoreId, operationId)
          .catch((error) => logger.warn('Durable compaction deferred after edit', { editedDurableStoreId, error }))
      return editResult
    } catch (error) {
      if (resources && !this.hasPublishedResources(resources)) {
        await this.cleanup(resources).catch((cleanupError) =>
          logger.warn('Edit rollback requires recovery', { operationId, error: cleanupError })
        )
      }
      throw error
    }
  }

  private hasPublishedResources(resources: AgentSessionForkResources): boolean {
    const token = resources.resumeToken
    if (token !== undefined && resources.nativePreparations?.length)
      return resources.nativePreparations.every(({ contextId }) =>
        agentSessionMessageService.hasRuntimeResumeToken(resources.targetSessionId, token, contextId)
      )
    return resources.resumeToken === undefined
      ? agentSessionForkService.hasPublishedSession(resources.targetSessionId)
      : agentSessionMessageService.hasRuntimeResumeToken(resources.targetSessionId, resources.resumeToken)
  }

  recoverForPlugin(pluginId: string): Promise<void> {
    // An activation can race the rejection that registers a deferred rollback in the current recovery.
    return this.recoveryQueue.queue(async () => {
      if (this.deferredPlugins.delete(pluginId)) await this.recoverOnce()
    })
  }

  recover(): Promise<void> {
    return this.recoveryQueue.queue(() => this.recoverOnce())
  }

  private async recoverOnce(): Promise<void> {
    for (const resources of await readForkResources()) {
      if (resources.nativeDisposition === 'retained') continue
      if ([...this.pending.values()].some((operation) => operation.operationId === resources.operationId)) continue
      if ([...this.edits.values()].some((operation) => operation.operationId === resources.operationId)) continue
      if (this.hasPublishedResources(resources)) {
        continue
      }
      try {
        await this.cleanup(resources)
      } catch (error) {
        logger.warn('Fork cleanup remains pending', { operationId: resources.operationId, error })
      }
    }
  }

  private async run(
    sourceSessionId: string,
    messageId: string,
    operationId: string,
    signal: AbortSignal,
    target: AgentSessionForkTargetEnvironment,
    {
      taskRun,
      requestId,
      provisioning
    }: { taskRun?: AgentSessionTaskRunForkTarget; requestId?: string; provisioning?: ForkProvisioning }
  ): Promise<string> {
    signal.throwIfAborted()
    const preliminary = agentSessionForkService.read(sourceSessionId, messageId)
    const selected = preliminary.messages.find((row) => row.id === messageId)
    if (!selected) throw new AgentSessionForkSourceError('source_missing')
    const agent = agentService.getAgent(preliminary.agent.id)
    if (!agent) throw new AgentSessionForkSourceError('source_missing')
    if (!canForkAtMessage(messageId, preliminary.messages)) throw new AgentSessionForkError('not_turn_boundary')
    const driver = runtimeDriverRegistry.getAgentSessionDriver(agent.type)
    // Native fork needs a checkpoint; every other message boundary rebuilds from product history.
    const nativeBoundary = resolveForkBoundary(driver, { ...selected, anchor: selected.forkAnchor })
    let native = nativeBoundary.reason === null
    const anchor = nativeBoundary.reason === null ? nativeBoundary.anchor : undefined
    const excludedIds = [
      ...new Set([
        ...(anchor?.excludedMessageIds ?? []),
        ...preliminary.messages
          .filter(
            (row) =>
              row.id !== messageId &&
              (row.status === 'pending' ||
                row.status === 'streaming' ||
                row.deliveryStatus === 'accepted' ||
                row.deliveryStatus === 'delivering' ||
                row.deliveryStatus === 'failed')
          )
          .map((row) => row.id)
      ])
    ]
    const source = agentSessionForkService.read(sourceSessionId, messageId, excludedIds)
    let groups: NativeHistoryGroup[] = []
    if (native && driver) {
      try {
        groups = groupNativeHistory(source.messages, source.contexts, driver)
        if (!groups.length) native = false
        for (const group of groups) {
          const row = group.rows.at(-1)!
          if (resolveForkBoundary(driver, { ...row, anchor: row.forkAnchor }).reason !== null)
            throw new AgentSessionForkError('unsupported_checkpoint')
        }
      } catch (error) {
        if (!isRebuildFallback(error)) throw error
        native = false
        groups = []
      }
    } else native = false
    const resources: AgentSessionForkResources = {
      version: 1,
      operationId,
      targetSessionId: randomUUID(),
      createdAt: Date.now(),
      artifactDirectory: path.join(application.getPath('feature.agents.forks'), operationId),
      published: []
    }
    if (source.workspace.type === 'system' && target.kind === 'provision') {
      throw new AgentSessionForkError('workspace_changed')
    }
    using reservations = new DisposableStack()
    let targetEnvironment: Parameters<typeof agentSessionForkService.commitTx>[1]['targetEnvironment'] =
      source.environment
    try {
      await this.prepareResources(resources)
      if (target.kind === 'provision') {
        if (!provisioning) throw new AgentSessionForkError('workspace_changed')
        targetEnvironment = await provisionForkEnvironment(
          source,
          target,
          provisioning,
          resources,
          requestId ?? operationId,
          reservations
        )
      }
      let targetCwd = targetEnvironment?.path ?? source.workspace.path
      // A task run works in the source's workspace, so only a user fork copies a system workspace.
      if (source.workspace.type === 'system' && !taskRun) {
        targetCwd = agentWorkspaceService.buildSystemWorkspacePath(
          application.getPath('feature.agents.system_workspaces'),
          resources.targetSessionId,
          resources.createdAt
        )
        resources.workspace = targetCwd
        await writeForkResources(resources)
        await mkdir(path.dirname(targetCwd), { recursive: true })
        await copyForkWorkspace(source.workspace.path, targetCwd, signal, async (identity) => {
          resources.workspaceIdentity = identity
          await writeForkResources(resources)
        })
      }
      signal.throwIfAborted()
      const prepared: PreparedContext[] = []
      if (native && driver) {
        try {
          const includedIds = source.messages.map((row) => row.id)
          const db = application.get('DbService').getDb()
          for (const group of groups) {
            signal.throwIfAborted()
            if (group.context.runtimeKind !== driver.type) throw new AgentSessionForkError('unsupported_checkpoint')
            const row = group.rows.at(-1)!
            const boundary = resolveForkBoundary(driver, { ...row, anchor: row.forkAnchor })
            if (boundary.reason) throw new AgentSessionForkError(boundary.reason)
            const headOnly = Boolean(driver.isHeadOnlyForkCheckpoint?.(boundary.anchor.checkpoint))
            const isContextHead = agentSessionForkService.isExclusiveContextTailTx(
              db,
              sourceSessionId,
              group.context.id,
              includedIds
            )
            if (headOnly) {
              const sourceBusy = Boolean(
                application
                  .getExisting?.('AgentSessionRuntimeService')
                  ?.getSessionBusyState(sourceSessionId, { scope: 'foreground' }).busy
              )
              if (!isContextHead || sourceBusy) throw new AgentSessionForkError('unsupported_checkpoint')
            }
            const artifactDirectory = path.join(resources.artifactDirectory, group.context.id)
            await mkdir(artifactDirectory)
            const checkpoints = group.rows.map((row) => RuntimeForkAnchorSchema.parse(row.forkAnchor).checkpoint)
            const targetContextId = randomUUID()
            const groupBackendId = group.context.durableStoreId ?? group.context.id
            const result = await boundary.fork({
              sourceSessionId,
              sourceBackendId: groupBackendId,
              sourceContextId: group.context.id,
              isContextHead,
              checkpoint: boundary.anchor.checkpoint,
              checkpoints,
              targetSessionId: targetContextId,
              recordNativePreparation: async (contextId) => {
                resources.nativePreparations ??= []
                resources.nativePreparations.push({ backendId: groupBackendId, contextId })
                await writeForkResources(resources)
              },
              targetCwd,
              artifactDirectory,
              signal
            })
            if (!result.resumeToken.trim() || result.checkpoints.length !== checkpoints.length)
              throw new AgentSessionForkError('history_corrupt')
            for (const artifact of result.publish) assertArtifactSource(artifactDirectory, artifact.source)
            prepared.push({ group, result: { ...result, contextId: result.contextId ?? targetContextId } })
          }
        } catch (error) {
          if (!isRebuildFallback(error)) throw error
          prepared.length = 0
        }
      }
      signal.throwIfAborted()
      const commitPrepared = (activePrepared: PreparedContext[]) => {
        const cloned = cloneMessages(source.messages, resources.targetSessionId, activePrepared, messageId)
        const contexts = activePrepared.map(({ group, result }) => ({
          id: result.contextId,
          runtimeKind: group.context.runtimeKind,
          durableStoreId: group.context.durableStoreId,
          localProviderId: group.context.localProviderId,
          runtimeMeta: group.context.runtimeMeta,
          nativeThreadId: result.resumeToken
        }))
        const strictContextTailIds = activePrepared
          .filter(({ result }) => result.strictContextTail)
          .map(({ group }) => group.context.id)
        application.get('DbService').withWriteTx((tx) => {
          agentSessionForkService.commitTx(tx, {
            targetSessionId: resources.targetSessionId,
            createdAt: resources.createdAt,
            targetEnvironment,
            source,
            excludedIds,
            messages: cloned.messages,
            contexts,
            checkpoints: cloned.checkpoints,
            strictContextTailIds,
            messageId,
            taskRun
          })
        })
      }
      await this.publish(
        resources,
        prepared.flatMap(({ result }) => result.publish),
        signal
      )
      signal.throwIfAborted()
      try {
        commitPrepared(prepared)
      } catch (error) {
        if (!(error instanceof AgentSessionForkSourceError) || error.reason !== 'tail_changed') throw error
        // A concurrent turn landed on a head-only native context during RPC; fall back to rebuild.
        commitPrepared([])
      }
      if (resources.provisionedEnvironment) {
        // After commit only the environment release lifecycle may dispose the directory.
        delete resources.provisionedEnvironment
        await writeForkResources(resources).catch((error) =>
          logger.warn('Could not retire fork environment journal', { operationId, error })
        )
        application
          .get('IpcApiService')
          .broadcast('agent.workspace.environment.changed', { workspaceId: source.workspace.id })
      }
      agentSessionService.notifyReadModelChange([resources.targetSessionId], 'membership')
      return resources.targetSessionId
    } catch (error) {
      if (!agentSessionForkService.hasPublishedSession(resources.targetSessionId)) {
        try {
          await this.cleanup(resources, provisioning)
        } catch (cleanupError) {
          logger.warn('Fork rollback requires recovery', { operationId, error: cleanupError })
        }
      }
      if (taskRun) signal.throwIfAborted()
      if (signal.aborted) throw new AgentSessionForkError('cancelled')
      throw error
    }
  }

  private async cleanup(resources: AgentSessionForkResources, provisioning?: ForkProvisioning): Promise<void> {
    if (this.hasPublishedResources(resources)) return
    const environment = resources.provisionedEnvironment
    const failures: unknown[] = []
    // Failure to detach one native artifact must not prevent plugin compensation.
    await this.cleanupOwned(resources).catch((error) => failures.push(error))
    if (environment) {
      const owner = provisioning ? environment : agentWorkspaceEnvironmentService.resolveRollbackOwner(environment)
      try {
        // A crash after commit followed by session deletion must never roll back a tracked environment.
        if (!agentWorkspaceEnvironmentService.hasTrackedPath(environment.path)) {
          if (provisioning) await rollbackForkEnvironment(environment, provisioning)
          else {
            // A recovered journal has no live fork holding its reservation.
            using reservations = new DisposableStack()
            reservations.defer(application.get('AgentWorkspaceStorageService').reserveEnvironmentPath(environment.path))
            await workspaceEnvironmentService.withForkProvisioner(owner, (operation) =>
              rollbackForkEnvironment(environment, operation)
            )
          }
        }
        delete resources.provisionedEnvironment
        await writeForkResources(resources)
      } catch (error) {
        this.deferredPlugins.add(owner.pluginId)
        failures.push(error)
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Fork cleanup incomplete')
    if (resources.nativePreparations?.length) {
      resources.nativeDisposition = 'retained'
      await writeForkResources(resources)
    } else await removeForkResources(resources.operationId)
  }

  private async prepareResources(resources: AgentSessionForkResources): Promise<void> {
    await mkdir(application.getPath('feature.agents.forks'), { recursive: true })
    // Record intent before creation so recovery never deletes a directory without proven ownership.
    await writeForkResources(resources)
    await mkdir(resources.artifactDirectory)
    resources.artifactIdentity = await forkFileIdentity(resources.artifactDirectory)
    await writeForkResources(resources)
  }

  private async publish(
    resources: AgentSessionForkResources,
    artifacts: Array<{ source: string; target: string }>,
    signal: AbortSignal
  ): Promise<void> {
    for (const artifact of artifacts) {
      assertArtifactSource(resources.artifactDirectory, artifact.source)
      await forkFileIdentity(artifact.source)
      await mkdir(path.dirname(artifact.target), { recursive: true })
      const owned = { ...artifact, identity: undefined as string | undefined }
      resources.published.push(owned)
      await writeForkResources(resources)
      await publishForkArtifact(artifact.source, artifact.target, signal, async (identity) => {
        owned.identity = identity
        await writeForkResources(resources)
      })
    }
  }

  private async cleanupOwned(resources: AgentSessionForkResources): Promise<void> {
    const root = application.getPath('feature.agents.forks')
    if (path.resolve(resources.artifactDirectory) !== path.resolve(root, resources.operationId))
      throw new Error('Unowned fork directory')
    for (const artifact of resources.published) {
      const relativeSource = path.relative(resources.artifactDirectory, artifact.source)
      if (!relativeSource || isOutsidePath(relativeSource)) throw new Error('Unowned fork file')
      try {
        const targetIdentity = await forkFileIdentity(artifact.target)
        if (targetIdentity !== (artifact.identity ?? (await forkFileIdentity(artifact.source))))
          throw new Error('Fork file ownership changed')
        await rm(artifact.target)
      } catch (error) {
        if (!isMissing(error)) throw error
      }
    }
    if (resources.workspace && resources.workspaceDisposition !== 'retained') {
      const expected = agentWorkspaceService.buildSystemWorkspacePath(
        application.getPath('feature.agents.system_workspaces'),
        resources.targetSessionId,
        resources.createdAt
      )
      if (path.resolve(expected) !== path.resolve(resources.workspace)) throw new Error('Unowned fork workspace')
      const workspaceInfo = lstatSync(expected, { bigint: true, throwIfNoEntry: false })
      if (workspaceInfo) {
        if (
          !workspaceInfo.isDirectory() ||
          workspaceInfo.ino === 0n ||
          [workspaceInfo.dev, workspaceInfo.ino].join(':') !== resources.workspaceIdentity
        ) {
          throw new Error('Fork workspace ownership is unproven; retained for recovery')
        }
        if (
          workspaceHasReferences(
            expected,
            agentWorkspaceService.list({ includeSystem: true }).map((row) => row.path)
          )
        ) {
          // Terminal retention: releasing the other workspace later must never resurrect deletion.
          resources.workspaceDisposition = 'retained'
          await writeForkResources(resources)
        } else {
          const artifactInfo = lstatSync(resources.artifactDirectory, { bigint: true })
          if (
            !artifactInfo.isDirectory() ||
            artifactInfo.ino === 0n ||
            [artifactInfo.dev, artifactInfo.ino].join(':') !== resources.artifactIdentity
          )
            throw new Error('Fork directory ownership is unproven; retained for recovery')
          // No await between the reference check and detach; later cleanup never targets a recreated workspace.
          const disposal = mkdtempSync(path.join(resources.artifactDirectory, 'workspace-disposal-'))
          renameSync(expected, path.join(disposal, 'workspace'))
        }
      }
    }
    try {
      if ((await lstat(resources.artifactDirectory)).isSymbolicLink()) throw new Error('Fork directory is a link')
      if (
        !resources.artifactIdentity ||
        (await forkFileIdentity(resources.artifactDirectory)) !== resources.artifactIdentity
      ) {
        throw new Error('Fork directory ownership is unproven; retained for recovery')
      }
      await rm(resources.artifactDirectory, { recursive: true, force: true })
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
}

type ForkBinding = ReturnType<typeof agentSessionForkService.readBindingsTx>[number]
type ForkMessage = AgentSessionMessageRecord & { forkAnchor?: unknown; checkpointContextId?: string }

const REBUILD_FALLBACK_REASONS = new Set([
  'runtime_unsupported',
  'legacy_history',
  'not_turn_boundary',
  'history_missing',
  'history_changed',
  'history_corrupt',
  'unsupported_checkpoint'
])

function isRebuildFallback(error: unknown): boolean {
  return error instanceof AgentSessionForkError && REBUILD_FALLBACK_REASONS.has(error.reason)
}

function canForkAtMessage(
  messageId: string,
  rows: readonly Pick<ForkMessage, 'id' | 'role' | 'status' | 'delivery' | 'replyId'>[]
): boolean {
  const index = rows.findIndex((row) => row.id === messageId)
  if (index < 0) return false
  const selected = rows[index]
  if (!isForkableMessageRow(selected)) return false
  if (selected.role === 'assistant') return true
  return !(selected.replyId && rows.slice(0, index).some((row) => row.id === selected.replyId))
}
interface NativeHistoryGroup {
  context: ForkBinding
  rows: ForkMessage[]
}
interface PreparedContext {
  group: NativeHistoryGroup
  result: RuntimeForkResult
}

function groupNativeHistory(
  rows: ForkMessage[],
  contexts: ForkBinding[],
  driver: AgentSessionRuntimeDriver | undefined
): NativeHistoryGroup[] {
  const groups = new Map<string, NativeHistoryGroup>()
  const byId = new Map(contexts.map((context) => [context.id, context]))
  for (const row of rows) {
    const lookupId = row.checkpointContextId ?? row.contextId
    if (lookupId && !byId.has(lookupId)) continue
    const anchor = RuntimeForkAnchorSchema.safeParse(row.forkAnchor)
    if (!anchor.success) continue
    const direct = lookupId ? byId.get(lookupId) : undefined
    if (!direct || !driver?.isForkCheckpoint?.(anchor.data.checkpoint, direct)) {
      throw new AgentSessionForkError('unsupported_checkpoint')
    }
    const context = direct
    let group = groups.get(context.id)
    if (!group) {
      group = { context, rows: [] }
      groups.set(context.id, group)
    }
    group.rows.push(row)
  }
  return [...groups.values()]
}

function remapNativeHistory(rows: ForkMessage[], prepared: PreparedContext[]): void {
  const checkpoints = new Map<string, RuntimeForkCheckpoint>()
  const contextIds = new Map<string, string>()
  for (const { group, result } of prepared) {
    group.rows.forEach((row, index) => checkpoints.set(row.id, result.checkpoints[index]))
    if (result.contextId) contextIds.set(group.context.id, result.contextId)
  }
  for (const row of rows) {
    const anchor = RuntimeForkAnchorSchema.safeParse(row.forkAnchor)
    const checkpoint = checkpoints.get(row.id)
    if (anchor.success && checkpoint) {
      row.forkAnchor = RuntimeForkAnchorSchema.parse({
        ...anchor.data,
        checkpoint
      })
    }
    const sourceContextId = row.checkpointContextId ?? row.contextId
    if (sourceContextId) {
      const remapped = contextIds.get(sourceContextId) ?? null
      row.contextId = remapped
      if (row.checkpointContextId) row.checkpointContextId = remapped ?? undefined
    }
  }
}

function cloneMessages(
  rows: readonly ForkMessage[],
  targetSessionId: string,
  prepared: PreparedContext[],
  selectedMessageId: string
): {
  messages: AgentSessionMessageRecord[]
  checkpoints: Array<{ contextId: string; messageId: string; checkpoint: unknown }>
} {
  // Preserve the existing (createdAt, id) order even when several source rows share a timestamp.
  const newIds = rows.map(() => randomUUID()).sort()
  const ids = new Map(rows.map((row, index) => [row.id, newIds[index]]))
  const copiedParts = new Map(rows.flatMap((row) => row.partIds ?? []).map((id) => [id, randomUUID()]))
  let markerPos = 0
  for (const row of rows) {
    markerPos = Math.max(markerPos, row.pos ?? 0)
    for (const pos of row.partPositions ?? []) markerPos = Math.max(markerPos, pos ?? 0)
  }
  markerPos++
  // oxlint-disable-next-line no-restricted-globals -- Fork once: isolate the selected branch rows before assigning destination IDs.
  const messages = rows.map((row) => structuredClone(row))
  remapNativeHistory(messages, prepared)
  const checkpoints: Array<{ contextId: string; messageId: string; checkpoint: unknown }> = []
  const cloned = messages.map((row) => {
    const data = row.data
    const newMessageId = ids.get(row.id)!
    const targetContextId = row.contextId
    const anchor = RuntimeForkAnchorSchema.safeParse(row.forkAnchor)
    if (anchor.success && targetContextId) {
      checkpoints.push({
        contextId: targetContextId,
        messageId: newMessageId,
        checkpoint: {
          ...anchor.data,
          excludedMessageIds: anchor.data.excludedMessageIds?.flatMap((id) => (ids.has(id) ? [ids.get(id)!] : []))
        }
      })
    }
    // Task events are live execution registries, not conversation content.
    const retained = (data.parts ?? []).flatMap((part, index) =>
      part.type === 'data-agent-task-event' || part.type === 'data-agent-session-fork' ? [] : [index]
    )
    const partIds = retained.map((index) => copiedParts.get(row.partIds?.[index] ?? '') ?? randomUUID())
    const partPositions = retained.map((index) => row.partPositions?.[index] ?? null)
    data.parts = data.parts
      ?.filter((part) => part.type !== 'data-agent-task-event' && part.type !== 'data-agent-session-fork')
      .map((part) => {
        if (part.type === 'data-compaction-anchor' && typeof part.data.firstKeptMessageId === 'string') {
          return {
            ...part,
            data: { ...part.data, firstKeptMessageId: ids.get(part.data.firstKeptMessageId.trim()) }
          }
        }
        if (part.type === 'data-translation' && part.data.sourceBlockId) {
          return {
            ...part,
            data: {
              ...part.data,
              sourceBlockId:
                copiedParts.get(part.data.sourceBlockId) ?? ids.get(part.data.sourceBlockId) ?? part.data.sourceBlockId
            }
          }
        }
        if (!('toolCallId' in part)) return part
        if (
          part.state === 'approval-requested' ||
          part.state === 'approval-responded' ||
          part.state === 'input-available' ||
          part.state === 'input-streaming'
        ) {
          const interrupted = {
            toolCallId: part.toolCallId,
            input: part.input,
            state: 'output-error' as const,
            errorText: t('agent.session.fork.execution_not_inherited')
          }
          return part.type === 'dynamic-tool'
            ? { ...interrupted, type: part.type, toolName: part.toolName }
            : { ...interrupted, type: part.type }
        }
        const copy = { ...part }
        delete copy.approval
        return copy
      })
    if (row.id === selectedMessageId) {
      partIds.push(randomUUID())
      partPositions.push(markerPos)
      data.parts = [
        ...(data.parts ?? []),
        { type: 'data-agent-session-fork', data: { sourceSessionId: row.sessionId } }
      ]
    }
    const cleanRow = { ...row }
    delete cleanRow.forkAnchor
    return {
      ...cleanRow,
      id: newMessageId,
      sessionId: targetSessionId,
      contextId: targetContextId,
      replyId: row.replyId ? (ids.get(row.replyId) ?? null) : null,
      partIds,
      partPositions,
      data,
      stats: null,
      ftsRowid: null,
      delivery: null,
      deliveryStatus: null,
      deliveryTurnRef: null,
      deliveryInReplyTo: null,
      deliverySenderSessionId: null
    }
  })
  return { messages: cloned, checkpoints }
}
