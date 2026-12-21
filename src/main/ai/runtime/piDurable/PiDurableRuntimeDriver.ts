import fs from 'node:fs/promises'

import type { Cursor, Storage } from '@earendil-works/pi-durable'
import { eq } from 'drizzle-orm'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import type { DurableRecoveryWork } from '@cherrystudio/agent-runtime-pi-durable'
import { hasPendingRestore } from '@data/db/restore/restoreJournal'
import { agentDurableStoreTable, type AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { loggerService } from '@logger'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { openDurableStorage, probeDurableStoreFile } from '@main/ai/agentSession/durableNativeContext'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { SequencerByKey } from '@shared/utils/async'

import { prepareAgentSessionWorkspaceDirectory } from '../agentSessionWorkspace'
import { AgentSessionForkError, type RuntimeForkInput } from '../fork'
import { listEntries } from '../orphanSessionReclaim'
import {
  type AgentRuntimeConnectInput,
  type AgentSessionRuntimeDriver,
  type OrphanSessionReclaimOptions,
  nativeContextUnavailableError,
  NativeContextUnavailableError,
  unavailableNativeContext
} from '../types'
import { DurableBackend, type DurableRoot } from './DurableBackend'
import { prepareDurableBranch } from './durableContext'
import { forkDurable } from './durableFork'
import { DurableForkCheckpointSchema } from './forkCheckpoint'
import { piCommandCapabilities } from './piCommandCatalog'
import { PiDurableRuntimeConnection } from './PiDurableRuntimeConnection'
import { recoverDurableFollowups } from './recoverDurableReplies'

const logger = loggerService.withContext('PiDurableRuntimeDriver')
type Slot = { fileName?: string; owner?: DurableBackend; connections: Map<string, PiDurableRuntimeConnection> }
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
    if (store.state !== 'bound' || probeDurableStoreFile(store) !== 'present') return null
    const { readDurableGoalStatus } = await import('@cherrystudio/agent-runtime-pi-durable')
    let storage: Storage
    try {
      storage = await openDurableStorage(store, 'ro')
    } catch (error) {
      logger.debug('Skipped goal status read for unavailable durable store', { durableStoreId: store.id, error })
      return null
    }
    const goal = await readDurableGoalStatus(storage, runtimeId(context.nativeThreadId))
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
      if (slot?.owner?.isStopping) throw new Error('Durable backend is still closing')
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

  async validateSession(session: AgentSessionEntity, opts?: { useAgentDefaultModel?: boolean }): Promise<void> {
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    const effectiveModel = opts?.useAgentDefaultModel ? agent?.model : (session.model ?? agent?.model)
    if (!agent || !session.workspace?.path || !effectiveModel)
      throw new Error('Pi Durable requires an agent, workspace and model')
    await prepareAgentSessionWorkspaceDirectory(session)
  }

  async retryWorkspaceCleanup(usageId: string): Promise<boolean> {
    for (const [storeId, slot] of this.backends) {
      const owner = slot.owner
      if (!owner?.ownsRecoveryUsage(usageId)) continue
      // Failed pre-adoption cleanup leaves the original connection in the slot. Its close queues on this store.
      const closing = [...slot.connections.values()].find((connection) => connection.isClosing)
      if (closing) {
        await closing.close()
        return true
      }
      if (slot.connections.size) continue
      return this.operations.queue(storeId, async () => {
        if (this.backends.get(storeId) !== slot || slot.owner !== owner || slot.connections.size) return false
        await owner.shutdown()
        this.backends.delete(storeId)
        return true
      })
    }
    return false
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

  recoverBackend(
    store: AgentDurableStoreRow,
    blockedSessions: ReadonlySet<string>,
    canWrite: () => boolean
  ): Promise<void> {
    return this.operations.queue(store.id, async () => {
      if (!canWrite() || this.backends.get(store.id)?.owner || !contexts.durableStore(store.id).needsRecoveryCheck)
        return
      const fileState = probeDurableStoreFile(store)
      if (fileState === 'missing') {
        contexts.markDurableStoreRecoveryCheck(store.id, false)
        return
      }
      if (fileState !== 'present') {
        logger.warn('Durable store is temporarily unavailable; keeping recovery check pending', {
          durableStoreId: store.id,
          fileState
        })
        return
      }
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
        work = await DurableBackend.readWork(store.id, storage)
        const roots = [...new Set(work.roots.values())].map((id) => contexts.rootForThread(store.id, id))
        if (!roots.length) {
          if (work.needsInventory && canWrite()) {
            const [{ createSession }, { recoveryIndex }] = await Promise.all([
              import('@earendil-works/pi-durable'),
              import('@cherrystudio/agent-runtime-pi-durable')
            ])
            const session = createSession(await openDurableStorage(store))
            try {
              await session.commit(async (tx) => {
                ;(await tx.doc(recoveryIndex)).initialized = true
              }, BACKGROUND_CONTEXT)
            } finally {
              await session.close(BACKGROUND_CONTEXT)
            }
          }
          const followups = await readFollowupProjections(storage)
          if (
            !blockedWithdrawal &&
            canWrite() &&
            !followups.some((item) => contexts.rootForThread(store.id, item.threadId))
          )
            contexts.markDurableStoreRecoveryCheck(store.id, false)
          return
        }
        if (roots.some((binding) => binding && blockedSessions.has(binding.sessionId))) return
        const hosted = roots.find((binding) => binding !== undefined)
        if (!hosted) {
          const followups = await readFollowupProjections(storage)
          if (
            !blockedWithdrawal &&
            canWrite() &&
            !followups.some((item) => contexts.rootForThread(store.id, item.threadId))
          ) {
            logger.warn('Skipping unfinished Durable roots without product hosts', {
              durableStoreId: store.id,
              roots: roots.length
            })
            contexts.markDurableStoreRecoveryCheck(store.id, false)
          }
          return
        }
        root = hosted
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
    if (input.headless === undefined) throw nativeContextUnavailableError(opened)
    logger.warn('Rebuilding a missing Durable context from session messages', {
      sessionId: input.sessionId,
      contextId: context.id,
      reason: opened.reason
    })
    const replacement = prepareDurableBranch(input.sessionId, input.branchHead, context.id)
    if (replacement.id !== context.id && contexts.context(context.id).status === 'reclaimable') {
      for (const { contextId, messageId } of messages.stagedFollowups(input.sessionId)) {
        if (contextId === context.id) messages.markUserMessageUnsent(input.sessionId, messageId, context.id)
      }
    }
    const rebuilt = await this.connectBranch(input, replacement)
    if ('status' in rebuilt) throw nativeContextUnavailableError(rebuilt)
    return rebuilt
  }

  private async connectBranch(input: AgentRuntimeConnectInput, context: AgentSessionContextRow) {
    const storeId = context.durableStoreId
    if (!storeId) throw new Error('Pi Durable context requires durableStoreId')
    for (;;) {
      const opened = await this.operations.queue(
        storeId,
        async (): Promise<
          | PiDurableRuntimeConnection
          | ReturnType<typeof unavailableNativeContext>
          | { retryClose: PiDurableRuntimeConnection }
        > => {
          const slot = this.slot(storeId)
          const existing = slot.connections.get(context.id)
          // A release that stopped the owner and then failed keeps its connection and that owner in the slot.
          const retryClose = existing?.isClosing
            ? existing
            : slot.owner?.isStopping
              ? [...slot.connections.values()].find((connection) => connection.isClosing)
              : undefined
          return retryClose ? { retryClose } : this.open(slot, input, context)
        }
      )
      if (!('retryClose' in opened)) return opened
      const { retryClose } = opened
      const close = () => (input.retryClose ? input.retryClose(retryClose, retryClose.sessionId) : retryClose.close())
      // Release queues on this store, so retry outside it. The first call can join the release that just
      // failed; the second one is the retry.
      await close().catch(() => close())
    }
  }

  private async open(
    slot: Slot,
    input: AgentRuntimeConnectInput,
    context: AgentSessionContextRow,
    recovery?: DurableRecoveryWork
  ) {
    const existing = slot.connections.get(context.id)
    if (existing?.isClosing) throw new Error('Durable connection is still closing')
    if (existing) return existing
    const current = contexts.context(context.id)
    if (current.status === 'reclaimable' || !current.durableStoreId) {
      return unavailableNativeContext(context, 'Durable branch binding was replaced')
    }
    const storeId = current.durableStoreId
    if (!slot.owner && !recovery) {
      const inputIds: string[] = []
      for (const { contextId, messageId } of messages.stagedFollowups(current.sessionId)) {
        if (!contextId) messages.markUserMessageUnsent(current.sessionId, messageId, null)
        else if (contextId === current.id) inputIds.push(messageId)
        else if (contexts.context(contextId).status === 'reclaimable') {
          messages.markUserMessageUnsent(current.sessionId, messageId, contextId)
        }
      }
      if (current.nativeThreadId && inputIds.length) {
        const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context')
        const store = contexts.durableStore(storeId)
        const storage = await openDurableStorage(store, 'ro').catch(() => undefined)
        if (storage) {
          try {
            await this.recoverProjections(store, storage, () => true, { context: current, inputIds })
          } finally {
            await storage.close(BACKGROUND_CONTEXT)
          }
        }
      }
    }
    contexts.markDurableStoreRecoveryCheck(storeId, true)
    if (slot.owner?.isStopping) throw new NativeContextUnavailableError('Durable backend is still closing')
    slot.fileName ??= contexts.durableStore(storeId).fileName
    const created = slot.owner
      ? undefined
      : await DurableBackend.open(input, current, recovery, (failed) => {
          slot.owner = failed
          this.backends.set(storeId, slot)
        })
    if (created && 'status' in created) return created
    const owner = (slot.owner ??= created!.owner)
    this.backends.set(storeId, slot)
    const root = created?.root ?? (await owner.prepare(input, current))
    const preparing: PiDurableRuntimeConnection[] = []
    let inPreparation = true
    const attach = async (host: DurableRoot) => {
      let currentId = host.context.id
      const connection = new PiDurableRuntimeConnection(host.input, {
        owner,
        root: host,
        rebind: (nextContextId) => {
          if (slot.connections.get(currentId) !== connection) return
          slot.connections.delete(currentId)
          currentId = nextContextId
          slot.connections.set(currentId, connection)
        },
        release: (flush) => {
          const release = async () => {
            if (slot.connections.get(currentId) !== connection) return
            if (slot.connections.size === 1) await owner.shutdown()
            await flush()
            slot.connections.delete(currentId)
            if (!slot.connections.size) {
              slot.owner = undefined
              this.backends.delete(storeId)
              if (!inPreparation) await this.clearIfSettled(storeId)
            }
          }
          return inPreparation ? release() : this.operations.queue(storeId, release)
        }
      })
      slot.connections.set(currentId, connection)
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
      for (const connection of preparing) {
        try {
          await connection.close()
        } catch (cause) {
          logger.warn('Durable preparation cleanup requires retry', { cause, storeId })
        }
      }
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
      if (this.isReclaimBlocked(store)) return []
      const filePath = application.getPath('feature.agents.durable.stores', store.fileName)
      const removed = await this.removeStoreFiles(
        filePath,
        () => this.isReclaimBlocked(contexts.durableStore(durableStoreId)),
        { now: Date.now(), freshnessGateMs: 5 * 60 * 1000 },
        true
      )
      if (removed && !hasPendingRestore()) contexts.deleteUnreferencedDurableStore(durableStoreId)
      return removed ?? []
    })
  }

  async reclaimOrphanSessions(_tokens: ReadonlySet<string>, options: OrphanSessionReclaimOptions) {
    const removed: string[] = []
    if (hasPendingRestore()) return { removed }
    const dir = application.getPath('feature.agents.durable.stores')
    const db = application.get('DbService').getDb()
    const names = agentDurableStoreTable.fileName
    const keep = new Set(
      db
        .select({ name: names })
        .from(agentDurableStoreTable)
        .all()
        .map((row) => row.name.toLowerCase())
    )
    for (const slot of this.backends.values()) if (slot.fileName) keep.add(slot.fileName.toLowerCase())
    const groups = new Set<string>()
    let bytes = 0
    for (const entry of await listEntries(dir)) {
      const name = /^([a-zA-Z0-9_-]+\.sqlite)(?:-wal|-shm|-journal)?$/.exec(entry.name)?.[1]
      if (!name || !entry.isFile()) continue
      groups.add(name)
      try {
        bytes += (await fs.lstat(application.getPath('feature.agents.durable.stores', entry.name))).size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.debug('Cannot measure durable file', { error })
      }
    }
    if (bytes >= 4 * 1024 ** 3 || groups.size >= 1000)
      logger.warn('High durable storage usage', { bytes, stores: groups.size })
    for (const name of groups) {
      if (hasPendingRestore()) break
      if (keep.has(name.toLowerCase())) continue
      const file = application.getPath('feature.agents.durable.stores', name)
      const claimed = () =>
        Boolean(db.select({ name: names }).from(agentDurableStoreTable).where(eq(names, name)).get())
      removed.push(...((await this.removeStoreFiles(file, claimed, options)) ?? []))
    }
    return { removed }
  }

  private async removeStoreFiles(
    file: string,
    claimed: () => boolean,
    options: OrphanSessionReclaimOptions,
    registered = false
  ): Promise<string[] | undefined> {
    const paths: string[] = []
    let newest = 0
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        const stat = await fs.lstat(file + suffix)
        if (!stat.isFile()) return
        newest = Math.max(newest, stat.mtimeMs)
        paths.push(file + suffix)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
    }
    // An explicitly released database without sidecars can be reclaimed immediately.
    if (!(registered && paths.length === 1 && paths[0] === file) && options.now - newest <= options.freshnessGateMs)
      return
    if (!paths.length && (hasPendingRestore() || claimed())) return
    for (const path of paths) {
      if (hasPendingRestore() || claimed()) return
      try {
        await fs.unlink(path)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') continue
        if (code === 'EBUSY' || code === 'EPERM') return
        throw error
      }
    }
    return paths
  }

  private isReclaimBlocked(store: AgentDurableStoreRow): boolean {
    // Recovery replays work into a Session; a store with no context row has none left to recover into.
    const awaitsRecovery = store.needsRecoveryCheck && contexts.isDurableStoreReferenced(store.id)
    return awaitsRecovery || contexts.isDurableStoreClaimed(store.id) || Boolean(this.backends.get(store.id)?.owner)
  }

  private async clearIfSettled(durableStoreId: string): Promise<void> {
    const store = contexts.durableStore(durableStoreId)
    const fileState = probeDurableStoreFile(store)
    if (fileState === 'missing') {
      contexts.markDurableStoreRecoveryCheck(durableStoreId, false)
      return
    }
    if (fileState !== 'present') return
    const [{ BACKGROUND_CONTEXT }, { readFollowupProjections }] = await Promise.all([
      import('@earendil-works/chord/context'),
      import('@cherrystudio/agent-runtime-pi-durable')
    ])
    const storage = await openDurableStorage(store, 'ro')
    try {
      if (
        !(await readFollowupProjections(storage)).some((item) =>
          contexts.rootForThread(durableStoreId, item.threadId)
        ) &&
        ![...new Set((await DurableBackend.readWork(durableStoreId, storage)).roots.values())].some((id) =>
          contexts.rootForThread(durableStoreId, id)
        )
      )
        contexts.markDurableStoreRecoveryCheck(durableStoreId, false)
    } finally {
      await storage.close(BACKGROUND_CONTEXT)
    }
  }
}
