import { agentTable } from '@data/db/schemas/agent'
import type { DbType } from '@data/db/types'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'

import { insertAgentSessionMessages } from './agentSessionMessage'
import { seedSessionRoot } from './messageTree'

/** Materialize the original command and terminal response, then let Main issue its completion receipt. */
export function seedCoordinatorReceipt(
  db: DbType,
  sessionId: string,
  options: { anchor?: string; text?: string; requestId?: string } = {}
) {
  const anchor = options.anchor ?? seedSessionRoot(db, sessionId)
  const workerId = crypto.randomUUID()
  const requestId = options.requestId ?? crypto.randomUUID()
  const replyId = crypto.randomUUID()
  const sender = { agentId: pa.getGlobalBinding()!.agentId, sessionId }
  const receiver = { agentId: workerId, sessionId: workerId }
  db.insert(agentTable)
    .values({ id: receiver.agentId, type: 'pi-durable', name: 'Worker', instructions: '', orderKey: 'a1' })
    .run()
  db.transaction((tx) =>
    sessions.createTx(
      tx,
      workerId,
      { agentId: receiver.agentId, name: 'Worker', workspace: { type: 'system' } },
      { type: 'conversation', purpose: 'worker' }
    )
  )
  insertAgentSessionMessages(db, {
    id: requestId,
    sessionId: workerId,
    role: 'user',
    status: 'success',
    data: { parts: [{ type: 'text', text: 'A job' }], deliveryReplyAnchor: anchor },
    deliveryStatus: 'accepted',
    deliverySenderSessionId: sessionId,
    delivery: {
      version: 1,
      sender,
      receiver,
      replyPolicy: 'completion',
      sourceMessageId: null,
      outcome: null,
      error: null,
      statusAt: new Date().toISOString()
    }
  })
  insertAgentSessionMessages(db, {
    id: replyId,
    parentId: requestId,
    sessionId: workerId,
    role: 'assistant',
    data: { parts: [{ type: 'text', text: options.text ?? 'Done' }] },
    status: 'success'
  })
  messages.linkReply(workerId, [requestId], replyId)
  db.transaction((tx) => messages.claimSessionDeliveryTx(tx, workerId, requestId, replyId))
  return messages.finalizeSessionDelivery({
    requestSessionId: workerId,
    requestMessageId: requestId,
    assistantMessageId: replyId,
    outcome: 'success'
  })!
}
