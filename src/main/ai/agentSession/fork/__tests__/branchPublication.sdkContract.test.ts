import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createSession, type ConversationId } from '@earendil-works/pi-durable'
import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { openDurableStorage, prepareDurableRoot } from '@main/ai/agentSession/durableNativeContext'
import { prepareNativeSubmission } from '@main/ai/agentSession/nativeSubmission'
import { prepareDurableBranch, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import { AgentSessionForkOperations } from '../AgentSessionForkOperations'

// Catch mixed-context checkpoints on a second edit and accidental mutation of the shared prefix.
describe('Durable branch publication with native storage', () => {
  const dbh = setupTestDatabase()
  let directory: string
  const previous = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')
  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    if (previous) runtimeDriverRegistry.register(previous)
    vi.restoreAllMocks()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  async function readConversationText(backendId: string, conversationId: string): Promise<string> {
    const storage = await openDurableStorage(contexts.backend(backendId), 'ro')
    try {
      const page = await storage.scanEntries(
        { conversationId: Number(conversationId) as ConversationId, order: 'ascending' },
        100,
        undefined,
        BACKGROUND_CONTEXT
      )
      return JSON.stringify(page.items)
    } finally {
      await storage.close(BACKGROUND_CONTEXT)
    }
  }

  async function appendEntry(
    backendId: string,
    conversationId: string,
    kind: 'pi.user' | 'pi.assistant',
    text: string
  ) {
    const session = createSession(await openDurableStorage(contexts.backend(backendId)))
    try {
      const entry = await session.commit(
        (tx) =>
          tx.appendEntry(Number(conversationId) as ConversationId, {
            kind,
            model:
              kind === 'pi.user'
                ? [{ role: 'user', content: text, timestamp: Date.now() }]
                : [
                    {
                      role: 'assistant',
                      content: [{ type: 'text', text }],
                      api: 'openai-completions',
                      provider: 'fixture',
                      model: 'fixture',
                      stopReason: 'stop',
                      timestamp: Date.now(),
                      usage: {
                        input: 1,
                        output: 1,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 2,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
                      }
                    }
                  ]
          }),
        BACKGROUND_CONTEXT
      )
      return String(entry.id)
    } finally {
      await session.close(BACKGROUND_CONTEXT)
    }
  }

  it('replaces the product tail while preserving native history and the shared prefix', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'durable-product-branches-'))
    const stores = path.join(directory, 'stores')
    await mkdir(stores)
    const originalPath = application.getPath.bind(application)
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      if (key === 'feature.agents.durable.stores') return filename ? path.join(stores, filename) : stores
      if (key === 'feature.agents.forks') return path.join(directory, 'forks', filename ?? '')
      return originalPath(key, filename)
    })
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent', type: 'pi-durable', name: 'Durable', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'work', type: 'user', name: 'Work', path: directory, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'product', agentId: 'agent', workspaceId: 'work', name: 'Tree', orderKey: 'a0' })
      .run()
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())

    const rootContext = prepareDurableBranch('product')
    const prepared = await prepareDurableRoot(rootContext.id)
    if ('status' in prepared) throw new Error(prepared.reason)
    const session = createSession(prepared.storage)
    const sourceConversation = await session.commit(
      (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
      BACKGROUND_CONTEXT
    )
    await session.close(BACKGROUND_CONTEXT)
    const sourceId = String(sourceConversation.id)
    contexts.bindContext(rootContext.id, sourceId)
    const backendId = rootContext.backendId

    async function input(text: string, conversationId: string) {
      await appendEntry(backendId, conversationId, 'pi.user', text)
      return messages.saveMessage({
        sessionId: 'product',
        message: {
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text }] }
        }
      })
    }
    async function answer(text: string, conversationId: string, contextId: string) {
      const entryId = await appendEntry(backendId, conversationId, 'pi.assistant', text)
      return messages.saveMessage({
        sessionId: 'product',
        runtimeResumeToken: conversationId,
        nativeContextId: contextId,
        runtimeAnchor: {
          checkpoint: { runtime: 'pi-durable', backendId, conversationId, entryId }
        },
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text }] } }
      })
    }

    await input('Shared input', sourceId)
    const shared = await answer('Shared answer', sourceId, rootContext.id)
    const old = await input('Old question', sourceId)
    await answer('Old answer', sourceId, rootContext.id)
    const originalNative = await readConversationText(backendId, sourceId)
    const originalRow = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, shared.id))
      .get()

    async function edit(messageId: string) {
      const snapshot = messages.readEditSnapshotTx(dbh.db, 'product', messageId)
      return new AgentSessionForkOperations().edit(
        'product',
        { messageId, version: snapshot.version },
        async () => {},
        (tx, nativeId, contextId) => {
          const [row] = messages.saveMessagesTx(tx, {
            sessionId: 'product',
            messages: [
              { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited question' }] } }
            ]
          })
          const branch = reserveDurableBranchTx(tx, 'product', row.id, nativeId, contextId)
          messages.setEditRuntimeTx(tx, 'product', row.id, nativeId)
          return { row, nativeId, contextId: branch.id }
        }
      )
    }

    prepareNativeSubmission('product', old.id, rootContext.id)
    const first = await edit(old.id)
    expect(messages.inputBinding('product', old.id)).toBeUndefined()
    expect(messages.inputBinding('product', first.row.id)).toBeUndefined()
    const firstNative = await readConversationText(backendId, first.nativeId)
    expect(firstNative).toContain('Shared answer')
    expect(firstNative).not.toContain('Old question')

    await appendEntry(backendId, first.nativeId, 'pi.user', 'Edited question')
    prepareNativeSubmission('product', first.row.id, first.contextId)
    const childAnswer = await answer('Edited answer', first.nativeId, first.contextId)
    expect(messages.getLastRuntimeResumeToken('product')).toBe(first.nativeId)
    expect(messages.listSessionMessages('product').items[0].id).toBe(childAnswer.id)

    const second = await edit(first.row.id)
    expect(second.nativeId).not.toBe(first.nativeId)
    expect(messages.inputBinding('product', first.row.id)).toBeUndefined()
    expect(messages.inputBinding('product', second.row.id)).toBeUndefined()
    expect(await readConversationText(backendId, sourceId)).toBe(originalNative)
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, shared.id)).get()
    ).toEqual(originalRow)
    const secondNative = await readConversationText(backendId, second.nativeId)
    expect(secondNative).toContain('Shared answer')
    expect(secondNative).not.toContain('Edited answer')
  })
})
