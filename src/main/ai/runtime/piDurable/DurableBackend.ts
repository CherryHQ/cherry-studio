import { createHash, randomUUID } from 'node:crypto'

import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { ConversationId, EntryId, ModelRef, Registry, Storage, TaskId } from '@earendil-works/pi-durable'

import { application } from '@application'
import type { HostPorts, BehaviorEvent, CallRef } from '@cherrystudio/agent-behavior'
import { runtimeId, type Thread, type ThreadId } from '@cherrystudio/agent-runtime'
import type {
  DurableFollowup,
  DurableRecoveryWork,
  PiDurableAgentChange,
  PiDurableRuntime
} from '@cherrystudio/agent-runtime-pi-durable'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { isManagedScheduleContext } from '@data/services/managedScheduleContext'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { openDurableStorage, prepareDurableRoot } from '@main/ai/agentSession/durableNativeContext'
import { createPiTelemetry } from '@main/ai/observability'
import { planModelTransportRetry, type RecoverableModelTransportFailure } from '@main/ai/runtime/aiSdk'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { Model } from '@shared/data/types/model'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { Sequencer } from '@shared/utils/async'
import { createLocalError } from '@shared/utils/localError'
import { getRawModelId } from '@shared/utils/model'

import { type AgentRuntimeConnectInput, type AgentRuntimeEvent, unavailableNativeContext } from '../types'
import { prepareDurableDesktop } from './durableDesktop'
import { createDurableMediaTasksExtension } from './durableMediaExtension'
import { readDurableRequest } from './durableRequest'
import { createPiGatewayModelBinding } from './gatewayModelBinding'
import { verifyScheduledRecovery } from './managedScheduleRoot'
import { createPiBehaviorHost } from './piBehaviorHost'
import { projectFollowupEdit } from './recoverDurableReplies'

type Binding = Awaited<ReturnType<typeof createPiGatewayModelBinding>>
type Behavior = Awaited<ReturnType<typeof createPiBehaviorHost>>
function privateRootDiagnostics(input: AgentRuntimeConnectInput, context: AgentSessionContextRow): boolean {
  if (input.managedSchedule) return true
  try {
    if (
      application
        .getExisting('AgentSessionRuntimeService')
        ?.requiresPrivateModelDiagnostics?.(input.sessionId, context.id)
    )
      return true
    const tx = application.get('DbService').getDb()
    return assistantWorkService.hasScheduledDeliveryHistoryTx(
      tx,
      context.sessionId,
      contexts.latestMessageIdForContextTx(tx, context.sessionId, context.id) ?? input.branchHead,
      context.id
    )
  } catch {
    return true
  }
}

export interface DurableRoot {
  context: AgentSessionContextRow
  input: AgentRuntimeConnectInput
  desktop: Awaited<ReturnType<typeof prepareDurableDesktop>>
  behavior: Behavior
  agent: PiDurableAgentChange
  sink?: {
    event(event: AgentRuntimeEvent): void
    behavior(event: BehaviorEvent): void
    usage: Parameters<typeof createPiGatewayModelBinding>[3]
    retry: Parameters<typeof createPiGatewayModelBinding>[5]
    placed(input: string | undefined, promotion?: { replyId?: string }): void
    followups(queue: readonly DurableFollowup[], paused: boolean): void
  }
}
const logger = loggerService.withContext('DurableBackend')

/** One Harness and its host resources for a native store; connections only borrow root accesses. */
export class DurableBackend {
  runtime!: PiDurableRuntime
  private readonly recoveryUsage = new Set<string>()
  private readonly roots = new Map<string, DurableRoot>()
  private readonly preparedRoots = new Map<string, { root: DurableRoot; attaching: boolean }>()
  private readonly nativeRoots = new Map<ThreadId, string>()
  private readonly transportFailures = new WeakMap<AssistantMessage, RecoverableModelTransportFailure>()

  private readonly retired = new Set<DurableRoot>()
  private readonly deferredReclaims = new Map<string, TaskId>()
  private readonly hostOperations = new Sequencer()
  private models?: Binding['modelRuntime']
  private shutdownPromise?: Promise<void>
  private stopping = false
  private nativeStopped = false

