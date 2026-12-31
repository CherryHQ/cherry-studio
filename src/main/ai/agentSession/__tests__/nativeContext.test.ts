import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { createRegistry, type ConversationId } from '@earendil-works/pi-durable'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import { NodeSqliteDatabase, openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { v7 as uuid } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId, type OperationResult, type ThreadHandle, type InputState } from '@cherrystudio/agent-runtime'
import {
  createPiDurableRuntime,
  type PiDurableRuntime,
  type PiDurableRuntimeOptions
} from '@cherrystudio/agent-runtime-pi-durable'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { allocateDurableBackendTx, prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { serializeError } from '@main/ai/utils/serializeError'

import {
  reconcileDurableBackend,
  createDurableBackend as initializeDurableBackend,
  openDurableStorage,
  prepareDurableRoot
} from '../durableNativeContext'
import { applyNativeSubmissionResult, lookupNativeInput, prepareNativeSubmission } from '../nativeSubmission'

function confirmed<T>(result: OperationResult<T>): T {
  if (result.status !== 'confirmed') throw new Error(result.error.message)
  return result.value
}

async function createDurableBackend() {
  const backend = application.get('DbService').withWriteTx(allocateDurableBackendTx)
  return initializeDurableBackend(backend.id)
}

async function openDurableBackend(backendId: string, harness: PiDurableRuntimeOptions['harness']) {
  const storage = await reconcileDurableBackend(backendId)
  return createPiDurableRuntime({
    backendId: runtimeId(backendId),
    openStorage: async () => storage,
    harness
  })
}

// Exercise real adapters and native storage: receipt-only mocks cannot prove reattachment or deduplication.
describe('native context storage and reconciliation', () => {
  const dbh = setupTestDatabase()
  let directory: string
  let sessionId: string
  const cleanup: Array<() => Promise<unknown>> = []
  const sessionContexts = () =>
    dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, sessionId)).all()

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'cherry-native-context-'))
    vi.mocked(application.getPath).mockImplementation((key, file) => {
      const path = join(directory, key)
      return file ? join(path, file) : path
    })
    sessionId = uuid()
    const workspaceId = uuid()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', path: directory, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db.insert(agentSessionTable).values({ id: sessionId, workspaceId, name: 'Native', orderKey: 'a0' }).run()
  })
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()!()
    vi.restoreAllMocks()
    rmSync(directory, { recursive: true, force: true })
  })
  function message(text = 'question') {
    const id = uuid()
    messages.saveMessage({ sessionId, message: { id, role: 'user', data: { parts: [{ type: 'text', text }] } } })
    return id
  }
  async function observeInputs(handle: ThreadHandle) {
    const inputs = new Map<string, InputState>()
    const observation = confirmed(
      await handle.observe((event) => {
        const changed = event.type === 'snapshot' ? event.inputs : event.type === 'input.changed' ? [event.input] : []
        for (const input of changed) {
          if (input.inputId) inputs.set(input.inputId, input)
        }
      })
    )
    return { inputs, stop: () => observation.stop() }
  }
  async function submitInput(handle: ThreadHandle, id: string, contextId: string) {
    const draft = prepareNativeSubmission(sessionId, id, contextId)
    const result = await handle.input!.submit!(draft)
    applyNativeSubmissionResult(sessionId, contextId, result)
    return result
  }
  async function durable() {
    const intent = prepareDurableBranch(sessionId)
    const root = await prepareDurableRoot(intent.id)
    if ('status' in root) throw new Error(root.reason)
    const faux = fauxProvider({ tokensPerSecond: 10000 })
    const models = createModels()
    models.setProvider(faux.provider)
    const options = { models, registry: createRegistry() }
    const runtime = confirmed(
      await createPiDurableRuntime({
        backendId: runtimeId(intent.durableStoreId!),
        openStorage: async () => root.storage,
        harness: options
      })
    )
    cleanup.push(() => runtime.shutdown())
    const create = async (input: Parameters<PiDurableRuntime['create']>[0]) => {
      const result = await runtime.create({ ...input, init: root.init })
      const context =
        result.status === 'confirmed'
          ? contexts.activateContext(intent.id, result.value.thread.id, { supersedeSession: false }).activated
          : intent
      return { context, result }
    }
    return { backend: contexts.durableStore(intent.durableStoreId!), runtime, options, faux, create }
  }

  it('reserves one Durable branch without opening storage or permitting another harness to reuse it', () => {
    const intent = prepareDurableBranch(sessionId)
    const backend = contexts.durableStore(intent.durableStoreId!)
    expect(backend.state).toBe('creating')
    expect(existsSync(application.getPath('feature.agents.durable.stores', backend.fileName))).toBe(false)
    expect(prepareDurableBranch(sessionId).id).toBe(intent.id)
    const claude = prepareClaudeBranch(sessionId, directory)
    expect(claude.id).not.toBe(intent.id)
    expect(claude.runtimeKind).toBe('claude-code')
    expect(sessionContexts().map((context) => context.id)).toEqual([intent.id, claude.id])
    expect(
      dbh.db
        .select()
        .from(agentDurableStoreTable)
        .all()
        .map((row) => row.id)
    ).toEqual([backend.id])
  })

  it.each([false, true])(
    'recovers the Durable root before confirmation with a reserved identity: %s',
    async (reserved) => {
      const intent = prepareDurableBranch(sessionId)
      const root = await prepareDurableRoot(intent.id)
      if ('status' in root) throw new Error(root.reason)
      const { createPiDurableRuntime } = await import('@cherrystudio/agent-runtime-pi-durable')
      const runtime = confirmed(
        await createPiDurableRuntime({
          backendId: runtimeId(intent.durableStoreId!),
          openStorage: async () => root.storage,
          harness: { models: createModels(), registry: createRegistry() }
        })
      )
      cleanup.push(() => runtime.shutdown())
      const handle = confirmed(await runtime.create({ ownership: { kind: 'ownerless' }, init: root.init }))
      if (reserved)
        dbh.db
          .update(agentSessionContextTable)
          .set({ nativeThreadId: handle.thread.id })
          .where(eq(agentSessionContextTable.id, intent.id))
          .run()
      expect(contexts.context(intent.id).status).toBe('pending')
      await runtime.shutdown()
      const recovered = await prepareDurableRoot(intent.id)
      if ('status' in recovered) throw new Error(recovered.reason)
      try {
        expect(recovered.nativeId).toBe(handle.thread.id)
        expect(contexts.context(intent.id)).toMatchObject({ nativeThreadId: handle.thread.id, status: 'pending' })
        expect((await recovered.storage.scanConversations({}, 100, undefined, BACKGROUND_CONTEXT)).items).toHaveLength(
          1
        )
      } finally {
        await recovered.storage.close(BACKGROUND_CONTEXT)
      }
    }
  )

  it('reports the store path when opening a missing work session database', async () => {
    const intent = prepareDurableBranch(sessionId)
    const prepared = await prepareDurableRoot(intent.id)
    if ('status' in prepared) throw new Error(prepared.reason)
    await prepared.storage.close(BACKGROUND_CONTEXT)

    const backend = contexts.durableStore(intent.durableStoreId!)
    const path = application.getPath('feature.agents.durable.stores', backend.fileName)
    rmSync(path)

    const failure = await openDurableStorage(backend).catch((error: unknown) => error)
    expect(serializeError(failure)).toMatchObject({
      message: expect.stringContaining(
        `Could not open the work session database at "${path}": unable to open database file`
      ),
      cause: expect.stringContaining('unable to open database file'),
      i18nKey: 'durable_storage_failed'
    })
    expect(existsSync(path)).toBe(false)
  })

  it.each([
    [5, 'database is locked', 'durable_storage_failed'],
    [8, 'attempt to write a readonly database', 'durable_storage_failed'],
    [13, 'database or disk is full', 'durable_storage_failed'],
    [1, 'SQL logic error', 'durable_sqlite_failed']
  ] as const)('keeps SQLite error %i fatal with the database path and cause', async (errcode, message, i18nKey) => {
    const intent = prepareDurableBranch(sessionId)
    const backend = contexts.durableStore(intent.durableStoreId!)
    const path = application.getPath('feature.agents.durable.stores', backend.fileName)
    const error = Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode })
    vi.spyOn(NodeSqliteDatabase.prototype, 'exec').mockRejectedValueOnce(error)
    const caught = await prepareDurableRoot(intent.id).catch((error: unknown) => error)
    expect(serializeError(caught)).toMatchObject({
      message: expect.stringContaining(path),
      cause: expect.stringContaining(message),
      i18nKey
    })
  })

  it.each(['schema', 'identity'] as const)(
    'retries a Durable %s initialization failure on the same branch',
    async (stage) => {
      const intent = prepareDurableBranch(sessionId)
      const backend = contexts.durableStore(intent.durableStoreId!)
      const path = application.getPath('feature.agents.durable.stores', backend.fileName)
      const failure = new Error('native initialization failed')
      const fault =
        stage === 'schema'
          ? vi.spyOn(NodeSqliteDatabase.prototype, 'exec').mockRejectedValueOnce(failure)
          : vi.spyOn(SqliteStorage.prototype, 'commit').mockRejectedValueOnce(failure)

      const caught = await prepareDurableRoot(intent.id).catch((error: unknown) => error)
      expect(serializeError(caught)).toMatchObject({
        message: `Could not initialize the work session database at "${path}": native initialization failed`,
        cause: expect.stringContaining('native initialization failed'),
        i18nKey: 'durable_storage_failed'
      })
      fault.mockRestore()
      expect(contexts.durableStore(backend.id).state).toBe('creating')
      expect(prepareDurableBranch(sessionId).id).toBe(intent.id)

      const root = await prepareDurableRoot(intent.id)
      if ('status' in root) throw new Error(root.reason)
      try {
        expect(contexts.durableStore(backend.id).state).toBe('bound')
        expect((await root.storage.scanConversations({}, 10, undefined, BACKGROUND_CONTEXT)).items).toEqual([])
      } finally {
        await root.storage.close(BACKGROUND_CONTEXT)
      }
      const reopened = await openDurableStorage(contexts.durableStore(backend.id))
      await reopened.close(BACKGROUND_CONTEXT)
    }
  )

  it.each(['empty', 'unmarked', 'foreign'] as const)(
    'preserves unusable %s residue and marks the creating branch unavailable for rebuild',
    async (kind) => {
      const intent = prepareDurableBranch(sessionId)
      const backend = contexts.durableStore(intent.durableStoreId!)
      const path = application.getPath('feature.agents.durable.stores', backend.fileName)
      mkdirSync(application.getPath('feature.agents.durable.stores'), { recursive: true })
      if (kind === 'empty') writeFileSync(path, '')
      else if (kind === 'unmarked') {
        const storage = await openNodeSqliteStorage(path)
        await storage.close(BACKGROUND_CONTEXT)
      } else {
        const other = await createDurableBackend()
        copyFileSync(application.getPath('feature.agents.durable.stores', other.fileName), path)
      }
      const before = readFileSync(path)
      await expect(prepareDurableRoot(intent.id)).resolves.toMatchObject({
        status: 'native-context-unavailable',
        reason: 'Durable store path has unusable residue'
      })
      expect(readFileSync(path)).toEqual(before)
      expect(contexts.durableStore(backend.id).state).toBe('creating')

      const replacement = prepareDurableBranch(sessionId, undefined, intent.id)
      const root = await prepareDurableRoot(replacement.id)
      if ('status' in root) throw new Error(root.reason)
      try {
        expect(contexts.durableStore(replacement.durableStoreId!).state).toBe('bound')
        expect((await root.storage.scanConversations({}, 10, undefined, BACKGROUND_CONTEXT)).items).toEqual([])
      } finally {
        await root.storage.close(BACKGROUND_CONTEXT)
      }
      const reopened = await openDurableStorage(contexts.durableStore(replacement.durableStoreId!))
      await reopened.close(BACKGROUND_CONTEXT)
    }
  )

  it('does not dispatch when the message submission transaction fails', async () => {
    const { faux, create } = await durable()
    const created = await create({ ownership: { kind: 'ownerless' } })
    const handle = confirmed(created.result)
    const observer = await observeInputs(handle)
    cleanup.push(() => observer.stop())
    const id = message()
    vi.spyOn(messages, 'bindInputContextTx').mockImplementationOnce(() => {
      throw new Error('DB write failed')
    })
    await expect(submitInput(handle, id, created.context.id)).rejects.toThrow('DB write failed')
    expect(faux.state.callCount).toBe(0)
    expect(messages.inputBinding(sessionId, id)).toBeUndefined()
  })

  it('leaves an unsupported draft editable without recording or dispatching a native submission', async () => {
    const { faux, create } = await durable()
    const created = await create({ ownership: { kind: 'ownerless' } })
    const handle = confirmed(created.result)
    const observer = await observeInputs(handle)
    cleanup.push(() => observer.stop())
    const id = message()
    messages.updateSessionMessage(sessionId, id, { data: { parts: [] } })
    await expect(submitInput(handle, id, created.context.id)).rejects.toThrow('requires message content')
    expect(messages.inputBinding(sessionId, id)).toBeUndefined()
    expect(faux.state.callCount).toBe(0)
    messages.updateSessionMessage(sessionId, id, { data: { parts: [{ type: 'text', text: 'corrected' }] } })
    expect(messages.getSessionMessage(sessionId, id).data.parts).toEqual([{ type: 'text', text: 'corrected' }])
  })

  it('leaves a message editable after native admission explicitly rejects it', async () => {
    const { faux, create } = await durable()
    const created = await create({ ownership: { kind: 'ownerless' } })
    const handle = confirmed(created.result)
    await handle.release()
    const id = message()

    expect((await submitInput(handle, id, created.context.id)).status).toBe('rejected')
    messages.updateSessionMessage(sessionId, id, { data: { parts: [{ type: 'text', text: 'corrected' }] } })
    expect(messages.getSessionMessage(sessionId, id).data.parts).toEqual([{ type: 'text', text: 'corrected' }])
    messages.deleteSessionMessage(sessionId, id)
    expect(() => messages.getSessionMessage(sessionId, id)).toThrow()
    expect(faux.state.callCount).toBe(0)
  })

  it('rejects a prepared payload if its retained message changed before submission', async () => {
    const { faux, create } = await durable()
    const created = await create({ ownership: { kind: 'ownerless' } })
    const id = message('original')
    const parts = messages.getSessionMessage(sessionId, id).data.parts
    messages.updateSessionMessage(sessionId, id, { data: { parts: [{ type: 'text', text: 'edited' }] } })
    expect(() =>
      prepareNativeSubmission(sessionId, id, created.context.id, { text: 'wrapped original', parts })
    ).toThrow('content changed')
    expect(messages.inputBinding(sessionId, id)).toBeUndefined()
    expect(faux.state.callCount).toBe(0)
    const draft = prepareNativeSubmission(sessionId, id, created.context.id, {
      text: 'wrapped edited',
      parts: [{ type: 'text', text: 'edited' }]
    })
    expect(draft).toEqual({ inputId: id, text: 'wrapped edited' })
  })

  it('leaves an occupying directory untouched and rebuilds on a fresh branch without losing durable turn history', async () => {
    const intent = prepareDurableBranch(sessionId)
    const reserved = contexts.durableStore(intent.durableStoreId!)
    const target = application.getPath('feature.agents.durable.stores', reserved.fileName)
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'sentinel'), 'preserved data')

    await expect(prepareDurableRoot(intent.id)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      reason: 'Durable store path is not a regular file'
    })
    expect(lstatSync(target).isDirectory()).toBe(true)
    expect(readFileSync(join(target, 'sentinel'), 'utf8')).toBe('preserved data')

    const replacement = prepareDurableBranch(sessionId, undefined, intent.id)
    expect(replacement.id).not.toBe(intent.id)
    const root = await prepareDurableRoot(replacement.id)
    if ('status' in root) throw new Error(root.reason)
    const faux = fauxProvider({ tokensPerSecond: 10000 })
    const models = createModels()
    models.setProvider(faux.provider)
    const options = { models, registry: createRegistry() }
    const runtime = confirmed(
      await createPiDurableRuntime({
        backendId: runtimeId(replacement.durableStoreId!),
        openStorage: async () => root.storage,
        harness: options
      })
    )
    cleanup.push(() => runtime.shutdown())
    const backend = contexts.durableStore(replacement.durableStoreId!)
    expect(backend.state).toBe('bound')
    const storage = await openDurableStorage(backend)
    await storage.close(BACKGROUND_CONTEXT)

    const createdResult = await runtime.create({
      ownership: { kind: 'ownerless' },
      agent: { model: { provider: 'faux', modelId: 'faux-1' } },
      init: root.init
    })
    const handle = confirmed(createdResult)
    const activated = contexts.activateContext(replacement.id, handle.thread.id, { supersedeSession: false }).activated
    const observer = await observeInputs(handle)
    cleanup.push(() => observer.stop())
    faux.setResponses([fauxAssistantMessage('recovered durable answer')])
    const id = message()
    expect((await submitInput(handle, id, activated.id)).status).toBe('acknowledged')
    await expect.poll(() => observer.inputs.get(id)?.outcome).toBe('completed')
    await observer.stop()
    await runtime.shutdown()

    const reopened = confirmed(await openDurableBackend(backend.id, options))
    cleanup.push(() => reopened.shutdown())
    const restored = confirmed(await reopened.open(handle.thread))
    const text: string[] = []
    const history = confirmed(
      await restored.observe((event) => {
        if (event.type === 'snapshot')
          for (const item of event.messages)
            text.push(...item.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
      })
    )
    cleanup.push(() => history.stop())
    expect(text.join('\n')).toContain('recovered durable answer')
    const inputs = await observeInputs(restored)
    cleanup.push(() => inputs.stop())
    expect(inputs.inputs.get(id)?.outcome).toBe('completed')
    faux.setResponses([fauxAssistantMessage('second durable answer')])
    const second = message('second question')
    expect((await submitInput(restored, second, activated.id)).status).toBe('acknowledged')
    await expect.poll(() => inputs.inputs.get(second)?.outcome).toBe('completed')
    expect(readFileSync(join(target, 'sentinel'), 'utf8')).toBe('preserved data')
  })

  it('restores Durable inputs by their original message key without scheduling work on reopen', async () => {
    const { backend, runtime, faux, options, create } = await durable()
    const created = await create({
      ownership: { kind: 'ownerless' },
      agent: { model: { provider: 'faux', modelId: 'faux-1' } }
    })
    const handle = confirmed(created.result)
    const observer = await observeInputs(handle)
    cleanup.push(() => observer.stop())
    faux.setResponses([fauxAssistantMessage('durable native answer')])
    const id = message()
    expect((await submitInput(handle, id, created.context.id)).status).toBe('acknowledged')
    await expect.poll(() => observer.inputs.get(id)?.outcome).toBe('completed')
    await observer.stop()
    await runtime.shutdown()
    const reopened = confirmed(await openDurableBackend(backend.id, options))
    cleanup.push(() => reopened.shutdown())
    const restored = confirmed(await reopened.open(handle.thread))
    const restoredInputs = await observeInputs(restored)
    cleanup.push(() => restoredInputs.stop())
    await expect.poll(() => restoredInputs.inputs.get(id)).toMatchObject({ outcome: 'completed' })
    expect(restoredInputs.inputs.has('missing')).toBe(false)
    expect(faux.state.callCount).toBe(1)
  })

  it('leaves interrupted Durable work passive until explicit resume and reconciles the original input', async () => {
    const { backend, runtime, faux, options, create } = await durable()
    const reached = Promise.withResolvers<void>()
    faux.setResponses([
      (_context, stream) =>
        new Promise((_, reject) => {
          reached.resolve()
          const signal = stream!.signal!
          if (signal.aborted) reject(signal.reason)
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    ])
    const created = await create({
      ownership: { kind: 'ownerless' },
      agent: { model: { provider: 'faux', modelId: 'faux-1' } }
    })
    const handle = confirmed(created.result)
    const observer = await observeInputs(handle)
    const id = message()
    await submitInput(handle, id, created.context.id)
    await reached.promise
    await observer.stop()
    await runtime.shutdown()
    const before = faux.state.callCount
    faux.setResponses([fauxAssistantMessage('explicitly resumed')])
    const reopened = confirmed(await openDurableBackend(backend.id, options))
    cleanup.push(() => reopened.shutdown())
    const access = confirmed(await reopened.open(handle.thread))
    const restoredInputs = await observeInputs(access)
    cleanup.push(() => restoredInputs.stop())
    await expect.poll(() => restoredInputs.inputs.get(id)).toMatchObject({ facts: ['accepted', 'placed'] })
    expect(restoredInputs.inputs.get(id)?.outcome).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(faux.state.callCount).toBe(before)
    confirmed(await reopened.resume())
    await expect.poll(() => restoredInputs.inputs.get(id)?.outcome).toBe('completed')
    expect(faux.state.callCount).toBe(before + 1)
  })

  it('finds a queued input on its original conversation after losing the receipt and switching branches', async () => {
    const { backend, runtime, faux, create } = await durable()
    const reached = Promise.withResolvers<void>()
    faux.setResponses([
      (_context, stream) =>
        new Promise((_, reject) => {
          reached.resolve()
          const signal = stream!.signal!
          if (signal.aborted) reject(signal.reason)
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    ])
    const created = await create({
      ownership: { kind: 'ownerless' },
      agent: { model: { provider: 'faux', modelId: 'faux-1' } }
    })
    const handle = confirmed(created.result)
    await submitInput(handle, message('running'), created.context.id)
    await reached.promise
    const queuedId = message('queued')
    const draft = prepareNativeSubmission(sessionId, queuedId, created.context.id)
    const receipt = await handle.input.followUp!.submit(draft)
    expect(receipt).toMatchObject({ status: 'acknowledged', facts: ['accepted', 'queued'] })
    expect(await handle.input.followUp!.submit(draft)).toEqual(receipt)
    const other = confirmed(await runtime.create({ ownership: { kind: 'ownerless' } }))
    expect(await runtime.lookupInput(other.thread, draft.inputId)).toBeUndefined()
    const legacy = await runtime.durable.commit(
      (tx) =>
        tx.createSubmission({
          conversationId: Number(handle.thread.id) as ConversationId,
          type: 'input',
          status: 'queued'
        }),
      BACKGROUND_CONTEXT
    )
    const legacyId = message('legacy queued')
    prepareNativeSubmission(sessionId, legacyId, created.context.id)
    dbh.db
      .update(agentSessionMessageTable)
      .set({ nativeInputId: String(legacy.id) })
      .where(eq(agentSessionMessageTable.id, legacyId))
      .run()
    expect(await runtime.lookupInput(other.thread, runtimeId(legacyId), runtimeId(String(legacy.id)))).toBeUndefined()
    const anchorMessageId = message('other branch')
    const sibling = application.get('DbService').withWriteTx((tx) =>
      contexts.reserveBranchTx(tx, {
        sessionId,
        runtimeKind: 'pi-durable',
        durableStoreId: backend.id,
        handoffCutoffMessageId: anchorMessageId,
        nativeThreadId: other.thread.id
      })
    )
    await runtime.shutdown()
    const before = faux.state.callCount
    const found = await lookupNativeInput(sessionId, created.context.id, queuedId)
    expect(found).toMatchObject({
      status: 'confirmed',
      value: { found: true, input: { inputId: queuedId, facts: ['accepted', 'queued'] } }
    })
    expect((await lookupNativeInput(sessionId, sibling.id, queuedId)).status).toBe('unknown')
    expect(await lookupNativeInput(sessionId, created.context.id, legacyId)).toMatchObject({
      status: 'confirmed',
      value: {
        found: true,
        input: { inputId: legacyId, nativeInput: { id: String(legacy.id) }, facts: ['accepted', 'queued'] }
      }
    })
    expect(messages.inputBinding(sessionId, queuedId)?.nativeInputId).toBeNull()
    expect(faux.state.callCount).toBe(before)
  })

  it('does not create a missing Durable store or relabel an empty, unmarked or swapped one', async () => {
    const left = await createDurableBackend()
    const right = await createDurableBackend()
    const path = (id: string) =>
      application.getPath('feature.agents.durable.stores', contexts.durableStore(id).fileName)
    copyFileSync(path(right.id), path(left.id))
    const before = readFileSync(path(left.id))
    await expect(openDurableStorage(contexts.durableStore(left.id))).rejects.toThrow('identity')
    expect(readFileSync(path(left.id))).toEqual(before)
    writeFileSync(path(left.id), '')
    await expect(openDurableStorage(contexts.durableStore(left.id))).rejects.toThrow()
    expect(readFileSync(path(left.id))).toHaveLength(0)
    const unmarked = await openNodeSqliteStorage(path(left.id))
    await unmarked.close(BACKGROUND_CONTEXT)
    const unmarkedBytes = readFileSync(path(left.id))
    await expect(openDurableStorage(contexts.durableStore(left.id))).rejects.toThrow('identity')
    expect(readFileSync(path(left.id))).toEqual(unmarkedBytes)
    rmSync(path(left.id))
    await expect(openDurableStorage(contexts.durableStore(left.id))).rejects.toThrow()
    expect(existsSync(path(left.id))).toBe(false)
  })

  // Catches legacy v2 migration mutating a swapped database before backend identity is verified.
  it('rejects a swapped legacy schema-v2 Durable store without migrating it while migrating owned v2 stores', async () => {
    const left = await createDurableBackend()
    const right = await createDurableBackend()
    const path = (id: string) =>
      application.getPath('feature.agents.durable.stores', contexts.durableStore(id).fileName)
    const downgradeToV2 = (filePath: string) => {
      const legacy = new DatabaseSync(filePath)
      try {
        legacy.exec(`
          UPDATE durable_schema SET version = 2 WHERE singleton = 1;
          UPDATE tasks SET kind = json_quote(kind);
          UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL;
          UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value);
        `)
      } finally {
        legacy.close()
      }
    }
    downgradeToV2(path(right.id))
    copyFileSync(path(right.id), path(left.id))
    const swappedBytes = readFileSync(path(left.id))

    await expect(openDurableStorage(contexts.durableStore(left.id), 'ro')).rejects.toThrow('identity')
    expect(readFileSync(path(left.id))).toEqual(swappedBytes)
    await expect(openDurableStorage(contexts.durableStore(left.id), 'rw')).rejects.toThrow('identity')
    expect(readFileSync(path(left.id))).toEqual(swappedBytes)

    // Opening the legitimately owned legacy v2 store still migrates it cleanly to v3.
    const owned = await openDurableStorage(contexts.durableStore(right.id), 'ro')
    await owned.close(BACKGROUND_CONTEXT)
    const migratedDb = new DatabaseSync(path(right.id))
    try {
      const version = (
        migratedDb.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get() as { version: number }
      ).version
      expect(version).toBe(3)
    } finally {
      migratedDb.close()
    }
  })

  it('reconciles a native backend marker after the Cherry binding commit fails', async () => {
    const spy = vi.spyOn(contexts, 'bindDurableStore').mockImplementationOnce(() => {
      throw new Error('DB unavailable')
    })
    await expect(createDurableBackend()).rejects.toThrow('DB unavailable')
    const row = dbh.sqlite.prepare('SELECT id FROM agent_durable_store').get() as { id: string }
    spy.mockRestore()
    expect(contexts.durableStore(row.id).state).toBe('creating')
    const storage = await openDurableStorage(contexts.durableStore(row.id))
    await storage.close(BACKGROUND_CONTEXT)
    expect(contexts.durableStore(row.id).state).toBe('creating')
    const recovered = await reconcileDurableBackend(row.id)
    await recovered.close(BACKGROUND_CONTEXT)
    expect(contexts.durableStore(row.id).state).toBe('bound')
  })
})
