import { insertAgentSessionMessages } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { and, eq, sql } from 'drizzle-orm'
import { onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import type { DbOrTx, DbType } from '@data/db/types'
import { agentSessionMessageService as messageService } from '@data/services/AgentSessionMessageService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { onCoordinatorEvent } from '@main/ai/agentSession/coordinatorEvents'
import { createTrustedTurn } from '@main/ai/agentSession/paAccess'
import { canReadPiDelegatedAttachments } from '@main/ai/runtime/piDurable/piMcpExtension'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

export function seedCoordinatorTargetModel(db: DbType) {
  db.insert(userProviderTable)
    .values({ providerId: 'provider', name: 'Provider', isEnabled: true, orderKey: 'p0' })
    .run()
  db.insert(userModelTable)
    .values({
      id: 'provider::model',
      providerId: 'provider',
      modelId: 'model',
      name: 'Model',
      orderKey: 'a0',
      capabilities: [],
      supportsStreaming: true
    })
    .run()
  return 'provider::model' as const
}

export function observeCoordinatorDeliveries() {
  const kick = vi.fn()
  const subscription = onCoordinatorEvent((event) => {
    if (event.kind === 'input' || event.kind === 'receipt') kick(event.sessionId)
  })
  onTestFinished(() => subscription.dispose())
  return kick
}

/** Seed only the native call boundary. Work, deliveries and authorization use production services. */
export function seedCoordinatorTurn(db: DbType, workspaceId?: string) {
  const { mainSessionId: sessionId, agentId } = workspaceId
    ? personalAssistantService.ensureProjectCoordinator(workspaceId)
    : personalAssistantService.ensureGlobal()
  const suffix = workspaceId ? '-' + sessionId : ''
  const contextId = 'native-context' + suffix
  const nativeRoot = workspaceId ? '5123' : '4123'
  const previous = workspaceId ? application.getExisting('AgentSessionRuntimeService') : undefined
  db.insert(agentDurableStoreTable)
    .values({ id: 'native-store' + suffix, fileName: 'fixture' + suffix + '.sqlite', state: 'bound' })
    .run()
  db.insert(agentSessionContextTable)
    .values({
      id: contextId,
      sessionId,
      runtimeKind: 'pi-durable',
      status: 'active',
      nativeThreadId: nativeRoot,
      durableStoreId: 'native-store' + suffix
    })
    .run()
  const kick = observeCoordinatorDeliveries()
  const abort = vi.fn()
  let active: string | undefined
  let headless = false
  let liveWorker: string | undefined
  MockApplicationUtils.setService('AgentSessionDeliveryService', { kick })
  MockApplicationUtils.setService('AiStreamManager', {
    withDispatchLock: async (_topic: string, run: () => Promise<void>) => run()
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', {
    inspect: (id: string) =>
      id === sessionId ? { status: 'active', assistantMessageId: active } : previous?.inspect(id),
    getInteractionState: (id: string) =>
      previous && id !== sessionId
        ? previous.getInteractionState(id)
        : { currentTurn: headless ? 'headless' : 'interactive' },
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
      canReadDelegatedAttachments: canReadPiDelegatedAttachments,
      validateSession: async () => {},
      connect: async () => {
        throw new Error('unexpected runtime connection')
      }
    })
  function next(
    sourceRef: string,
    text = 'Write a report',
    beforeTrust?: (sessionId: string, sourceRef: string) => void
  ) {
    headless = false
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
    beforeTrust?.(sessionId, sourceRef)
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
    receive: (sourceRef: string) => {
      if (active) db.update(messages).set({ status: 'success' }).where(eq(messages.id, active)).run()
      const turnRef = sourceRef + '-answer'
      insertAgentSessionMessages(db, {
        id: turnRef,
        sessionId,
        role: 'assistant',
        status: 'pending',
        parentId: sourceRef,
        data: { parts: [] }
      })
      db.update(messages)
        .set({ inputContextId: contextId, deliveryStatus: 'delivering', deliveryTurnRef: turnRef, replyId: turnRef })
        .where(eq(messages.id, sourceRef))
        .run()
      active = turnRef
      headless = true
      const origin = createTrustedTurn({
        sessionId,
        agentId,
        sourceRef,
        turnRef,
        contextId,
        nativeRoot,
        headless,
        permission: { getMode: () => 'default' }
      })
      if (!origin) throw new Error('Missing trusted receipt fixture')
      return origin
    },
    setWorkerTurn: (turn: string) => {
      liveWorker = turn
    }
  }
}

/** Recreate the private reservation written by clients that ran a model just to acknowledge status. */
export function seedLegacyScheduleWakeTx(
  tx: DbOrTx,
  sessionId: string,
  runId: string,
  refs: { userMessageId: string; assistantMessageId: string }
) {
  tx.update(runs).set({ ownerAwarenessInputId: refs.userMessageId }).where(eq(runs.id, runId)).run()
  messageService.linkReplyTx(tx, sessionId, [refs.userMessageId], refs.assistantMessageId)
  tx.update(messages)
    .set({ data: sql`json_set(${messages.data}, '$.coordinatedWork', json('true'))` })
    .where(
      and(eq(messages.sessionId, sessionId), sql`${messages.id} IN (${refs.userMessageId}, ${refs.assistantMessageId})`)
    )
    .run()
  tx.update(messages)
    .set({ data: sql`json_set(${messages.data}, '$.paScheduleWake', ${runId})` })
    .where(and(eq(messages.sessionId, sessionId), eq(messages.id, refs.userMessageId)))
    .run()
}