  private constructor(
    private readonly registry: Registry,
    private readonly storage: Storage
  ) {}

  get isStopping(): boolean {
    return this.stopping
  }

  static async restoredInput(context: AgentSessionContextRow, storage: Storage): Promise<AgentRuntimeConnectInput> {
    const session = agentSessionService.getById(context.sessionId)
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    const saved = context.nativeThreadId && (await readDurableRequest(storage, context.nativeThreadId))
    if (!saved && personalAssistantService.getPurpose(session.id) !== 'ordinary')
      throw new Error('Recovering a managed root requires its original request model')
    const modelId = (saved && saved.modelId) || session.model || agent?.model
    if (!agent || !modelId) throw new Error('Durable root has no executable product configuration')
    const db = application.get('DbService').getDb()
    const input = {
      sessionId: session.id,
      branchHead:
        contexts.latestMessageIdForContextTx(db, context.sessionId, context.id) ??
        getAgentSessionHead(db, context.sessionId) ??
        undefined,
      agentId: agent.id,
      modelId,
      ...saved
    }
    await verifyScheduledRecovery(input, context, storage)
    return input
  }

  static async readWork(backendId: string, storage: Storage) {
    const { readDurableWork } = await import('@cherrystudio/agent-runtime-pi-durable')
    return readDurableWork(storage, (root) => !!contexts.rootForThread(backendId, root))
  }

