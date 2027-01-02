import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { copyJson, type JsonRepresentation } from '@earendil-works/chord/json'
import { createModels, fauxProvider } from '@earendil-works/pi-ai'
import { createRegistry, createSession, defineExtension, defineTask } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { expect, it, onTestFinished } from 'vitest'

import { runtimeId, type OperationResult, type ThreadId } from '@cherrystudio/agent-runtime'

import { createPiDurableRuntime, recoveryIndex, type DurableRecoveryWork } from '../src'
import { encodeEntry } from '../src/behavior/core/entryCodec'
import { readDurableWork, readPendingArchives } from '../src/recovery'
import { createScriptedHost } from './fake/scriptedHost'

function confirmed<T>(result: OperationResult<T>): T {
  if (result.status !== 'confirmed') throw new Error(result.error.message)
  return result.value
}

const owner = defineTask<null, { phase: 'run' }, null>({
  name: 'unhosted-owner',
  version: 1,
  initial: () => ({ phase: 'run' }),
  phases: {
    async run(_task, api, context) {
      await api.commit(async () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
    }
  },
  async abort(_task, api, context) {
    await api.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), context)
  }
})

/** A store with two ownerless roots, each carrying a pending task; the caller decides which root has a host. */
async function seed() {
  const directory = await mkdtemp(join(tmpdir(), 'durable-unhosted-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const storage = await openNodeSqliteStorage(file)
  const session = createSession(storage)
  const ids = await session.commit(async (tx) => {
    const hosted = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    const orphan = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    await tx.createTask(owner, null, { conversationId: hosted.id, ownership: { kind: 'conversation' } })
    await tx.createTask(owner, null, { conversationId: orphan.id, ownership: { kind: 'conversation' } })
    return { hosted: String(hosted.id), orphan: String(orphan.id) }
  }, BACKGROUND_CONTEXT)
  await session.close(BACKGROUND_CONTEXT)
  const reopened = await openNodeSqliteStorage(file)
  onTestFinished(() => reopened.close(BACKGROUND_CONTEXT))
  return { storage: reopened, ids }
}

it('resume drops unfinished work whose root has no product host and keeps the hosted roots', async () => {
  const { storage, ids } = await seed()
  const work = await readDurableWork(storage, (root) => root === ids.hosted, 'resume')
  expect([...work.roots.keys()]).toEqual([ids.hosted])
  expect([...work.roots.values()]).toEqual([ids.hosted])
  expect([...work.executingRoots]).toEqual([ids.hosted])
  expect([...work.unhostedRoots]).toEqual([ids.orphan])
})

it('resume keeps a root when the host check passes, and full scope never filters hosts', async () => {
  const { storage, ids } = await seed()
  const all = [...ids.hosted, ids.orphan].sort()
  const resumed = await readDurableWork(storage, () => true, 'resume')
  expect([...resumed.roots.keys()].sort()).toEqual(all)
  expect(resumed.unhostedRoots.size).toBe(0)
  const full = await readDurableWork(storage, (root) => root === ids.hosted)
  expect([...full.roots.keys()].sort()).toEqual(all)
})

it('resuming a store does not run the pending task of a root that resume excluded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-unhosted-run-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const storage = await openNodeSqliteStorage(file)
  let ran = 0
  const probe = defineTask<null, { phase: 'run' }, null>({
    name: 'unhosted-probe',
    version: 1,
    initial: () => ({ phase: 'run' }),
    phases: {
      async run(_task, api, context) {
        ran += 1
        await api.commit(async () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
      }
    },
    async abort(_task, api, context) {
      await api.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), context)
    }
  })
  const session = createSession(storage)
  const seeded = await session.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    const taskId = await tx.createTask(probe, null, {
      conversationId: conversation.id,
      ownership: { kind: 'conversation' }
    })
    return { orphan: String(conversation.id), taskId: String(taskId) }
  }, BACKGROUND_CONTEXT)
  await session.close(BACKGROUND_CONTEXT)
  const runtimeStorage = await openNodeSqliteStorage(file)

  const models = createModels()
  models.setProvider(fauxProvider().provider)
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'unhosted-probe', tasks: [probe] }))
  const work: DurableRecoveryWork = {
    needsInventory: false,
    legacyBehavior: [],
    roots: new Map(),
    executingRoots: new Set(),
    abandoned: new Set(),
    modelRefs: new Map(),
    unhostedRoots: new Set([seeded.orphan as ThreadId]),
    unhostedArchives: new Set()
  }
  const host = createScriptedHost({
    settings: {
      goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
      autonomy: 'auto',
      permissionMode: 'default',
      maxBackground: 2,
      offloadThreshold: 4000
    }
  })
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('unhosted-probe'),
      openStorage: async () => runtimeStorage,
      harness: {
        models,
        registry,
        settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } }
      },
      behavior: {
        host,
        configureChild: () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
        recovery: work
      }
    })
  )
  try {
    confirmed(await runtime.resume())
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(ran).toBe(0)
  } finally {
    await runtime.shutdown()
  }
  const reopened = await openNodeSqliteStorage(file)
  try {
    const pending = await reopened.scanTasks({ status: 'pending' }, 10, undefined, BACKGROUND_CONTEXT)
    expect(pending.items.map((record) => String(record.id))).toEqual([seeded.taskId])
  } finally {
    await reopened.close(BACKGROUND_CONTEXT)
  }
})

