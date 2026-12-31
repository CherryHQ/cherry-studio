import { eq } from 'drizzle-orm'
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import {
  ensureAgentSessionRootTx,
  replaceAgentSessionMessagePartsTx,
  splitAgentSessionMessageData
} from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { ContentMessageRole } from '@shared/data/types/message'
import type { ImportConversationsCommand } from '@shared/ipc/schemas/ai'

import { createAgentDataDirectory, removeAgentDataDirectory } from './agentDataDirectory'

const logger = loggerService.withContext('ImportConversations')

const IMPORTED_CHAT_DISABLED_TOOLS = [
  'read',
  'write',
  'edit',
  'bash',
  'powershell',
  'codemode',
  'mcp__cherry-tools__web_search',
  'mcp__cherry-tools__web_fetch',
  'mcp__cherry-tools__generate_image'
]

type ImportedConversation = ImportConversationsCommand['conversations'][number]
type ImportedMessage = ImportedConversation['messages'][number]

function parseTimestampMs(iso: string | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : fallbackMs
}

function buildSiblingGroupIds(messages: readonly ImportedMessage[]): Map<string, number> {
  const byParentRole = new Map<string | undefined, Map<ContentMessageRole, ImportedMessage[]>>()
  for (const message of messages) {
    const byRole = byParentRole.get(message.parentSourceId) ?? new Map<ContentMessageRole, ImportedMessage[]>()
    const siblings = byRole.get(message.role) ?? []
    siblings.push(message)
    byRole.set(message.role, siblings)
    byParentRole.set(message.parentSourceId, byRole)
  }

  const groupIds = new Map<string, number>()
  let nextGroupId = 1
  for (const byRole of byParentRole.values()) {
    for (const siblings of byRole.values()) {
      if (siblings.length < 2) continue
      for (const sibling of siblings) groupIds.set(sibling.sourceId, nextGroupId)
      nextGroupId++
    }
  }
  return groupIds
}

function persistImportedConversationTx(
  tx: DbOrTx,
  agentId: string,
  agentMeta: { name: string; emoji: string },
  conversation: ImportedConversation,
  fallbackNowMs: number
): string {
  let earliestMsgMs: number | undefined
  let latestMsgMs: number | undefined
  for (const msg of conversation.messages) {
    const c = msg.createdAt ? parseTimestampMs(msg.createdAt, fallbackNowMs) : undefined
    const u = msg.updatedAt ? parseTimestampMs(msg.updatedAt, fallbackNowMs) : c
    const candidateEarliest = c ?? u
    if (candidateEarliest !== undefined && (earliestMsgMs === undefined || candidateEarliest < earliestMsgMs)) {
      earliestMsgMs = candidateEarliest
    }
    if (u !== undefined && (latestMsgMs === undefined || u > latestMsgMs)) {
      latestMsgMs = u
    }
  }

  const sessionCreatedAtMs = parseTimestampMs(
    conversation.createdAt,
    earliestMsgMs ?? parseTimestampMs(conversation.lastActivityAt, fallbackNowMs)
  )
  const sessionLastActivityAtMs = parseTimestampMs(conversation.lastActivityAt, latestMsgMs ?? sessionCreatedAtMs)

  const sessionId = uuidv4()
  agentSessionService.createTx(
    tx,
    sessionId,
    { agentId, name: conversation.name, workspace: { type: 'system' } },
    'conversation',
    sessionCreatedAtMs
  )
  const rootId = ensureAgentSessionRootTx(tx, sessionId)
  const siblingGroupIds = buildSiblingGroupIds(conversation.messages)

  const createdIds = new Map<string, string>()
  const pendingSourceIds = new Set(conversation.messages.map((message) => message.sourceId))
  while (pendingSourceIds.size > 0) {
    let createdInPass = 0
    for (const message of conversation.messages) {
      if (!pendingSourceIds.has(message.sourceId)) continue

      let parentId = rootId
      if (message.parentSourceId) {
        const createdParentId = createdIds.get(message.parentSourceId)
        if (!createdParentId) continue
        parentId = createdParentId
      }

      const messageId = uuidv7()
      const msgCreatedAtMs = parseTimestampMs(message.createdAt ?? message.updatedAt, sessionCreatedAtMs)
      const msgUpdatedAtMs = parseTimestampMs(message.updatedAt, msgCreatedAtMs)
      const { data, parts } = splitAgentSessionMessageData({ parts: message.parts })

      tx.insert(agentSessionMessageTable)
        .values({
          id: messageId,
          sessionId,
          parentId,
          role: message.role,
          status: 'success',
          data,
          siblingsGroupId: siblingGroupIds.get(message.sourceId) ?? 0,
          ...(message.role === 'assistant' && message.model
            ? {
                messageSnapshot: {
                  id: agentId,
                  name: agentMeta.name,
                  emoji: agentMeta.emoji,
                  model: message.model
                }
              }
            : {}),
          createdAt: msgCreatedAtMs,
          updatedAt: msgUpdatedAtMs
        })
        .run()

      replaceAgentSessionMessagePartsTx(tx, {
        sessionId,
        messageId,
        parts,
        timestampMs: msgUpdatedAtMs
      })

      createdIds.set(message.sourceId, messageId)
      pendingSourceIds.delete(message.sourceId)
      createdInPass++
    }

    if (createdInPass === 0) {
      const message = `Unable to resolve imported message parents for conversation "${conversation.name}"`
      throw DataApiErrorFactory.validation({ messages: [message] }, message)
    }
  }

  const activeSourceId = conversation.activeSourceId ?? conversation.messages.at(-1)?.sourceId
  const activeNodeId = activeSourceId ? createdIds.get(activeSourceId) : undefined
  tx.update(agentSessionTable)
    .set({
      isNameManuallyEdited: true,
      lastActivityAt: sessionLastActivityAtMs,
      updatedAt: sessionLastActivityAtMs,
      ...(activeNodeId ? { activeNodeId } : {})
    })
    .where(eq(agentSessionTable.id, sessionId))
    .run()

  return sessionId
}