  static async open(
    input: AgentRuntimeConnectInput,
    context: AgentSessionContextRow,
    discovered: DurableRecoveryWork | undefined,
    retainFailedOwner: (owner: DurableBackend) => void
  ) {
    const [{ BACKGROUND_CONTEXT }, { createRegistry }, { createPiDurableRuntime }] = await Promise.all([
      import('@earendil-works/chord/context'),
      import('@earendil-works/pi-durable'),
      import('@cherrystudio/agent-runtime-pi-durable')
    ])
    const registry = createRegistry()
    registry.install(createDurableMediaTasksExtension())
    // Store preparation precedes all workspace access by the runtime.
    const root = await prepareDurableRoot(context.id).catch((error: unknown) => {
      input.onStartupReleased?.()
      throw error
    })
    if ('status' in root) return root
    const owner = new DurableBackend(registry, root.storage)
    const closeFailedOpen = async () => {
      try {
        await owner.shutdown()
      } catch (error) {
        if (owner.recoveryUsage.size) retainFailedOwner(owner)
        throw error
      }
    }
    let storageOwned = true
    const durableStoreId = context.durableStoreId!
    try {
      const recovery = discovered ?? (await DurableBackend.readWork(durableStoreId, root.storage))
      const pending: DurableRoot[] = []
      const rootContexts = new Map<ThreadId, string>()
      for (const nativeId of new Set(recovery.roots.values())) {
        const binding = contexts.rootForThread(durableStoreId, nativeId)
        if (!binding) throw new Error('Unfinished Durable conversation has no product host')
        if (
          (input.managedSchedule || isManagedScheduleContext(binding)) &&
          (!discovered || !input.managedSchedule || binding.id !== context.id || recovery.roots.size !== 1)
        )
          throw new Error('Unfinished private work requires its own recovery')
        const request =
          binding.id === context.id && !recovery.executingRoots.has(nativeId)
            ? input
            : await DurableBackend.restoredInput(binding, root.storage)
        // connect() already protects its requested root. Recovery can also start other roots in this store.
        if (discovered || binding.id !== context.id) {
          const usageId = await application.get('AgentWorkspaceStorageService').acquireUsage(
            {
              sessionId: binding.sessionId,
              cwd: getSessionWorkingDirectory(agentSessionService.getById(binding.sessionId)),
              owner: { kind: 'runtime', contextId: binding.id }
            },
            { waitForReclaim: true }
          )
          owner.recoveryUsage.add(usageId)
        }
        const prepared = await owner.prepare(request, binding, recovery.modelRefs.get(nativeId))
        rootContexts.set(nativeId, binding.id)
        pending.push(prepared)
      }
      if (!pending.some((host) => host.context.id === context.id)) await owner.prepare(input, context)
      for (const [thread, nativeId] of recovery.roots) owner.nativeRoots.set(thread, rootContexts.get(nativeId)!)
      storageOwned = false
      const created = await createPiDurableRuntime({
        backendId: runtimeId(durableStoreId),
        openStorage: async () => root.storage,
        harness: {
          settings: {
            retry: {
              enabled: false,
              resumeInterrupted: true,
              transportRetry: (message, state) => planModelTransportRetry(owner.transportFailures.get(message), state)
            }
          },
          telemetry: createPiTelemetry({
            isEnabled: () => application.get('PreferenceService').get('app.developer_mode.enabled'),
            getParent: (attributes) => {
              const id = attributes['conversation.id']
              const rootId = typeof id === 'number' && owner.nativeRoots.get(runtimeId(String(id)))
              const root = rootId ? owner.roots.get(rootId) : undefined
              return root?.input.trace && !privateRootDiagnostics(root.input, root.context)
                ? root.input.trace
                : undefined
            }
          }),
          models: owner.models!,
          registry: owner.registry,
          env: (target) => owner.forThread(runtimeId(String(target.conversationId))).desktop.environment,
          conversationCreated: (_tx, record) => {
            const parent = record.owner && owner.nativeRoots.get(runtimeId(String(record.owner.conversationId)))
            if (parent) owner.nativeRoots.set(runtimeId(String(record.id)), parent)
          }
        },
        behavior: {
          host: owner.host(),
          recovery,
          owns: (thread) => owner.nativeRoots.has(thread),
          configureRoot: (thread) => owner.forThread(thread).agent,
          configureChild: async ({ thread, parent, modelKey, fork }) => {
            const host = owner.forThread(parent.id)
            owner.nativeRoots.set(thread.id, host.context.id)
            if (
              host.input.managedSchedule ||
              host.input.managedScheduleInitialization ||
              host.input.managedScheduleWake
            )
              throw new Error('Restricted scheduled turns cannot start child agents.')
            const binding = await host.behavior.configureChild({ thread, modelKey })
            const inheritParentContext =
              fork || host.desktop.snapshot.agent.configuration?.subagent_context === 'inherit'
            return {
              ...(inheritParentContext ? host.desktop.inheritAgentConfig : host.desktop.childAgentConfig),
              model: { provider: binding.model.provider, modelId: binding.model.id }
            }
          }
        },
        onInputPlaced: (id, thread, promotion) => owner.forThread(thread).sink?.placed(id, promotion),
        onFollowupsChanged: (thread, queue, paused) => {
          const root = owner.forThread(thread)
          if (root.context.nativeThreadId !== thread) return
          for (const edit of queue) projectFollowupEdit(root.context, edit.inputId, edit)
          root.sink?.followups(queue, paused)
        },
        onFollowupEdit: (thread, inputId, edit) => {
          const root = owner.forThread(thread)
          if (root.context.nativeThreadId === thread) projectFollowupEdit(root.context, inputId, edit)
        },
        // A diagnostic only: Durable keeps its work and records a real failure as the input's outcome.
        onError: (error) => logger.error('Durable backend failed', { durableStoreId, error })
      })
      if (created.status !== 'confirmed') {
        const { operation, code, message } = created.error
        const failure = createLocalError(message)
        if (!failure.message) failure.message = `Pi Durable ${operation}: ${code}`
        failure.name = 'PiDurableInitializationError'
        throw failure
      }
      const runtime = created.value
      owner.runtime = { ...runtime, open: (ref) => owner.openThread(runtime, ref) }
      owner.runtime.durable.observeCommits({
        advance({ changes }) {
          for (const [contextId, blocker] of owner.deferredReclaims) {
            if (
              !changes.some(
                (change) =>
                  change.type === 'task' && change.value.id === blocker && change.value.state.status === 'terminal'
              )
            )
              continue
            owner.deferredReclaims.delete(contextId)
            owner.retryReclaim(contextId)
          }
        },
        end() {
          owner.nativeStopped = true
          owner.deferredReclaims.clear()
        }
      })
      for (const refs of recovery.modelRefs.values())
        for (const ref of refs)
          if (!owner.models!.getModel(ref.provider, ref.modelId))
            throw new Error('Durable checkpoint model binding is unavailable')
      const host = owner.roots.get(context.id)!
      const opened = root.nativeId
        ? await owner.runtime.open({ backendId: runtimeId(durableStoreId), id: runtimeId(root.nativeId) })
        : await owner.runtime.create({
            ownership: { kind: 'ownerless' },
            agent: host.agent,
            init: async (tx, id) => {
              await root.init(tx, id)
              owner.nativeRoots.set(runtimeId(String(id)), host.context.id)
            }
          })
      if (opened.status === 'rejected' && opened.error.code === 'not-found')
        return closeFailedOpen().then(() => unavailableNativeContext(context, opened.error.message))
      if (opened.status !== 'confirmed') throw new Error(opened.error.message)
      owner.bind(host, Number(opened.value.thread.id) as ConversationId)
      await opened.value.release()
      return { owner, pending, root: host, recovery }
    } catch (error) {
      try {
        if (storageOwned) await root.storage.close(BACKGROUND_CONTEXT)
      } finally {
        await closeFailedOpen()
      }
      input.onStartupReleased?.()
      throw error
    }
  }