it('admits an excluded root again once its product host returns', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-unhosted-admit-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const storage = await openNodeSqliteStorage(file)
  let ran = 0
  let ranBeforeLifecycle = false
  const probe = defineTask<null, { phase: 'run' }, null>({
    name: 'unhosted-admit-probe',
    version: 1,
    initial: () => ({ phase: 'run' }),
    phases: {
      async run(_task, api, context) {
        ran += 1
        if (currentReads === 0) ranBeforeLifecycle = true
        await api.commit(async () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
      }
    },
    async abort(_task, api, context) {
      await api.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), context)
    }
  })
  const session = createSession(storage)
  const seeded = await session.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    const taskId = await tx.createTask(probe, null, {
      conversationId: conversation.id,
      ownership: { kind: 'conversation' }
    })
    return { orphan: String(conversation.id), taskId: String(taskId) }
  }, BACKGROUND_CONTEXT)
  await session.close(BACKGROUND_CONTEXT)
  const runtimeStorage = await openNodeSqliteStorage(file)

  const models = createModels()
  models.setProvider(fauxProvider().provider)
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'unhosted-admit-probe', tasks: [probe] }))
  const work: DurableRecoveryWork = {
    needsInventory: false,
    legacyBehavior: [],
    roots: new Map(),
    executingRoots: new Set(),
    abandoned: new Set(),
    modelRefs: new Map(),
    unhostedRoots: new Set([seeded.orphan as ThreadId]),
    unhostedArchives: new Set()
  }
  let currentReads = 0
  const baseHost = createScriptedHost({
    settings: {
      goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
      autonomy: 'auto',
      permissionMode: 'default',
      maxBackground: 2,
      offloadThreshold: 4000
    }
  })
  const host = {
    ...baseHost,
    models: {
      ...baseHost.models,
      current: async (thread: ThreadId) => {
        currentReads += 1
        return baseHost.models.current(thread)
      }
    }
  }
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('unhosted-admit-probe'),
      openStorage: async () => runtimeStorage,
      harness: {
        models,
        registry,
        settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } }
      },
      behavior: {
        host,
        configureChild: () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
        recovery: work
      }
    })
  )
  try {
    confirmed(await runtime.resume())
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(ran).toBe(0)
    confirmed(await runtime.admitRoots!([seeded.orphan as ThreadId]))
    await expect.poll(() => ran, { timeout: 5000 }).toBe(1)
    expect(currentReads).toBeGreaterThan(0)
    expect(ranBeforeLifecycle).toBe(false)
  } finally {
    await runtime.shutdown()
  }
})