/**
 * Atomically create a chat-mode Agent and import its parsed conversation trees,
 * rolling back both SQLite writes and the Agent data directory on failure.
 */
export async function importConversations(
  request: ImportConversationsCommand
): Promise<{ agent: AgentEntity; sessionIds: string[]; messagesCount: number }> {
  const agentId = uuidv4()
  const emoji = request.agent.emoji?.trim() ?? ''
  const agentsDataRoot = application.getPath('feature.agents.data')
  await createAgentDataDirectory(agentsDataRoot, agentId)

  let sessionIds: string[] = []
  let messagesCount = 0
  try {
    const nowMs = Date.now()
    sessionIds = application.get('DbService').withWriteTx((tx) => {
      agentService.createAgentTx(
        tx,
        agentId,
        {
          id: agentId,
          type: 'pi-durable',
          name: request.agent.name,
          description: '',
          instructions: '',
          model: null,
          planModel: null,
          smallModel: null,
          groupId: null,
          disabledTools: IMPORTED_CHAT_DISABLED_TOOLS,
          configuration: {
            prompt_mode: 'instructions-only',
            ...(emoji ? { avatar: emoji } : {})
          }
        },
        'first'
      )

      const ids: string[] = []
      for (const conversation of request.conversations) {
        ids.push(persistImportedConversationTx(tx, agentId, { name: request.agent.name, emoji }, conversation, nowMs))
        messagesCount += conversation.messages.length
      }
      return ids
    })
  } catch (error) {
    try {
      await removeAgentDataDirectory(agentsDataRoot, agentId)
    } catch (cleanupError) {
      logger.warn('Failed to roll back agent data directory after import failure', { agentId, cleanupError })
    }
    throw error
  }

  const agent = agentService.getAgent(agentId)
  if (!agent) {
    throw DataApiErrorFactory.notFound('Agent', agentId)
  }

  notifyDataApiDataChange([
    { endpoint: '/agents', kind: 'membership', entityIds: [agentId] },
    ...(sessionIds.length > 0
      ? [
          { endpoint: '/agent-workspaces' as const, kind: 'membership' as const },
          { endpoint: '/agent-sessions' as const, kind: 'membership' as const, entityIds: sessionIds }
        ]
      : [])
  ])

  return { agent, sessionIds, messagesCount }
}