  private bind(root: DurableRoot, id: ConversationId) {
    root.context = contexts.bindContext(root.context.id, String(id))
    this.nativeRoots.set(runtimeId(String(id)), root.context.id)
  }

  prepare(
    input: AgentRuntimeConnectInput,
    context: AgentSessionContextRow,
    checkpoints: readonly ModelRef[] = []
  ): Promise<DurableRoot> {
    return this.hostOperations.queue(() => this.prepareHost(input, context, checkpoints))
  }

  private async prepareHost(
    input: AgentRuntimeConnectInput,
    context: AgentSessionContextRow,
    checkpoints: readonly ModelRef[]
  ): Promise<DurableRoot> {
    if (this.stopping) throw new Error('Durable backend is closing')
    const previous = this.roots.get(context.id)
    if (previous?.input === input) return previous
    let host: DurableRoot
    const desktop = await prepareDurableDesktop(input, (event) => this.roots.get(context.id)?.sink?.event(event), {
      contextId: context.id,
      namespace: randomUUID(),
      ...(context.parentContextId === null &&
        context.sessionId === input.sessionId && {
          getNativeRootThreadId: () =>
            host && this.roots.get(context.id) === host ? (host.context.nativeThreadId ?? undefined) : undefined,
          readSubmission: (id, context) => this.storage.submission(id, context)
        })
    })
    try {
      const bindModel = (model: Model, provider = providerService.getByProviderId(model.providerId)) => {
        const modelId = formatGatewayModelId(model.providerId, getRawModelId(model))
        const frozen = JSON.stringify([
          context.id,
          model.id,
          input.reasoningEffort ?? 'default',
          input.serviceTier ?? 'standard',
          input.fastMode === true
        ])
        const name = `cherry-gateway/${createHash('sha256').update(frozen).digest('hex')}`
        const aliases = checkpoints.filter((ref) => ref.modelId === modelId).map((ref) => ref.provider)
        return createPiGatewayModelBinding(
          input,
          provider,
          model,
          (...args) => host.sink?.usage?.(...args),
          this.models,
          (...args) => host.sink?.retry?.(...args),
          {
            nativeProviders: [name, ...aliases],
            transportFailures: this.transportFailures,
            requiresPrivateDiagnostics: () => privateRootDiagnostics(input, host?.context ?? context)
          }
        )
      }
      const binding = await bindModel(desktop.snapshot.model, desktop.snapshot.provider)
      this.models = binding.modelRuntime
      const behavior = await createPiBehaviorHost({
        contextId: context.id,
        coordinatorRoot: desktop.coordinatorRoot,
        workApprovals: desktop.workApprovals,
        input,
        root: () => runtimeId(this.roots.get(context.id)?.context.nativeThreadId ?? context.nativeThreadId ?? '0'),
        binding,
        model: desktop.snapshot.model,
        rootModelKey: `${desktop.snapshot.model.providerId}/${formatGatewayModelId(desktop.snapshot.model.providerId, getRawModelId(desktop.snapshot.model))}`,
        approval: desktop.approval,
        bindModel,
        emit: (event) => host.sink?.event(event),
        observe: (event) => host.sink?.behavior(event),
        usageSessionId: (thread) => this.usageSessionId(thread),
        toolCallIdentity: (call) => this.toolCallIdentity(context.durableStoreId!, call)
      })
      const saved = context.nativeThreadId && (await readDurableRequest(this.storage, context.nativeThreadId))
      const restoreCompaction =
        !input.managedScheduleInitialization &&
        !input.managedScheduleWake &&
        saved &&
        (saved.managedScheduleInitialization || saved.managedScheduleWake)
      host = {
        context,
        input,
        desktop,
        behavior,
        agent: {
          ...desktop.agentConfig,
          ...(desktop.coordinatorRoot && { disabledBehaviorTools: ['AskUserQuestion'] }),
          ...(restoreCompaction ? { compaction: null } : {}),
          model: { provider: binding.model.provider, modelId: binding.model.id }
        }
      }
      for (const extension of desktop.registry.snapshot().installed()) this.registry.install(extension)
      if (previous) {
        const abandoned = this.preparedRoots.get(context.id)
        if (abandoned) this.retirePrepared(abandoned.root)
        this.preparedRoots.set(context.id, { root: host, attaching: false })
      } else {
        this.roots.set(context.id, host)
      }
      if (context.nativeThreadId) this.nativeRoots.set(runtimeId(context.nativeThreadId), context.id)
      return host
    } catch (error) {
      await desktop.close()
      throw error
    }
  }

