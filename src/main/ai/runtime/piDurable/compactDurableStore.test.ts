import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { createSession, type ConversationId } from '@earendil-works/pi-durable'
import { v7 as uuid } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { DurableStoreRetentionContext } from '@data/services/AgentSessionContextService'
import {
  createDurableBackend,
  durableContextIdentity,
  openDurableStorage
} from '@main/ai/agentSession/durableNativeContext'

import { compactDurableStoreFile } from './compactDurableStore'

vi.mock('@application', () => ({ application: { getPath: vi.fn() } }))
vi.mock('@data/services/AgentSessionContextService', () => ({
  agentSessionContextService: {
    bindDurableStore: vi.fn(),
    durableStore: (id: string) => ({ id, state: 'creating', fileName: 'source.sqlite' })
  }
}))

describe('Pi Durable SQLite retention', () => {
  const store = {
    id: uuid(),
    fileName: 'source.sqlite',
    state: 'bound' as const,
    needsRecoveryCheck: false,
    createdAt: 1,
    updatedAt: 1
  }
  const destination = 'rebuilt.sqlite'
  let directory: string
  let root: DurableStoreRetentionContext
  let edit: DurableStoreRetentionContext
  let middle: ConversationId
  const file = (name = store.fileName) => join(directory, name)
  const compact = (...contexts: DurableStoreRetentionContext[]) =>
    compactDurableStoreFile(store, { durableStoreId: store.id, contexts }, destination)
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'pi-retention-'))
    vi.mocked(application.getPath).mockImplementation((_key, name) => file(name))
    await createDurableBackend(store.id)
    const session = createSession(await openDurableStorage(store))
    const identity = await durableContextIdentity()
    try {
      const { source, first, second } = await session.commit(async (tx) => {
        const options = { ownership: { kind: 'ownerless' as const } }
        const source = await tx.createConversation(options)
        const append = (text: string) =>
          tx.appendEntry(source.id, { kind: 'pi.user', model: [{ role: 'user', content: text, timestamp: 1 }] })
        const first = await append('shared prefix')
        const second = await append('between boundaries')
        await append('discarded suffix')
        return { source, first, second }
      }, ctx)
      const options = { ownership: { kind: 'ownerless' as const } }
      middle = (await session.commit((tx) => tx.forkConversation(source.id, second.id, options), ctx)).id
      await session.commit(async (tx) => {
        const replacement = await tx.forkConversation(middle, first.id, options)
        root = {
          id: uuid(),
          sessionId: uuid(),
          sessionDeleted: false,
          parentContextId: null,
          status: 'active',
          nativeThreadId: String(source.id),
          isSelectableHead: false,
          survivingInputs: [],
          checkpoints: [
            {
              messageId: uuid(),
              checkpoint: {
                runtime: 'pi-durable',
                backendId: store.id,
                conversationId: String(source.id),
                entryId: String(first.id)
              }
            }
          ]
        }
        edit = { ...root, id: uuid(), nativeThreadId: String(replacement.id), isSelectableHead: true, checkpoints: [] }
        ;(await tx.doc(identity, source.id)).contextId = root.id
        ;(await tx.doc(identity, replacement.id)).contextId = edit.id
        ;(await tx.doc(identity, middle)).contextId = 'peer'
      }, ctx)
    } finally {
      await session.close(ctx)
    }
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('bypasses an unclaimed fork at the earlier inherited boundary without resurrecting entries', async () => {
    expect(await compact(root, edit)).toBe('compacted')
    const storage = await openDurableStorage({ ...store, fileName: destination })
    try {
      expect(await storage.conversation(middle, ctx)).toBeUndefined()
      const result = await storage.scanEntries(
        { conversationId: Number(edit.nativeThreadId) as ConversationId, order: 'ascending' },
        256,
        undefined,
        ctx
      )
      expect(result.items).toHaveLength(1)
      expect(JSON.stringify(result.items)).toContain('shared prefix')
    } finally {
      await storage.close(ctx)
    }
    expect(readFileSync(file(destination)).includes('between boundaries')).toBe(false)
    expect(readFileSync(file(destination)).includes('discarded suffix')).toBe(false)
  })

  it('does not rotate a clean store when the earlier fork is independently claimed and the root is selectable', async () => {
    const peer = { ...edit, id: 'peer', sessionId: uuid(), nativeThreadId: String(middle) }
    expect(await compact({ ...root, isSelectableHead: true }, peer, edit)).toBe('unchanged')
    expect(existsSync(file(destination))).toBe(false)
  })

  it.each(['uncheckpointed', 'invalid checkpoint', 'missing input', 'selectable', 'trashed', 'clear'] as const)(
    'keeps a %s root in full while removing an inert fork',
    async (reason) => {
      const claim = { ...root }
      if (reason === 'uncheckpointed') claim.checkpoints = []
      if (reason === 'invalid checkpoint') claim.checkpoints = [{ messageId: uuid(), checkpoint: {} }]
      if (reason === 'missing input')
        claim.survivingInputs = [{ messageId: uuid(), nativeInputId: null, locallyHandled: false }]
      if (reason === 'selectable') claim.isSelectableHead = true
      if (reason === 'trashed') claim.sessionDeleted = true
      if (reason === 'clear') edit = { ...edit, sessionId: uuid() }
      expect(await compact(claim, edit)).toBe('compacted')
      expect(readFileSync(file(destination)).includes('discarded suffix')).toBe(true)
    }
  )

  it.each([
    'schema',
    'schema-shape',
    'ancestry',
    'pending',
    'unknown conversation',
    'no claims',
    'unmarked',
    'backend'
  ] as const)('refuses unsafe rebuild for %s', async (reason) => {
    const db = new DatabaseSync(file())
    try {
      if (reason === 'schema') db.exec('UPDATE durable_schema SET version=99')
      if (reason === 'schema-shape') db.exec('CREATE TABLE unexpected (id INTEGER PRIMARY KEY)')
      if (reason === 'ancestry')
        db.prepare("UPDATE conversations SET record=json_set(record,'$.parent.conversationId',id) WHERE id=?").run(
          middle
        )
    } finally {
      db.close()
    }
    const before = readFileSync(file())
    if (reason === 'pending') edit = { ...edit, status: 'pending', nativeThreadId: null }
    if (reason === 'unknown conversation') edit = { ...edit, nativeThreadId: '9999' }
    if (reason === 'unmarked') edit = { ...edit, id: uuid() }
    if (reason === 'backend') {
      const id = uuid()
      await expect(
        compactDurableStoreFile({ ...store, id }, { durableStoreId: id, contexts: [root, edit] }, destination)
      ).rejects.toThrow('Native backend identity')
    } else expect(await compact(...(reason === 'no claims' ? [] : [root, edit]))).toBe('deferred')
    expect(existsSync(file(destination))).toBe(false)
    expect(readFileSync(file())).toEqual(before)
  })
})
