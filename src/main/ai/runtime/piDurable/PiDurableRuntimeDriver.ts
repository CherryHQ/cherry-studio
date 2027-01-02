import { randomUUID } from 'node:crypto'
import { type Dirent, lstatSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { Cursor, Storage } from '@earendil-works/pi-durable'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import type { DurableRecoveryWork } from '@cherrystudio/agent-runtime-pi-durable'
import { hasPendingRestore } from '@data/db/restore/restoreJournal'
import type { AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { loggerService } from '@logger'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import {
  isDurableStoreDefect,
  openDurableStorage,
  probeDurableStoreFile
} from '@main/ai/agentSession/durableNativeContext'
import { shouldSilenceFsyncDirError } from '@main/utils/file'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { SequencerByKey } from '@shared/utils/async'

import { prepareAgentSessionWorkspaceDirectory } from '../agentSessionWorkspace'
import { AgentSessionForkError, type RuntimeForkInput } from '../fork'
import {
  type AgentRuntimeConnectInput,
  type AgentSessionRuntimeDriver,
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
type Slot = { owner?: DurableBackend; connections: Map<string, PiDurableRuntimeConnection> }
type Adopt = (root: DurableRoot, connection: PiDurableRuntimeConnection) => void

const DURABLE_STORE_FILE = /^[a-zA-Z0-9_-]+\.sqlite$/
const DURABLE_STORE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const

function durableStoreBaseName(fileName: string): string | undefined {
  if (DURABLE_STORE_FILE.test(fileName)) return fileName
  for (const suffix of DURABLE_STORE_SIDECAR_SUFFIXES) {
    if (!fileName.endsWith(suffix)) continue
    const base = fileName.slice(0, -suffix.length)
    if (DURABLE_STORE_FILE.test(base)) return base
  }
  return undefined
}

function safeSidecar(storePath: string, suffix: string) {
  const stat = lstatSync(storePath + suffix, { throwIfNoEntry: false })
  return !stat || (stat.isFile() && (suffix === '-shm' || (suffix === '-wal' && stat.size === 0)))
}

function storeFileSignature(fileName: string, filePath: string): string | undefined {
  const stat = lstatSync(filePath, { throwIfNoEntry: false })
  return stat?.isFile() ? `${fileName}:${stat.mtimeMs}:${stat.size}` : undefined
}

async function syncFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function syncDirectory(target: string): Promise<void> {
  if (process.platform === 'win32') return
  try {
    const handle = await fs.open(path.dirname(target), 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || shouldSilenceFsyncDirError(code)) return
    logger.warn('Could not fsync durable store directory; durability not confirmed', { target, code })
  }
}

async function unlinkStoreFile(filePath: string) {
  try {
    await fs.unlink(filePath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    logger.warn('Could not remove superseded or temporary durable file', { path: filePath, error })
    return false
  }
}

export class PiDurableRuntimeDriver implements AgentSessionRuntimeDriver {
  readonly type = 'pi-durable'
  readonly supportsShellTaskContinuation = true
  readonly commands = piCommandCapabilities
  private readonly backends = new Map<string, Slot>()
  private readonly activeCompactionFiles = new Set<string>()
  private readonly protectedCompactionFiles = new Set<string>()
  private readonly unchangedStoreFiles = new Map<string, string>()

  constructor(
    private readonly adopt: Adopt = (root, connection) =>
      application.get('AgentSessionRuntimeService').adoptDurableConnection(root.input, root.context, connection),
    private readonly recoverReply = (scope: { sessionId: string; runId: string }) =>
      application.get('AgentSessionRuntimeService').recoverPendingReplies(scope)
  ) {}

  async readGoalStatus(context: AgentSessionContextRow) {
    const { durableStoreId, nativeThreadId } = context
    if (!nativeThreadId || !durableStoreId) return null
    return this.operations.queue(durableStoreId, async () => {
      const store = contexts.durableStore(durableStoreId)
      if (store.state !== 'bound' || probeDurableStoreFile(store) !== 'present') return null
      const { readDurableGoalStatus } = await import('@cherrystudio/agent-runtime-pi-durable')
      let storage: Storage
      try {
        storage = await openDurableStorage(store, 'ro')
      } catch (error) {
        logger.debug('Skipped goal status read for unavailable durable store', { durableStoreId: store.id, error })
        return null
      }
      const goal = await readDurableGoalStatus(storage, runtimeId(nativeThreadId))
      return goal && { ...goal, armed: false }
    })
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
      const store = contexts.durableStore(checkpoint.backendId)
      const wasNeedingRecovery = store.needsRecoveryCheck
      if (slot?.owner?.isStopping) throw new Error('Durable backend is still closing')
      contexts.markDurableStoreRecoveryCheck(checkpoint.backendId, true)
      await input.recordNativePreparation?.(input.targetSessionId)
      try {
        if (slot?.owner) return await forkDurable(slot.owner.runtime.durable, input)
        const state = probeDurableStoreFile(store)
        if (state === 'missing') throw new AgentSessionForkError('history_missing')
        if (state === 'non-file') throw new AgentSessionForkError('history_corrupt')
        const [{ createSession }, { BACKGROUND_CONTEXT }] = await Promise.all([
          import('@earendil-works/pi-durable'),
          import('@earendil-works/chord/context')
        ])
        const session = createSession(await openDurableStorage(store))
        let result
        try {
          result = await forkDurable(session, input)
        } finally {
          await session.close(BACKGROUND_CONTEXT)
        }
        if (!wasNeedingRecovery) contexts.markDurableStoreRecoveryCheck(checkpoint.backendId, false)
        return result
      } catch (error) {
        if (input.signal.aborted || error instanceof AgentSessionForkError) throw error
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
          throw new AgentSessionForkError('history_missing', error instanceof Error ? error.message : String(error))
        if (isDurableStoreDefect(error))
          throw new AgentSessionForkError('history_corrupt', error instanceof Error ? error.message : String(error))
        if (
          error instanceof Error &&
          error.name === 'StorageRequestError' &&
          /unknown (?:conversation|entry)|not found|missing/i.test(error.message)
        )
          throw new AgentSessionForkError('history_missing', error.message)
        throw error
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
          // Unhosted roots stay pending: their product host may come back (a restored session), and clearing the flag
          // would leave their unfinished work outside automatic startup recovery.
          if (
            !blockedWithdrawal &&
            canWrite() &&
            !work.unhostedRoots.size &&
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
    const context = prepareDurableBranch(input.sessionId, input.branchHead, undefined, input.excludeContextId)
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
          : // A restored root admitted into a runtime a sibling kept open: its owned children come from the store,
            // so their archive writers exist before admission releases work.
            owner.admissionChildren(host.context.id)
      )
      if ('status' in opened) await connection.close()
      else {
        if (recovery && resolveAgentCapabilities(host.desktop.snapshot.agent).resumeInterruptedTurns === false) {
          await opened.interrupt()
        }
        // The consumer (sink and observation) is attached now; a restored root may release its hidden work.
        await owner.admitPrepared(host.context.id)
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

  async compactDurableBackend(durableStoreId: string, ownEditOperationId?: string): Promise<void> {
    return this.operations.queue(durableStoreId, async () => {
      const eligibleTx = () =>
        !this.backends.get(durableStoreId)?.owner &&
        application.get('AgentSessionRuntimeService').canCompactDurableStore(ownEditOperationId)
      const eligible = () => !hasPendingRestore() && eligibleTx()
      if (!eligible()) return
      const store = contexts.durableStore(durableStoreId)
      if (
        store.state !== 'bound' ||
        store.needsRecoveryCheck ||
        !contexts.isDurableStoreClaimed(durableStoreId) ||
        probeDurableStoreFile(store) !== 'present'
      )
        return
      const oldPath = application.getPath('feature.agents.durable.stores', store.fileName)
      // A read-only settlement probe can leave an empty WAL and shared memory after shutdown.
      const suffixes = ['-wal', '-shm', '-journal']
      if (!suffixes.every((suffix) => safeSidecar(oldPath, suffix))) return
      if (ownEditOperationId === undefined) {
        const signature = storeFileSignature(store.fileName, oldPath)
        if (signature && this.unchangedStoreFiles.get(durableStoreId) === signature) return
      }
      const db = application.get('DbService')
      const snapshot = db.withWriteTx((tx) => contexts.readDurableStoreRetentionTx(tx, durableStoreId))
      const fileName = randomUUID() + '.sqlite'
      const destinationPath = application.getPath('feature.agents.durable.stores', fileName)
      if (['', ...suffixes].some((suffix) => lstatSync(destinationPath + suffix, { throwIfNoEntry: false }))) return
      const { compactDurableStoreFile } = await import('./compactDurableStore')
      let published = false
      const absentSidecars = (['-wal', '-shm'] as const).filter(
        (suffix) => !lstatSync(oldPath + suffix, { throwIfNoEntry: false })
      )
      this.activeCompactionFiles.add(store.fileName)
      this.activeCompactionFiles.add(fileName)
      try {
        try {
          const result = await compactDurableStoreFile(store, snapshot, fileName)
          if (result === 'unchanged') {
            if (ownEditOperationId === undefined) {
              const signature = storeFileSignature(store.fileName, oldPath)
              if (signature) this.unchangedStoreFiles.set(durableStoreId, signature)
            }
            return
          }
          if (result !== 'compacted') return
          if (!eligible()) return
          try {
            await syncFile(destinationPath)
            await syncDirectory(destinationPath)
          } catch (error) {
            logger.warn('Could not make compacted durable store durable; retaining original', {
              durableStoreId,
              fileName,
              error
            })
            return
          }
          if (!eligible()) return
          published = db.withWriteTx((tx) => {
            if (!eligibleTx()) return false
            const current = contexts.durableStoreTx(tx, durableStoreId)
            return (
              current.state === 'bound' &&
              !current.needsRecoveryCheck &&
              current.fileName === store.fileName &&
              isDeepStrictEqual(contexts.readDurableStoreRetentionTx(tx, durableStoreId), snapshot) &&
              contexts.swapDurableStoreFileNameTx(tx, durableStoreId, store.fileName, fileName)
            )
          })
          if (published) this.unchangedStoreFiles.delete(durableStoreId)
        } finally {
          if (!published) {
            for (const suffix of ['', ...suffixes]) await unlinkStoreFile(destinationPath + suffix)
            if (absentSidecars.length && !this.backends.get(durableStoreId)?.owner) {
              try {
                if (suffixes.every((suffix) => safeSidecar(oldPath, suffix))) {
                  const walPresent =
                    absentSidecars.includes('-wal') && Boolean(lstatSync(oldPath + '-wal', { throwIfNoEntry: false }))
                  const walCleared = !walPresent || (await unlinkStoreFile(oldPath + '-wal'))
                  if (
                    walCleared &&
                    absentSidecars.includes('-shm') &&
                    lstatSync(oldPath + '-shm', { throwIfNoEntry: false })
                  ) {
                    await unlinkStoreFile(oldPath + '-shm')
                  }
                }
              } catch (error) {
                logger.warn('Could not clean probe-created durable sidecar', { oldPath, error })
              }
            }
          }
        }
        if (!published) return
        let checkpointed = false
        try {
          db.checkpointTruncate()
          checkpointed = true
          this.protectedCompactionFiles.clear()
        } catch (error) {
          this.protectedCompactionFiles.add(store.fileName)
          logger.warn('Could not checkpoint durable store filename swap; old file left for sweep', {
            durableStoreId,
            error
          })
        }
        if (checkpointed && (await unlinkStoreFile(oldPath))) {
          for (const suffix of ['-wal', '-shm']) {
            try {
              if (safeSidecar(oldPath, suffix)) await unlinkStoreFile(oldPath + suffix)
            } catch (error) {
              logger.warn('Could not inspect superseded durable sidecar', { oldPath, suffix, error })
            }
          }
          await syncDirectory(oldPath)
        }
      } finally {
        this.activeCompactionFiles.delete(store.fileName)
        this.activeCompactionFiles.delete(fileName)
      }
    })
  }

  async reclaimOrphanDurableFiles(options: { freshnessGateMs: number; now: number }): Promise<string[]> {
    if (hasPendingRestore()) return []
    const directory = application.getPath('feature.agents.durable.stores')
    let entries: Dirent[]
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const referenced = new Set(contexts.listDurableStoreFileNames())
    const removed: string[] = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const base = durableStoreBaseName(entry.name)
      if (
        !base ||
        referenced.has(base) ||
        this.activeCompactionFiles.has(base) ||
        this.protectedCompactionFiles.has(base)
      ) {
        continue
      }
      const target = path.join(directory, entry.name)
      let stat
      try {
        stat = await fs.lstat(target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (!stat.isFile() || stat.isSymbolicLink()) continue
      if (options.now - stat.mtimeMs < options.freshnessGateMs) continue
      if (await unlinkStoreFile(target)) removed.push(target)
    }
    return removed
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
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try {
          await fs.lstat(`${filePath}${suffix}`)
          return []
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return []
        }
      }
      let stat
      try {
        stat = await fs.lstat(filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        this.unchangedStoreFiles.delete(durableStoreId)
        contexts.deleteUnreferencedDurableStore(durableStoreId)
        return []
      }
      if (stat.isSymbolicLink() || !stat.isFile()) return []

      // Re-check synchronous restore and claim gates after async stat I/O before unlinking.
      if (hasPendingRestore() || this.isReclaimBlocked(contexts.durableStore(durableStoreId))) return []

      try {
        await fs.unlink(filePath)
        this.unchangedStoreFiles.delete(durableStoreId)
        contexts.deleteUnreferencedDurableStore(durableStoreId)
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
      const work = await DurableBackend.readWork(durableStoreId, storage)
      // A store with excluded (unhosted) work is not settled: keep its recovery check so a restored host still
      // gets its unfinished work recovered at the next startup.
      if (!(await readFollowupProjections(storage)).length && !work.roots.size && !work.unhostedRoots.size)
        contexts.markDurableStoreRecoveryCheck(durableStoreId, false)
    } finally {
      await storage.close(BACKGROUND_CONTEXT)
    }
  }
}