  private async openThread(runtime: PiDurableRuntime, ref: Thread) {
    const contextId = this.nativeRoots.get(ref.id)
    const prepared = contextId && this.preparedRoots.get(contextId)
    // The connection installs its sink immediately before opening the root. Other opens borrow the native handle.
    if (
      !prepared ||
      prepared.attaching ||
      !prepared.root.sink ||
      prepared.root.context.nativeThreadId !== ref.id ||
      prepared.root.context.durableStoreId !== ref.backendId
    ) {
      return runtime.open(ref)
    }
    prepared.attaching = true
    const host = prepared.root
    const opened = await runtime.open(ref)
    if (opened.status !== 'confirmed') {
      await this.hostOperations.queue(() => this.retirePrepared(host))
      return opened
    }

    const handle = opened.value
    return {
      ...opened,
      value: {
        ...handle,
        durable: {
          ...handle.durable,
          configure: (change: PiDurableAgentChange) => {
            if (change !== host.agent) return handle.durable.configure(change)
            return this.hostOperations.queue(async () => {
              const id = host.context.id
              if (this.stopping || this.preparedRoots.get(id) !== prepared)
                throw new Error('Durable root is unavailable')
              try {
                await handle.durable.configure(change)
              } catch (error) {
                this.retirePrepared(host)
                throw error
              }
              this.preparedRoots.delete(id)
              this.retired.add(this.roots.get(id)!)
              this.roots.set(id, host)
            })
          }
        },
        release: async () => {
          try {
            await handle.release()
          } finally {
            const id = host.context.id
            if (this.preparedRoots.get(id) === prepared) {
              await this.hostOperations.queue(() => this.retirePrepared(host))
            } else if (
              this.roots.get(id) === host &&
              !this.stopping &&
              !this.deferredReclaims.has(id) &&
              [...this.retired].some((item) => item.context.id === id)
            ) {
              try {
                await this.hostOperations.queue(() => this.reclaimRetiredHost(host))
              } catch (error) {
                logger.warn('Failed to reclaim retired durable desktop on handle release', { contextId: id, error })
              }
            }
          }
        }
      }
    }
  }

