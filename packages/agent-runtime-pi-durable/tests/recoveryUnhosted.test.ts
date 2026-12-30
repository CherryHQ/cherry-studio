import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createSession, defineTask } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { expect, it, onTestFinished } from 'vitest'

import { readDurableWork } from '../src/recovery'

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
