import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeConnection } from '@main/ai/runtime/types'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { AsyncEventQueue } from '@shared/utils/async'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'

const dbh = setupTestDatabase()

beforeEach(() => {
  BaseService.resetInstances()
  runtimeDriverRegistry.clearForTest()
  MockApplicationUtils.resetServices()
})

function seedSession(sessionId: string) {
  dbh.db.insert(userProviderTable).values({ providerId: 'openai', name: 'OpenAI', orderKey: 'a0' }).run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'openai::gpt-realtime',
      providerId: 'openai',
      modelId: 'gpt-realtime',
      name: 'GPT Realtime',
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentTable)
    .values({
      id: 'agent-1',
      type: 'pi-durable',
      name: 'Assistant',
      instructions: '',
      model: 'openai::gpt-realtime',
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'workspace-1', name: 'Workspace', path: '/test', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: sessionId, agentId: 'agent-1', workspaceId: 'workspace-1', name: 'Voice Call', orderKey: 'a0' })
    .run()
}

it('records cold-session external context with null contextId so readSessionHistory inherits it without connecting runtime', async () => {
  seedSession('sess-cold')
  const appendReferenceContext = vi.fn(async () => {})
  const connect = vi.fn(async () => {
    throw new Error('connect should not run for cold sessions')
  })
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    validateSession: () => {},
    connect
  })

  const service = new AgentSessionRuntimeService()
  const recorded = await service.recordExternalContext({
    sessionId: 'sess-cold',
    requestId: 'cherry.voice:call-cold',
    displayMarkdown: '<details><summary>Voice conversation (12s)</summary>\n\n**You**: Hello\n\n</details>',
    modelContext: '[Realtime voice transcript]\nUser: Hello',
    modelId: 'openai::gpt-realtime'
  })

  expect(recorded).toEqual({ messageId: expect.any(String), syncedToNative: false })
  expect(connect).not.toHaveBeenCalled()
  expect(appendReferenceContext).not.toHaveBeenCalled()

  const savedRow = dbh.db
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.id, recorded!.messageId))
    .get()
  expect(savedRow?.role).toBe('assistant')
  expect(savedRow?.status).toBe('success')
  expect(savedRow?.contextId).toBeNull()

  const followUpUser = messages.saveMessage({
    sessionId: 'sess-cold',
    parentId: recorded!.messageId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Continue' }] } }
  })
  const inherited = await readSessionHistory('sess-cold', followUpUser.id)
  expect(JSON.stringify(inherited)).toContain('Voice conversation (12s)')
})

it('syncs external context passively into active pi-durable sessions and binds the saved message to contextId', async () => {
  seedSession('sess-active')
  const context = prepareDurableBranch('sess-active')
  const priorUser = messages.saveMessage({
    sessionId: 'sess-active',
    contextId: context.id,
    message: {
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Existing turn' }] }
    }
  })
  dbh.db
    .update(agentSessionMessageTable)
    .set({ inputContextId: context.id })
    .where(eq(agentSessionMessageTable.id, priorUser.id))
    .run()

  const appendReferenceContext = vi.fn(async () => {})
  const events = new AsyncEventQueue<never>()
  const connection: AgentRuntimeConnection = {
    contextId: context.id,
    events,
    send: async () => {},
    reconcile: async () => 'current',
    appendReferenceContext,
    interrupt: async () => {},
    close: async () => {
      events.close()
    }
  }
  const connect = vi.fn(async () => connection)
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    validateSession: () => {},
    connect
  })

  const service = new AgentSessionRuntimeService()
  const recorded = await service.recordExternalContext({
    sessionId: 'sess-active',
    requestId: 'cherry.voice:call-active',
    displayMarkdown: '<details><summary>Voice conversation (25s)</summary>\n\n**You**: Check bug\n\n</details>',
    modelContext: '[Realtime voice transcript]\nUser: Check bug',
    modelId: 'openai::gpt-realtime'
  })

  expect(recorded).toEqual({ messageId: expect.any(String), syncedToNative: true })
  expect(connect).toHaveBeenCalledTimes(1)
  expect(appendReferenceContext).toHaveBeenCalledWith(
    'cherry.voice:call-active',
    '[Realtime voice transcript]\nUser: Check bug'
  )

  const savedRow = dbh.db
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.id, recorded!.messageId))
    .get()
  expect(savedRow?.contextId).toBe(context.id)
  expect(savedRow?.parentId).toBe(priorUser.id)

  appendReferenceContext.mockRejectedValueOnce(new Error('native write failed'))
  const failed = await service.recordExternalContext({
    sessionId: 'sess-active',
    requestId: 'cherry.voice:second',
    displayMarkdown: 'Second call',
    modelContext: 'User: Second call'
  })
  expect(failed).toMatchObject({ syncedToNative: false, syncFailed: true })
  expect(messages.getSessionMessage('sess-active', failed!.messageId)).toMatchObject({
    status: 'error',
    data: { parts: [{ type: 'text', text: 'Second call' }] }
  })
  await service.closeSession('sess-active')
})