  private retirePrepared(host: DurableRoot) {
    const id = host.context.id
    if (this.preparedRoots.get(id)?.root !== host) return
    this.preparedRoots.delete(id)
    this.retired.add(host)
    if (!this.deferredReclaims.has(id)) this.retryReclaim(id)
  }

  registerChild(thread: ThreadId, rootContextId: string): void {
    this.nativeRoots.set(thread, rootContextId)
  }

  registerRootThread(thread: ThreadId, contextId: string): void {
    this.nativeRoots.set(thread, contextId)
  }

  retireRoot(root: DurableRoot): Promise<void> {
    return this.hostOperations.queue(async () => {
      root.sink = undefined
      if (this.roots.get(root.context.id) === root) this.roots.delete(root.context.id)
      for (const [thread, contextId] of this.nativeRoots) {
        if (contextId === root.context.id) this.nativeRoots.delete(thread)
      }
      for (const extension of root.desktop.registry.snapshot().installed()) {
        this.registry.uninstall(extension)
      }
      try {
        await root.desktop.close()
      } catch (error) {
        this.retired.add(root)
        logger.warn('Failed to close retired durable desktop; retaining for shutdown', {
          contextId: root.context.id,
          error
        })
      }
    })
  }

  private forThread(thread: ThreadId): DurableRoot {
    const id = this.nativeRoots.get(thread)
    const root = id && this.roots.get(id)
    if (!root) throw new Error(`Durable conversation ${thread} has no product host`)
    return root
  }

  private async usageSessionId(thread: ThreadId): Promise<string> {
    const root = this.forThread(thread)
    const find = async (id: ThreadId): Promise<AgentSessionContextRow> => {
      if (id === root.context.nativeThreadId) return root.context
      const opened = await this.runtime.open({ backendId: runtimeId(root.context.durableStoreId!), id })
      if (opened.status !== 'confirmed') throw new Error(opened.error.message)
      try {
        const relation = await opened.value.durable.relation()
        if (!relation?.origin) throw new Error('Durable child origin is unavailable')
        const parent = await find(relation.parent.id)
        return contexts.child(parent.id, id, relation.origin.toolCallId, relation.origin.description ?? id)
      } finally {
        await opened.value.release()
      }
    }
    return (await find(thread)).sessionId
  }

  private async toolCallIdentity(backendId: string, call: CallRef) {
    const opened = await this.runtime.open({ backendId: runtimeId(backendId), id: call.thread })
    if (opened.status !== 'confirmed') throw new Error(opened.error.message)
    try {
      const id = await opened.value.durable.behaviorToolCallId(call)
      if (!id) throw new Error('Durable behavior call has no native identity')
      return { toolCallId: id, parentToolCallId: (await opened.value.durable.relation())?.origin?.toolCallId }
    } finally {
      await opened.value.release()
    }
  }

  private host(): HostPorts {
    const host = (thread: ThreadId) => this.forThread(thread).behavior.host
    const global = () => this.roots.values().next().value!.behavior.host
    return {
      approvals: {
        facts: (call, tool) => host(call.thread).approvals.facts(call, tool),
        ask: (request, signal) => host(request.call.thread).approvals.ask(request, signal)
      },
      questions: { ask: (request, signal) => host(request.call.thread).questions.ask(request, signal) },
      models: {
        find: (query, thread) => host(thread).models.find(query, thread),
        current: (thread) => host(thread).models.current(thread)
      },
      verifier: { verify: (request, signal) => host(request.thread).verifier.verify(request, signal) },
      outputStore: { save: (file) => global().outputStore.save(file) },
      observation: { emit: (event) => host(event.thread).observation.emit(event) },
      settings: {
        permissionMode: (thread) => host(thread).settings.permissionMode(thread),
        attendance: (thread) => host(thread).settings.attendance(thread),
        goalDefaults: () => global().settings.goalDefaults(),
        autonomy: () => global().settings.autonomy(),
        maxBackground: () => global().settings.maxBackground(),
        offloadThreshold: () => global().settings.offloadThreshold()
      }
    }
  }

