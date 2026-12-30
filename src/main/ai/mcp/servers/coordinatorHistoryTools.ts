import * as z from 'zod'

import { application } from '@application'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { listWorkTargets } from '@main/ai/agentSession/coordinatorDispatch'
import { selectedProjectTx } from '@main/ai/agentSession/coordinatorProjects'
import { assertCoordinatorTurn, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import { conversationEvidence } from '@main/ai/messages/conversationEvidence'
import { findPersistedToolOutput } from '@main/ai/messages/persistedToolOutput'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { searchSessionEvidence } from './agentCollaboration'
import type { tool } from './coordinatorTools'

const id = z.string().min(1).max(256)
const limit = z.int().positive().max(100).optional()
const search = z.strictObject({
  input_id: id.optional(),
  query: z.string().trim().min(1).max(4096),
  session_id: id.optional(),
  agent_id: id.optional(),
  limit
})
const read = z.strictObject({
  input_id: id.optional(),
  session_id: id,
  work_id: id.optional(),
  message_id: id.optional(),
  tool_call_id: id.optional(),
  cursor: z.string().optional(),
  limit
})

export class HistoryInputCorrection extends Error {}

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Conversation')
}

function scope(origin: TrustedTurn) {
  assertCoordinatorTurn(origin, { interactiveOnly: true })
  const db = application.get('DbService').getDb()
  if (!pa.isCoordinatorUserInput(origin.sessionId, origin.sourceRef, db)) unavailable()
  return { db, workspaceId: selectedProjectTx(db, origin) }
}

// A worker is readable through a visible delivery, never through its session ID alone.
function historyTarget(origin: TrustedTurn, sessionId: string, workId?: string, { db, workspaceId } = scope(origin)) {
  const target = works.targetTx(db, sessionId)
  if (!target || (workspaceId && target.workspaceId !== workspaceId)) unavailable()
  let head: string | undefined
  if (target.purpose === 'worker' || workId) {
    const { work, previousWork } = listWorkTargets(origin, workId).visible
    const candidates = [...work, ...(previousWork ?? [])].filter((item) => item.session_id === sessionId)
    if (candidates.length !== 1) unavailable()
    const workRow = works.byDeliveryTx(db, candidates[0].delivery_id)
    if (!workRow || workRow.sessionId !== sessionId || !works.isPublicTx(db, workRow)) unavailable()
    const delivery = works.verifyTx(db, workRow, workRow.ownerSessionId, sessionId)
    head = delivery.replyId ?? workRow.deliveryId
    if (!messages.hasSessionMessage(sessionId, head)) unavailable()
  }
  return { target, head }
}

function searchHistory(origin: TrustedTurn, args: z.output<typeof search>) {
  const access = scope(origin)
  const selected = args.session_id ? historyTarget(origin, args.session_id, undefined, access) : undefined
  const sessions = searchSessionEvidence(origin.sessionId, args, {
    workspaceId: access.workspaceId,
    eligible: selected ? undefined : works.ordinaryTargetFilterTx(access.db),
    sessionId: args.session_id,
    workerHead: selected?.head
  })
  return {
    sessions: sessions.map((row) => ({
      session_id: row.sessionId,
      name: row.sessionName,
      agent_id: row.agentId,
      agent_name: row.agentName,
      matches: row.matches.map((hit) => ({
        message_id: hit.messageId,
        snippet: hit.snippet,
        created_at: hit.createdAt
      })),
      metadata_matches: row.metadataMatches
    }))
  }
}

async function readHistory(origin: TrustedTurn, args: z.output<typeof read>) {
  const {
    session_id: sessionId,
    work_id: workId,
    message_id: messageId,
    tool_call_id: toolCallId,
    cursor,
    limit
  } = args
  if (toolCallId && !messageId) throw new HistoryInputCorrection('Provide message_id with tool_call_id.')
  if (messageId && (cursor || limit)) throw new HistoryInputCorrection('Omit cursor and limit when using message_id.')
  const { target, head } = historyTarget(origin, sessionId, workId)
  const source = { source: 'agent' as const, sessionId, sessionName: target.name.trim() }
  const visibility = target.purpose === 'ordinary' ? 'external' : undefined
  if (messageId) {
    const message = messages.getSessionMessage(sessionId, messageId, { visibility, branchHead: head ?? messageId })
    const evidence = conversationEvidence({ ...source, message })
    if (!toolCallId) return evidence
    const result = await findPersistedToolOutput(buildAgentSessionTopicId(sessionId), messageId, toolCallId)
    if (historyTarget(origin, sessionId, workId).head !== head) unavailable()
    return { ...evidence, toolResult: result }
  }
  const page = messages.listSessionMessages(sessionId, { branchHead: head, cursor, limit, visibility })
  return conversationEvidence({ ...source, messages: page.items, nextCursor: page.nextCursor })
}

export function createCoordinatorHistoryTools(register: typeof tool) {
  return [
    register(
      'session_search',
      'Find ordinary Agent sessions by message text or name. Pass session_id to search one specific session, including a worker returned by list_work.',
      search,
      searchHistory
    ),
    register(
      'session_read',
      'Read authorized session history by session_id. Page with cursor or inspect an exact message_id and optionally tool_call_id. Attachments are omitted.',
      read,
      readHistory
    )
  ]
}
