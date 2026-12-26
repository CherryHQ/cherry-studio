import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createSession } from '@earendil-works/pi-durable'
import { setupTestDatabase } from '@test-helpers/db'
import { expect, it, vi } from 'vitest'

import { application } from '@application'
import { createDurableBackend, openDurableStorage } from '@main/ai/agentSession/durableNativeContext'

import { allocateDurableBackendTx } from '../durableContext'
import { probePiFork } from '../piForkAvailability'

const dbh = setupTestDatabase()

it('checks inherited entries up to the fork point without changing the durable store', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'durable-probe-'))
  const getPath = vi.mocked(application.getPath)
  const previous = getPath.getMockImplementation()
  getPath.mockImplementation((_key, file) => (file ? join(directory, file) : directory))
  try {
    const store = await createDurableBackend(allocateDurableBackendTx(dbh.db).id)
    const session = createSession(await openDurableStorage(store))
    const checkpoint = await (async () => {
      const parent = await session.commit(
        (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
        BACKGROUND_CONTEXT
      )
      const append = () =>
        session.commit(
          (tx) =>
            tx.appendEntry(parent.id, { kind: 'pi.user', model: [{ role: 'user', content: 'turn', timestamp: 1 }] }),
          BACKGROUND_CONTEXT
        )
      const first = await append()
      const child = await session.commit(
        (tx) => tx.forkConversation(parent.id, first.id, { ownership: { kind: 'ownerless' } }),
        BACKGROUND_CONTEXT
      )
      const later = await append()
      const base = { runtime: 'pi-durable', backendId: store.id, conversationId: String(child.id) }
      return { first: { ...base, entryId: String(first.id) }, later: { ...base, entryId: String(later.id) } }
    })().finally(() => session.close(BACKGROUND_CONTEXT))
    const file = join(directory, store.fileName)
    const before = readFileSync(file)
    const candidate = {
      messageId: 'first',
      checkpoint: checkpoint.first,
      checkpoints: [checkpoint.first],
      cwd: directory
    }
    const result = await probePiFork([
      candidate,
      { ...candidate, messageId: 'later', checkpoint: checkpoint.later },
      { ...candidate, messageId: 'future', checkpoints: [checkpoint.later] },
      { ...candidate, messageId: 'invalid', checkpoint: { runtime: 'pi-durable' } }
    ])
    expect(result.get('first')).toEqual({ enabled: true })
    expect(result.get('later')).toEqual({ enabled: false, reason: 'history_changed' })
    expect(result.get('future')).toEqual({ enabled: false, reason: 'history_changed' })
    expect(result.get('invalid')).toEqual({ enabled: false, reason: 'unsupported_checkpoint' })
    expect(readFileSync(file).equals(before)).toBe(true)
    renameSync(file, file + '.bak')
    expect((await probePiFork([candidate])).get('first')).toEqual({ enabled: false, reason: 'history_missing' })
  } finally {
    if (previous) getPath.mockImplementation(previous)
    else getPath.mockReset()
    rmSync(directory, { recursive: true, force: true })
  }
})