it('admits a running task as pending with its restart counted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-unhosted-running-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const storage = await openNodeSqliteStorage(file)
  let ran = 0
  let restartSeen: number | undefined
  const probe = defineTask<null, { phase: 'run' }, null>({
    name: 'unhosted-running-probe',
    version: 1,
    initial: () => ({ phase: 'run' }),
    phases: {
      async run(task, api, context) {
        ran += 1
        restartSeen = (task as unknown as { restarts?: number }).restarts
        await api.commit(async () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
      }
    },
    async abort(_task, api, context) {
      await api.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), context)
    }
  })
  const session = createSession(storage)
  const seeded = await session.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    const taskId = await tx.createTask(probe, null, {
      conversationId: conversation.id,
      ownership: { kind: 'conversation' }
    })
    return { orphan: String(conversation.id), taskId: String(taskId) }
  }, BACKGROUND_CONTEXT)
  // Cut the task off mid-run: the state a crash leaves behind for the scheduler's restart accounting.
  await session.commit(async (tx) => {
    const record = await tx.task(seeded.taskId as never)
    if (!record) throw new Error('seeded task is missing')
    ;(tx as unknown as { setTask(record: unknown): void }).setTask({
      ...record,
      state: { ...record.state, status: 'running' }
    })
  }, BACKGROUND_CONTEXT)
  await session.close(BACKGROUND_CONTEXT)
  const runtimeStorage = await openNodeSqliteStorage(file)
  const models = createModels()
  models.setProvider(fauxProvider().provider)
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'unhosted-running-probe', tasks: [probe] }))
  const work: DurableRecoveryWork = {
    needsInventory: false,
    legacyBehavior: [],
    roots: new Map(),
    executingRoots: new Set(),
    abandoned: new Set(),
    modelRefs: new Map(),
    unhostedRoots: new Set([seeded.orphan as ThreadId]),
    unhostedArchives: new Set()
  }
  const host = createScriptedHost({
    settings: {
      goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
      autonomy: 'auto',
      permissionMode: 'default',
      maxBackground: 2,
      offloadThreshold: 4000
    }
  })
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('unhosted-running-probe'),
      openStorage: async () => runtimeStorage,
      harness: {
        models,
        registry,
        settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } }
      },
      behavior: {
        host,
        configureChild: () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
        recovery: work
      }
    })
  )
  try {
    confirmed(await runtime.resume())
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(ran).toBe(0)
    confirmed(await runtime.admitRoots!([seeded.orphan as ThreadId]))
    await expect.poll(() => ran, { timeout: 5000 }).toBe(1)
    expect(restartSeen).toBe(1)
  } finally {
    await runtime.shutdown()
  }
})

it('does not run an abandonOnRestart task when its root is admitted again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-unhosted-abandon-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const storage = await openNodeSqliteStorage(file)
  let ran = 0
  const probe = defineTask<null, { phase: 'run' }, null>({
    name: 'unhosted-abandon-probe',
    version: 1,
    initial: () => ({ phase: 'run' }),
    phases: {
      async run(_task, api, context) {
        ran += 1
        await api.commit(async () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
      }
    },
    async abort(_task, api, context) {
      await api.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), context)
    }
  })
  const session = createSession(storage)
  const seeded = await session.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    const taskId = await tx.createTask(probe, null, {
      conversationId: conversation.id,
      ownership: { kind: 'conversation' },
      abandonOnRestart: true
    })
    return { orphan: String(conversation.id), taskId: String(taskId) }
  }, BACKGROUND_CONTEXT)
  await session.close(BACKGROUND_CONTEXT)
  const runtimeStorage = await openNodeSqliteStorage(file)
  const models = createModels()
  models.setProvider(fauxProvider().provider)
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'unhosted-abandon-probe', tasks: [probe] }))
  const work: DurableRecoveryWork = {
    needsInventory: false,
    legacyBehavior: [],
    roots: new Map(),
    executingRoots: new Set(),
    abandoned: new Set(),
    modelRefs: new Map(),
    unhostedRoots: new Set([seeded.orphan as ThreadId]),
    unhostedArchives: new Set()
  }
  const host = createScriptedHost({
    settings: {
      goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
      autonomy: 'auto',
      permissionMode: 'default',
      maxBackground: 2,
      offloadThreshold: 4000
    }
  })
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('unhosted-abandon-probe'),
      openStorage: async () => runtimeStorage,
      harness: {
        models,
        registry,
        settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } }
      },
      behavior: {
        host,
        configureChild: () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
        recovery: work
      }
    })
  )
  try {
    confirmed(await runtime.resume())
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(ran).toBe(0)
    confirmed(await runtime.admitRoots!([seeded.orphan as ThreadId]))
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(ran).toBe(0)
  } finally {
    await runtime.shutdown()
  }
  const reopened = await openNodeSqliteStorage(file)
  try {
    const record = await reopened.task(seeded.taskId as never, BACKGROUND_CONTEXT)
    expect(record?.state.status).toBe('terminal')
    expect(record?.state.status === 'terminal' ? record.state.outcome.status : undefined).toBe('aborted')
  } finally {
    await reopened.close(BACKGROUND_CONTEXT)
  }
})