  async acknowledgeChild(backendId: string, thread: ThreadId, through: EntryId): Promise<void> {
    const [{ acknowledgeChildArchive }, { BACKGROUND_CONTEXT }, { createSession }] = await Promise.all([
      import('@cherrystudio/agent-runtime-pi-durable'),
      import('@earendil-works/chord/context'),
      import('@earendil-works/pi-durable')
    ])
    const closed = this.shutdownPromise
    if (closed) await closed
    const reopened = closed ? createSession(await openDurableStorage(contexts.durableStore(backendId))) : undefined
    const session = reopened ?? this.runtime.durable
    try {
      await session.commit(
        (tx) => acknowledgeChildArchive(tx, Number(thread) as ConversationId, through),
        BACKGROUND_CONTEXT
      )
    } finally {
      await reopened?.close(BACKGROUND_CONTEXT)
    }
  }

  reclaimRetired(root: DurableRoot): Promise<void> {
    return this.hostOperations.queue(() => this.reclaimRetiredHost(root))
  }

  private retryReclaim(contextId: string) {
    void this.hostOperations
      .queue(async () => {
        const root = this.roots.get(contextId)
        if (root) await this.reclaimRetiredHost(root)
      })
      .catch((error) => logger.warn('Failed to retry retired durable desktop reclamation', { contextId, error }))
  }

  private async reclaimRetiredHost(root: DurableRoot): Promise<void> {
    if (this.stopping || this.roots.get(root.context.id) !== root) return
    const candidates = [...this.retired].filter((item) => item.context.id === root.context.id)
    if (candidates.length === 0) return
    const rootThreadId = root.context.nativeThreadId ?? contexts.context(root.context.id)?.nativeThreadId
    if (!rootThreadId) return

    const [{ AgentDoc }, { BACKGROUND_CONTEXT }, { nonterminalTaskStates }] = await Promise.all([
      import('@earendil-works/pi-durable'),
      import('@earendil-works/chord/context'),
      import('@cherrystudio/agent-runtime-pi-durable')
    ])

    const currentByBase = new Map(
      root.desktop.registry
        .snapshot()
        .installed()
        .map((extension) => [extensionBaseName(extension.name), extension.name] as const)
    )
    const retiredReplacements = new Map<string, string | undefined>()
    for (const candidate of candidates) {
      for (const extension of candidate.desktop.registry.snapshot().installed()) {
        retiredReplacements.set(extension.name, currentByBase.get(extensionBaseName(extension.name)))
      }
    }
    const rootConversationId = Number(rootThreadId) as ConversationId

    const reclaimed = await this.runtime.durable.commit(async (tx) => {
      this.deferredReclaims.delete(root.context.id)
      const subtree: ConversationId[] = [rootConversationId]
      const seen = new Set<ConversationId>([rootConversationId])
      for (let index = 0; index < subtree.length; index++) {
        const ownerConversationId = subtree[index]
        let cursor: Parameters<typeof tx.scanConversations>[2]
        do {
          const page = await tx.scanConversations({ ownerConversationId }, 256, cursor)
          for (const child of page.items) {
            if (seen.has(child.id)) continue
            seen.add(child.id)
            subtree.push(child.id)
          }
          cursor = page.next
        } while (cursor)
      }

      for (const conversationId of subtree) {
        for (const status of nonterminalTaskStates) {
          const {
            items: [blocker]
          } = await tx.scanTasks({ conversationId, status }, 1)
          if (blocker) {
            // Record the blocker on the mutation line before its terminal commit can publish.
            this.deferredReclaims.set(root.context.id, blocker.id)
            return false
          }
        }
      }

      for (const conversationId of subtree) {
        if (conversationId === rootConversationId) continue
        const doc = await tx.doc(AgentDoc, conversationId)
        const updated = rewriteRetiredExtensions(doc.extensions, retiredReplacements)
        if (updated !== undefined) doc.extensions = updated
      }
      return true
    }, BACKGROUND_CONTEXT)

    if (!reclaimed) return

    for (const candidate of candidates) {
      for (const extension of candidate.desktop.registry.snapshot().installed()) {
        this.registry.uninstall(extension)
      }
    }
    for (const candidate of candidates) {
      try {
        await candidate.desktop.close()
        this.retired.delete(candidate)
      } catch (error) {
        logger.warn('Failed to close retired durable desktop; retaining for retry', {
          contextId: candidate.context.id,
          error
        })
      }
    }
  }

