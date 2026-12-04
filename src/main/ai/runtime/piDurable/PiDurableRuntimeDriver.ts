import fs from 'node:fs/promises'

import type { ConversationId, Cursor, LiveRun, Storage } from '@earendil-works/pi-durable'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import type { DurableRecoveryWork } from '@cherrystudio/agent-runtime-pi-durable'
import { hasPendingRestore } from '@data/db/restore/restoreJournal'
import type { AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { modelService } from '@data/services/ModelService'
import { loggerService } from '@logger'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { matchesDurableContext, openDurableStorage } from '@main/ai/agentSession/durableNativeContext'
import { asDurableStoreId } from '@main/ai/agentSession/threadOwnership'
import { mintVerifiedStorageReclaim, unlinkVerifiedStorage } from '@main/ai/runtime/verifiedStorageUnlink'
import { isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'
import { SequencerByKey } from '@shared/utils/async'

import { prepareAgentSessionWorkspaceDirectory } from '../agentSessionWorkspace'
import { AgentSessionForkError, type RuntimeForkInput } from '../fork'
import { type AgentRuntimeConnectInput, type AgentSessionRuntimeDriver, unavailableNativeContext } from '../types'
import { DurableBackend, type DurableRoot } from './DurableBackend'
import { prepareDurableBranch } from './durableContext'
import { forkDurable } from './durableFork'
import { readDurableRequest } from './durableRequest'
import { DurableForkCheckpointSchema } from './forkCheckpoint'
import { piCommandCapabilities } from './piCommandCatalog'
import { PiDurableRuntimeConnection } from './PiDurableRuntimeConnection'
import { recoverDurableFollowups } from './recoverDurableReplies'

const logger = loggerService.withContext('PiDurableRuntimeDriver')
type Slot = { owner?: DurableBackend; connections: Map<string, PiDurableRuntimeConnection> }
type Adopt = (root: DurableRoot, connection: PiDurableRuntimeConnection) => void

export class PiDurableRuntimeDriver implements AgentSessionRuntimeDriver {
  readonly type = 'pi-durable'
  readonly commands = piCommandCapabilities
  private readonly backends = new Map<string, Slot>()

  constructor(
    private readonly adopt: Adopt = (root, connection) =>
      application.get('AgentSessionRuntimeService').adoptDurableConnection(root.input, root.context, connection),
    private readonly recoverReply = (scope: { sessionId: string; runId: string }) =>
      application.get('AgentSessionRuntimeService').recoverPendingReplies(scope)
  ) {}

  async readGoalStatus(context: AgentSessionContextRow) {
    if (!context.nativeThreadId || !context.durableStoreId) return null
    const store = contexts.durableStore(context.durableStoreId)
    if (store.state !== 'bound') return null
    const { readDurableGoalStatus } = await import('@cherrystudio/agent-runtime-pi-durable')
    const goal = await readDurableGoalStatus(await openDurableStorage(store, 'ro'), runtimeId(context.nativeThreadId))
    return goal && { ...goal, armed: false }
  }

  private readonly operations = new SequencerByKey<string>()

  private slot(id: string): Slot {
    return this.backends.get(id) ?? { connections: new Map() }
  }

  isForkCheckpoint(
    value: unknown,
    binding?: Pick<AgentSessionContextRow, 'durableStoreId' | 'nativeThreadId'>
  ): boolean {
    const parsed = DurableForkCheckpointSchema.safeParse(value)
    return (
      parsed.success &&
      (!binding ||
        (parsed.data.backendId === binding.durableStoreId && parsed.data.conversationId === binding.nativeThreadId))
    )
  }

  async fork(input: RuntimeForkInput) {
    const checkpoint = DurableForkCheckpointSchema.parse(input.checkpoint)
    if (
      input.sourceBackendId !== checkpoint.backendId ||
      !contexts
        .roots(checkpoint.backendId)
        .some((root) => root.sessionId === input.sourceSessionId && root.nativeThreadId === checkpoint.conversationId)
    )
      throw new AgentSessionForkError('unsupported_checkpoint')
    return this.operations.queue(checkpoint.backendId, async () => {
      const slot = this.backends.get(checkpoint.backendId)
      input.signal.throwIfAborted()
      contexts.markDurableStoreRecoveryCheck(checkpoint.backendId, true)
      await input.recordNativePreparation?.(input.targetSessionId)
      if (slot?.owner) return forkDurable(slot.owner.runtime.durable, input)
      const [{ createSession }, { BACKGROUND_CONTEXT }] = await Promise.all([
        import('@earendil-works/pi-durable'),
        import('@earendil-works/chord/context')
      ])
      const session = createSession(await openDurableStorage(contexts.durableStore(checkpoint.backendId)))
      try {
        return await forkDurable(session, input)
      } finally {
        await session.close(BACKGROUND_CONTEXT)
      }
    })
  }

  async validateSession(session: AgentSessionEntity, opts?: { headless?: boolean }): Promise<void> {
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    const effectiveModel = opts?.headless ? agent?.model : (session.model ?? agent?.model)
    if (!agent || !session.workspace?.path || !effectiveModel)
      throw new Error('Pi Durable requires an agent, workspace and model')
    await prepareAgentSessionWorkspaceDirectory(session)
  }

  async recoverWork(blockedSessions: ReadonlySet<string> = new Set(), canWrite = () => true): Promise<void> {
    for (const store of contexts.durableStoresNeedingRecovery()) {
      if (!canWrite()) return
      try {
        await this.recoverBackend(store, blockedSessions, canWrite)
      } catch (error) {
        logger.warn('Durable store remains pending recovery', { durableStoreId: store.id, error })
      }
    }
  }

  private async recoverProjections(
    store: AgentDurableStoreRow,
    storage: Storage,
    isWritable: (sessionId: string) => boolean,
    scope?: Parameters<typeof recoverDurableFollowups>[3]
  ): Promise<void> {
    const { acknowledged, replies } = await recoverDurableFollowups(store.id, storage, isWritable, scope)
    for (const reply of replies) if (isWritable(reply.sessionId)) await this.recoverReply(reply)
    if (!acknowledged.length) return
    const [{ createSession }, { acknowledgeFollowupProjections }, { BACKGROUND_CONTEXT }] = await Promise.all([
      import('@earendil-works/pi-durable'),
      import('@cherrystudio/agent-runtime-pi-durable'),
      import('@earendil-works/chord/context')
    ])
    const session = createSession(await openDurableStorage(store))
    try {
      await session.commit((tx) => acknowledgeFollowupProjections(tx, acknowledged), BACKGROUND_CONTEXT)
    } finally {
      await session.close(BACKGROUND_CONTEXT)
    }
  }

  private async settleDeletedModels(
    store: AgentDurableStoreRow,
    storage: Storage,
    roots: readonly AgentSessionContextRow[],
    canWrite: () => boolean
  ): Promise<boolean> {
    const [{ createSession, GenerationTask, LiveDoc, settleMissingModelRun }, { BACKGROUND_CONTEXT: ctx }] =
      await Promise.all([import('@earendil-works/pi-durable'), import('@earendil-works/chord/context')])
    let settled = false
    for (const root of roots) {
      if (!canWrite()) break
      const conversationId = Number(root.nativeThreadId) as ConversationId
      const scope = { kind: 'conversation' as const, conversationId }
      const address = await storage.findDocument({ scope, kind: LiveDoc.definition.kind }, 'current', ctx)
      const doc = address && (await storage.document(address.id, 'current', ctx))
      const run = doc?.value.run as LiveRun | undefined
      if (!run?.inputs.length) continue
      const task = await storage.task(run.taskId, ctx)
      if (task?.kind !== GenerationTask.definition.name || task.state.status === 'terminal') continue
      const inputs = (await Promise.all(run.inputs.map((id) => storage.submission(id, ctx)))).filter(
        (input) => input?.status === 'placed' && input.type === 'input'
      )
      if (!inputs.length) continue
      if (!(await matchesDurableContext(storage, conversationId, root.id, ctx)))
        throw new Error('Durable generation does not match its product context')
      const saved = await readDurableRequest(storage, String(conversationId))
      if (!saved) continue
      const { providerId, modelId } = parseUniqueModelId(saved.modelId)
      try {
        modelService.getByKey(providerId, modelId)
        continue
      } catch (error) {
        if (!isDataApiResourceNotFoundError(error, 'Model') || error.details?.id !== `${providerId}/${modelId}`)
          throw error
        await DurableBackend.restoredInput(root, storage)
        if (!canWrite()) break
        const session = createSession(await openDurableStorage(store))
        try {
          if (
            !canWrite() ||
            !(await session.commit(
              (tx) =>
                settleMissingModelRun(tx, conversationId, run.taskId, {
                  modelId: saved.modelId,
                  message: error.message
                }),
              ctx
            ))
          )
            continue
        } finally {
          await session.close(ctx)
        }
      }
      settled = true
      const pending = messages.pendingReplyInputs({ sessionId: root.sessionId, contextId: root.id })
      const replies = new Set(
        pending
          .filter(({ inputId, nativeInputId }) =>
            inputs.some((input) => (input.requestId ? input.requestId === inputId : String(input.id) === nativeInputId))
          )
          .map(({ runId }) => runId)
      )
      for (const runId of replies) {
        if (!canWrite()) break
        await this.recoverReply({ sessionId: root.sessionId, runId })
      }
    }
    return settled
  }

  private async readWork(storeId: string, storage: Storage) {
    const { readDurableWork } = await import('@cherrystudio/agent-runtime-pi-durable')
    return readDurableWork(
      storage,
      (id) => !!contexts.rootForThread(storeId, id),
      (key) => {
        if (!isUniqueModelId(key)) return true
        const { providerId, modelId } = parseUniqueModelId(key)
        try {
          modelService.getByKey(providerId, modelId)
          return true
        } catch (error) {
          if (
            (isDataApiResourceNotFoundError(error, 'Model') && error.details?.id === `${providerId}/${modelId}`) ||
            (isDataApiResourceNotFoundError(error, 'Provider') && error.details?.id === providerId)
          )
            return false
          throw error
        }
      }
    )
  }

  private async saveRecoveryInventory(store: AgentDurableStoreRow, work: DurableRecoveryWork, initialize: boolean) {
    const [{ createSession }, { recoveryIndex }, { BACKGROUND_CONTEXT }] = await Promise.all([
      import('@earendil-works/pi-durable'),
      import('@cherrystudio/agent-runtime-pi-durable'),
      import('@earendil-works/chord/context')
    ])
    const session = createSession(await openDurableStorage(store))
    try {
      await session.commit(async (tx) => {
        const index = await tx.doc(recoveryIndex)
        for (const id of work.suppressedLegacyArchives) index.archives[id] = true
        if (initialize) index.initialized = true
      }, BACKGROUND_CONTEXT)
    } finally {
      await session.close(BACKGROUND_CONTEXT)
    }
  }

  recoverBackend(
    store: AgentDurableStoreRow,
    blockedSessions: ReadonlySet<string>,
    canWrite: () => boolean
  ): Promise<void> {
    return this.operations.queue(store.id, async () => {
      if (!canWrite() || this.backends.get(store.id)?.owner || !contexts.durableStore(store.id).needsRecoveryCheck)
        return
      const [{ BACKGROUND_CONTEXT }, { readFollowupProjections }] = await Promise.all([
        import('@earendil-works/chord/context'),
        import('@cherrystudio/agent-runtime-pi-durable')
      ])
      const storage = await openDurableStorage(store, 'ro')
      let work: DurableRecoveryWork
      let root: AgentSessionContextRow
      let request: AgentRuntimeConnectInput
      try {
        await this.recoverProjections(store, storage, (id) => canWrite() && !blockedSessions.has(id))
        let cursor: Cursor | undefined
        let blockedWithdrawal = false
        do {
          const page = await storage.scanSubmissions({ status: 'unanswered' }, 128, cursor, BACKGROUND_CONTEXT)
          if (!canWrite()) return
          for (const record of page.items) {
            if (
              record.type !== 'input' ||
              record.status !== 'unanswered' ||
              record.reason !== 'aborted' ||
              record.entry !== undefined ||
              !record.requestId
            )
              continue
            const root = contexts.rootForThread(store.id, String(record.conversationId))
            if (!root || messages.inputBinding(root.sessionId, record.requestId)?.contextId !== root.id) continue
            if (blockedSessions.has(root.sessionId)) {
              blockedWithdrawal = true
            } else if (!messages.replyTo(root.sessionId, record.requestId)) {
              messages.markUserMessageUnsent(root.sessionId, record.requestId, root.id)
            }
          }
          cursor = page.next
        } while (cursor)
        work = await this.readWork(store.id, storage)
        const bindings = () => [...new Set(work.roots.values())].map((id) => contexts.rootForThread(store.id, id))
        let roots = bindings()
        if (roots.some((binding) => !binding || blockedSessions.has(binding.sessionId))) return
        if (
          roots.length &&
          (await this.settleDeletedModels(
            store,
            storage,
            roots.filter((root) => !!root),
            canWrite
          ))
        ) {
          work = await this.readWork(store.id, storage)
          roots = bindings()
        }
        if (!roots.length) {
          if (work.needsInventory && canWrite()) await this.saveRecoveryInventory(store, work, true)
          if (
            !work.hasSuppressedWork &&
            !blockedWithdrawal &&
            canWrite() &&
            !(await readFollowupProjections(storage)).length
          )
            contexts.markDurableStoreRecoveryCheck(store.id, false)
          return
        }
        if (roots.some((binding) => !binding || blockedSessions.has(binding.sessionId))) return
        root = roots[0]!
        request = await DurableBackend.restoredInput(root, storage)
      } finally {
        await storage.close(BACKGROUND_CONTEXT)
      }
      if (canWrite()) {
        const opened = await this.open(this.slot(store.id), request, root, work)
        if ('status' in opened) throw new Error(opened.reason)
      }
    })
  }

  async connect(input: AgentRuntimeConnectInput) {
    const context = prepareDurableBranch(input.sessionId, input.branchHead)
    const opened = await this.connectBranch(input, context)
    if (!('status' in opened)) return opened
    // An idle reopen may be waiting for an already-admitted delivery to resume.
    if (input.headless === undefined) throw new Error(opened.reason)
    logger.warn('Rebuilding a missing Durable context from session messages', {
      sessionId: input.sessionId,
      contextId: context.id,
      reason: opened.reason
    })
    const replacement = prepareDurableBranch(input.sessionId, input.branchHead, context.id)
    const rebuilt = await this.connectBranch(input, replacement)
    if ('status' in rebuilt) throw new Error(rebuilt.reason)
    return rebuilt
  }

  private connectBranch(input: AgentRuntimeConnectInput, context: AgentSessionContextRow) {
    const storeId = context.durableStoreId
    if (!storeId) throw new Error('Pi Durable context requires durableStoreId')
    return this.operations.queue(storeId, () => this.open(this.slot(storeId), input, context))
  }

  private async open(
    slot: Slot,
    input: AgentRuntimeConnectInput,
    context: AgentSessionContextRow,
    recovery?: DurableRecoveryWork
  ) {
    const existing = slot.connections.get(context.id)
    if (existing) return existing
    const current = contexts.context(context.id)
    if (current.status === 'reclaimable' || !current.durableStoreId) {
      return unavailableNativeContext(context, 'Durable branch binding was replaced')
    }
    const storeId = current.durableStoreId
    let discovered = recovery
    if (!slot.owner && !recovery) {
      const inputIds: string[] = []
      for (const { contextId, messageId } of messages.stagedFollowups(current.sessionId)) {
        if (!contextId) messages.markUserMessageUnsent(current.sessionId, messageId, null)
        else if (contextId === current.id) inputIds.push(messageId)
      }
      const store = contexts.durableStore(storeId)
      if (store.state === 'bound') {
        const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context')
        const storage = await openDurableStorage(store, 'ro').catch(() => undefined)
        if (storage) {
          try {
            if (current.nativeThreadId && inputIds.length)
              await this.recoverProjections(store, storage, () => true, { context: current, inputIds })
            discovered = await this.readWork(storeId, storage)
          } finally {
            await storage.close(BACKGROUND_CONTEXT)
          }
        }
      }
    }
    if (!slot.owner && discovered?.suppressedLegacyArchives.length)
      await this.saveRecoveryInventory(contexts.durableStore(storeId), discovered, false)
    contexts.markDurableStoreRecoveryCheck(storeId, true)
    const created = slot.owner ? undefined : await DurableBackend.open(input, current, discovered)
    if (created && 'status' in created) return created
    const owner = (slot.owner ??= created!.owner)
    this.backends.set(storeId, slot)
    const root = created?.root ?? (await owner.prepare(input, current))
    const preparing: PiDurableRuntimeConnection[] = []
    let inPreparation = true
    const attach = async (host: DurableRoot) => {
      const id = host.context.id
      const connection = new PiDurableRuntimeConnection(host.input, {
        owner,
        root: host,
        release: (flush) => {
          const release = async () => {
            if (slot.connections.get(id) !== connection) return
            if (slot.connections.size === 1) await owner.shutdown()
            await flush()
            slot.connections.delete(id)
            if (!slot.connections.size) {
              slot.owner = undefined
              this.backends.delete(storeId)
              if (!inPreparation) await this.clearIfSettled(storeId)
            }
          }
          return inPreparation ? release() : this.operations.queue(storeId, release)
        }
      })
      slot.connections.set(id, connection)
      preparing.push(connection)
      const children = created?.recovery.roots
      const opened = await connection.start(
        children
          ? [...children]
              .filter(([child, parent]) => child !== parent && parent === host.context.nativeThreadId)
              .map(([child]) => child)
          : []
      )
      if ('status' in opened) await connection.close()
      else if (recovery && resolveAgentCapabilities(host.desktop.snapshot.agent).resumeInterruptedTurns === false) {
        await opened.interrupt()
      }
      return opened
    }
    try {
      const requested = await attach(root)
      if ('status' in requested) return requested
      for (const host of created?.pending ?? []) {
        if (host.context.id === context.id) continue
        const attached = await attach(host)
        if ('status' in attached) throw new Error(attached.reason)
        this.adopt(host, attached)
      }
      if (recovery) this.adopt(root, requested)
      if (created) {
        const result = await owner.runtime.resume()
        if (result.status !== 'confirmed') throw new Error(result.error.message)
      }
      return requested
    } catch (error) {
      for (const connection of preparing) await connection.close()
      throw error
    } finally {
      inPreparation = false
    }
  }

  async reclaimDurableBackend(durableStoreId: string): Promise<string[]> {
    return this.operations.queue(durableStoreId, async () => {
      if (hasPendingRestore()) return []
      let store: AgentDurableStoreRow
      try {
        store = contexts.durableStore(durableStoreId)
      } catch {
        return []
      }
      if (
        store.needsRecoveryCheck ||
        contexts.isDurableStoreClaimed(durableStoreId) ||
        this.backends.get(durableStoreId)?.owner
      ) {
        return []
      }
      const filePath = application.getPath('feature.agents.durable.stores', store.fileName)
      const hasSidecars = async () => {
        for (const suffix of ['-wal', '-shm', '-journal']) {
          try {
            await fs.lstat(`${filePath}${suffix}`)
            return true
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true
          }
        }
        return false
      }
      if (await hasSidecars()) return []
      let initialStat
      try {
        initialStat = await fs.lstat(filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
      if (initialStat.isSymbolicLink() || !initialStat.isFile()) return []

      // Re-verify DB claims, sidecars, recovery state, and file identity right before unlinking.
      if (
        hasPendingRestore() ||
        contexts.durableStore(durableStoreId).needsRecoveryCheck ||
        contexts.isDurableStoreClaimed(durableStoreId) ||
        this.backends.get(durableStoreId)?.owner ||
        (await hasSidecars())
      ) {
        return []
      }
      try {
        const currentStat = await fs.lstat(filePath)
        if (currentStat.ino !== initialStat.ino || currentStat.dev !== initialStat.dev) return []
        const proof = mintVerifiedStorageReclaim(asDurableStoreId(durableStoreId), 'pi-durable', filePath)
        await unlinkVerifiedStorage(proof)
        return [filePath]
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'EBUSY' || code === 'EPERM') {
          logger.debug('Skipped busy or missing durable store during autoGC', { durableStoreId, filePath, code })
          return []
        }
        throw error
      }
    })
  }

  private async clearIfSettled(durableStoreId: string): Promise<void> {
    const [{ BACKGROUND_CONTEXT }, { readFollowupProjections }] = await Promise.all([
      import('@earendil-works/chord/context'),
      import('@cherrystudio/agent-runtime-pi-durable')
    ])
    const storage = await openDurableStorage(contexts.durableStore(durableStoreId), 'ro')
    try {
      if (
        !(await readFollowupProjections(storage)).length &&
        !(await DurableBackend.readWork(durableStoreId, storage)).roots.size
      )
        contexts.markDurableStoreRecoveryCheck(durableStoreId, false)
    } finally {
      await storage.close(BACKGROUND_CONTEXT)
    }
  }
}