it('configures an archived child when its root is admitted again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-unhosted-archive-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const storage = await openNodeSqliteStorage(file)
  const probe = defineTask<null, { phase: 'run' }, null>({
    name: 'unhosted-archive-probe',
    version: 1,
    initial: () => ({ phase: 'run' }),
    phases: {
      async run(_task, api, context) {
        await api.commit(async () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
      }
    },
    async abort(_task, api, context) {
      await api.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), context)
    }
  })
  const session = createSession(storage)
  const seeded = await session.commit(async (tx) => {
    const root = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    const taskId = await tx.createTask(probe, null, { conversationId: root.id, ownership: { kind: 'conversation' } })
    const child = await tx.createConversation({ ownership: { kind: 'task', taskId } })
    const origin = { parentToolCallId: 'spawn', fork: false, description: 'Child', modelKey: 'faux/faux-1' }
    await tx.appendEntry(
      child.id,
      copyJson(encodeEntry({ type: 'subagent-origin', value: origin }, 'origin')) as JsonRepresentation<
        ReturnType<typeof encodeEntry>
      >
    )
    // A finished child stays in the recovery inventory while its product archive has not drained.
    const index = await tx.doc(recoveryIndex)
    index.initialized = true
    index.archives[String(child.id)] = true
    return { root: String(root.id), child: String(child.id) }
  }, BACKGROUND_CONTEXT)
  await session.close(BACKGROUND_CONTEXT)
  const runtimeStorage = await openNodeSqliteStorage(file)

  const models = createModels()
  models.setProvider(fauxProvider().provider)
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'unhosted-archive-probe', tasks: [probe] }))
  const work: DurableRecoveryWork = {
    needsInventory: false,
    legacyBehavior: [],
    roots: new Map(),
    executingRoots: new Set(),
    abandoned: new Set(),
    modelRefs: new Map(),
    unhostedRoots: new Set([seeded.root as ThreadId]),
    unhostedArchives: new Set()
  }
  const configured: string[] = []
  const host = createScriptedHost({
    settings: {
      goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
      autonomy: 'auto',
      permissionMode: 'default',
      maxBackground: 2,
      offloadThreshold: 4000
    }
  })
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('unhosted-archive-probe'),
      openStorage: async () => runtimeStorage,
      harness: {
        models,
        registry,
        settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } }
      },
      behavior: {
        host,
        configureChild: (child) => {
          configured.push(String(child.thread.id))
          return { model: { provider: 'faux', modelId: 'faux-1' } }
        },
        recovery: work
      }
    })
  )
  try {
    confirmed(await runtime.resume())
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(configured).toEqual([])
    confirmed(await runtime.admitRoots!([seeded.root as ThreadId]))
    await expect.poll(() => configured).toContain(seeded.child)
  } finally {
    await runtime.shutdown()
  }
})

it('keeps a legacy archived child of an unhosted root when the index is initialised', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-unhosted-legacy-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const storage = await openNodeSqliteStorage(file)
  const session = createSession(storage)
  const seeded = await session.commit(async (tx) => {
    const sibling = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    const parent = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    const taskId = await tx.createTask(owner, null, { conversationId: parent.id, ownership: { kind: 'conversation' } })
    const child = await tx.createConversation({ ownership: { kind: 'task', taskId } })
    const origin = { parentToolCallId: 'spawn', fork: false, description: 'Child', modelKey: 'faux/faux-1' }
    await tx.appendEntry(
      child.id,
      copyJson(encodeEntry({ type: 'subagent-origin', value: origin }, 'origin')) as JsonRepresentation<
        ReturnType<typeof encodeEntry>
      >
    )
    return { sibling: String(sibling.id), parent: String(parent.id), child: String(child.id) }
  }, BACKGROUND_CONTEXT)
  await session.close(BACKGROUND_CONTEXT)

  const scanned = await openNodeSqliteStorage(file)
  const work = await readDurableWork(scanned, (root) => root === seeded.sibling, 'resume')
  expect(work.needsInventory).toBe(true)
  expect([...work.unhostedArchives]).toEqual([seeded.child])
  await scanned.close(BACKGROUND_CONTEXT)

  const runtimeStorage = await openNodeSqliteStorage(file)
  const models = createModels()
  models.setProvider(fauxProvider().provider)
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'unhosted-owner', tasks: [owner] }))
  const host = createScriptedHost({
    settings: {
      goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
      autonomy: 'auto',
      permissionMode: 'default',
      maxBackground: 2,
      offloadThreshold: 4000
    }
  })
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('unhosted-legacy'),
      openStorage: async () => runtimeStorage,
      harness: {
        models,
        registry,
        settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } }
      },
      behavior: {
        host,
        configureChild: () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
        recovery: work
      }
    })
  )
  try {
    confirmed(await runtime.resume())
  } finally {
    await runtime.shutdown()
  }
  const reopened = await openNodeSqliteStorage(file)
  try {
    expect([...(await readPendingArchives(reopened))].map(String)).toContain(seeded.child)
  } finally {
    await reopened.close(BACKGROUND_CONTEXT)
  }
})
