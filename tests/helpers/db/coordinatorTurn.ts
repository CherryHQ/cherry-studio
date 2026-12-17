import { insertAgentSessionMessages } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { vi } from 'vitest'

import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import type { DbType } from '@data/db/types'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { createTrustedTurn } from '@main/ai/agentSession/paAccess'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

/** Seed only the native call boundary. Work, deliveries and authorization use production services. */
export function seedCoordinatorTurn(db: DbType) {
  const { mainSessionId: sessionId, agentId } = personalAssistantService.ensureGlobal()
  const contextId = 'native-context'
  const nativeRoot = '4123'
  db.insert(agentDurableStoreTable).values({ id: 'native-store', fileName: 'fixture.sqlite', state: 'bound' }).run()
  db.insert(agentSessionContextTable)
    .values({
      id: contextId,
      sessionId,
      runtimeKind: 'pi-durable',
      status: 'active',
      nativeThreadId: nativeRoot,
      durableStoreId: 'native-store'
    })
    .run()
  const kick = vi.fn()
  const abort = vi.fn()
  let active: string | undefined
  let liveWorker: string | undefined
  MockApplicationUtils.setService('AgentSessionDeliveryService', { kick })
  MockApplicationUtils.setService('AiStreamManager', {
    withDispatchLock: async (_topic: string, run: () => Promise<void>) => run()
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', {
    inspect: (id: string) => (id === sessionId ? { status: 'active', assistantMessageId: active } : undefined),
    getInteractionState: () => ({ currentTurn: 'interactive' }),
    getLiveAssistantMessageId: () => liveWorker,
    interruptDelivery: async (session: string, turn: string) => {
      if (liveWorker !== turn) return false
      abort(session, turn)
      return true
    }
  })
  if (!runtimeDriverRegistry.getAgentSessionDriver('pi-durable'))
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      validateSession: async () => {},
      connect: async () => {
        throw new Error('unexpected runtime connection')
      }
    })
  function next(sourceRef: string, text = 'Write a report') {
    const turnRef = sourceRef + '-reply'
    if (active) db.update(messages).set({ status: 'success' }).where(eq(messages.id, active)).run()
    insertAgentSessionMessages(db, [
      {
        sessionId,
        id: sourceRef,
        parentId: active,
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text }] },
        inputContextId: contextId,
        replyId: turnRef
      },
      {
        sessionId,
        id: turnRef,
        parentId: sourceRef,
        role: 'assistant',
        status: 'pending',
        data: { parts: [] }
      }
    ])
    active = turnRef
    const turn = createTrustedTurn({
      sessionId,
      agentId,
      sourceRef,
      turnRef,
      nativeRoot,
      contextId,
      headless: false,
      permission: { getMode: () => 'default' }
    })
    if (!turn) throw new Error('Missing trusted coordinator fixture')
    return turn
  }
  return {
    next,
    sessionId,
    agentId,
    kick,
    abort,
    setWorkerTurn: (turn: string) => {
      liveWorker = turn
    }
  }
}
