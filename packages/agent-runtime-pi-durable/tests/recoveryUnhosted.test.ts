import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxProvider } from '@earendil-works/pi-ai'
import { createRegistry, createSession, defineExtension, defineTask } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { expect, it, onTestFinished } from 'vitest'

import { runtimeId, type OperationResult, type ThreadId } from '@cherrystudio/agent-runtime'

import { createPiDurableRuntime, type DurableRecoveryWork } from '../src'
import { readDurableWork } from '../src/recovery'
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
    unhostedRoots: new Set([seeded.orphan as ThreadId])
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
  const probe = defineTask<null, { phase: 'run' }, null>({
    name: 'unhosted-admit-probe',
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
  registry.install(defineExtension({ name: 'unhosted-admit-probe', tasks: [probe] }))
  const work: DurableRecoveryWork = {
    needsInventory: false,
    legacyBehavior: [],
    roots: new Map(),
    executingRoots: new Set(),
    abandoned: new Set(),
    modelRefs: new Map(),
    unhostedRoots: new Set([seeded.orphan as ThreadId])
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
  } finally {
    await runtime.shutdown()
  }
})