  ownsRecoveryUsage(id: string): boolean {
    return this.stopping && this.recoveryUsage.has(id)
  }

  shutdown(): Promise<void> {
    return (this.shutdownPromise ??= this.hostOperations
      .queue(() => this.stop())
      .catch((error) => {
        this.shutdownPromise = undefined
        for (const id of this.recoveryUsage) application.get('AgentWorkspaceStorageService').markUsageUnconfirmed(id)
        throw error
      }))
  }
  private async stop(): Promise<void> {
    this.stopping = true
    this.deferredReclaims.clear()
    if (!this.runtime) return this.closeHosts()
    const result = await this.runtime.shutdown()
    if (result.status !== 'confirmed') {
      if (!this.nativeStopped) throw new Error(result.error.message)
      logger.warn('Durable runtime shutdown did not confirm after the native scheduler stopped', {
        error: result.error
      })
    }
    await this.closeHosts()
  }
  private async closeHosts() {
    const errors: unknown[] = []
    const prepared = [...this.preparedRoots.values()].map(({ root }) => root)
    for (const root of [...this.roots.values(), ...prepared, ...this.retired]) {
      try {
        await root.desktop.close()
        if (this.roots.get(root.context.id) === root) this.roots.delete(root.context.id)
        if (this.preparedRoots.get(root.context.id)?.root === root) this.preparedRoots.delete(root.context.id)
        this.retired.delete(root)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw errors[0]
    // The shared scheduler retains desktops across individual connection releases.
    for (const id of this.recoveryUsage) {
      application.get('AgentWorkspaceStorageService').releaseUsage(id)
      this.recoveryUsage.delete(id)
    }
  }
}

function extensionBaseName(name: string): string {
  const slash = name.indexOf('/')
  return slash === -1 ? name : name.slice(slash + 1)
}

function replaceExtensionList(
  names: readonly string[],
  retired: ReadonlyMap<string, string | undefined>
): string[] | undefined {
  let matched = false
  const result: string[] = []
  const seen = new Set<string>()
  const pushUnique = (name: string) => {
    if (seen.has(name)) return
    seen.add(name)
    result.push(name)
  }
  for (const name of names) {
    if (!retired.has(name)) {
      pushUnique(name)
      continue
    }
    matched = true
    const replacement = retired.get(name)
    if (replacement) pushUnique(replacement)
  }
  return matched ? result : undefined
}

function rewriteRetiredExtensions(
  extensions: readonly string[] | { readonly add?: readonly string[]; readonly remove?: readonly string[] } | undefined,
  retired: ReadonlyMap<string, string | undefined>
): string[] | { add?: string[]; remove?: string[] } | undefined {
  if (Array.isArray(extensions)) return replaceExtensionList(extensions, retired)
  if (!extensions || typeof extensions !== 'object') return undefined
  const patch = extensions as { readonly add?: readonly string[]; readonly remove?: readonly string[] }
  const nextAdd = patch.add ? replaceExtensionList(patch.add, retired) : undefined
  const nextRemove = patch.remove?.some((name) => retired.has(name))
    ? patch.remove.filter((name) => !retired.has(name))
    : undefined
  if (!nextAdd && !nextRemove) return undefined
  return {
    ...(nextAdd !== undefined ? { add: nextAdd } : patch.add !== undefined ? { add: [...patch.add] } : {}),
    ...(nextRemove !== undefined
      ? { remove: nextRemove }
      : patch.remove !== undefined
        ? { remove: [...patch.remove] }
        : {})
  }
}
