import path from 'node:path'

import { asc, eq, isNull } from 'drizzle-orm'
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import {
  agentSessionMessagePartTable,
  type AgentSessionMessageStoredData,
  agentSessionMessageTable
} from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { assistantTable } from '@data/db/schemas/assistant'
import {
  agentKnowledgeBaseTable,
  agentMcpServerTable,
  assistantKnowledgeBaseTable,
  assistantMcpServerTable
} from '@data/db/schemas/assistantRelations'
import { type MessageRow, messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import type { DbOrTx } from '@data/db/types'
import { insertManyWithOrderKey } from '@data/services/utils/orderKey'
import {
  assistantSettingsToAgentConfiguration,
  LIGHT_CHAT_DEFAULT_DISABLED_TOOLS
} from '@shared/data/api/schemas/agents'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { CherryMessagePart } from '@shared/data/types/message'

export interface UnifiedAgentSessionBackfillOptions {
  systemWorkspaceBaseDir: string
}

export interface UnifiedAgentSessionBackfillResult {
  agentsMigrated: number
  sessionsMigrated: number
  messagesMigrated: number
  partsMigrated: number
  workspacesCreated: number
}

const FORBIDDEN_DATA_KEYS = new Set([
  'parts',
  'runtimeHistoryOnly',
  'runtimeAnchor',
  'nativeSessionId',
  'runtimeResumeToken'
])

function sanitizeStoredMessageData(rawData: unknown): {
  parts: CherryMessagePart[]
  storedData: AgentSessionMessageStoredData
} {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return { parts: [], storedData: {} }
  }
  const source = rawData as Record<string, unknown>
  const rawParts = Array.isArray(source.parts) ? source.parts : []
  const parts = rawParts.filter(
    (part): part is CherryMessagePart => Boolean(part) && typeof part === 'object' && !Array.isArray(part)
  )
  const storedData: AgentSessionMessageStoredData = {}
  for (const [key, value] of Object.entries(source)) {
    if (!FORBIDDEN_DATA_KEYS.has(key) && value !== undefined) {
      ;(storedData as Record<string, unknown>)[key] = value
    }
  }
  return { parts, storedData }
}

function attachLegacyCompactionAnchorPart(
  parts: readonly CherryMessagePart[],
  messageId: string,
  compactionSummary: string | null | undefined
): CherryMessagePart[] {
  if (!compactionSummary) return [...parts]
  let updatedExisting = false
  const nextParts = parts.map((part): CherryMessagePart => {
    if (updatedExisting || part.type !== 'data-compaction-anchor') return part
    const data = part.data
    if (data?.status !== 'done') return part
    updatedExisting = true
    if (typeof data.summary === 'string' && data.summary.length > 0) return part
    return {
      ...part,
      data: { ...data, summary: compactionSummary }
    }
  })
  if (updatedExisting) return nextParts
  return [
    ...nextParts,
    {
      type: 'data-compaction-anchor',
      id: `compaction-backfill-${messageId}`,
      data: {
        status: 'done',
        phase: 'turn-start',
        summary: compactionSummary
      }
    }
  ]
}

function extractSearchableTextFromParts(parts: readonly CherryMessagePart[]): string {
  const segments: string[] = []
  for (const part of parts) {
    if (part.type === 'text' && 'text' in part && typeof part.text === 'string' && part.text.trim() !== '') {
      segments.push(part.text)
    }
  }
  return segments.join('\n')
}

function orderMessagesLevelByLevel(
  topicMessages: readonly MessageRow[],
  existingMessageIds: ReadonlySet<string>,
  persistedRootId: string | undefined
): Array<{ row: MessageRow; resolvedParentId: string | null }> {
  const byId = new Map(topicMessages.map((m) => [m.id, m]))
  const childrenByParent = new Map<string | null, MessageRow[]>()
  for (const msg of topicMessages) {
    const list = childrenByParent.get(msg.parentId)
    if (list) list.push(msg)
    else childrenByParent.set(msg.parentId, [msg])
  }

  const ordered: Array<{ row: MessageRow; resolvedParentId: string | null }> = []
  const visited = new Set<string>()
  const queue: Array<{ row: MessageRow; resolvedParentId: string | null }> = []

  for (const rootCandidate of childrenByParent.get(null) ?? []) {
    queue.push({ row: rootCandidate, resolvedParentId: null })
    visited.add(rootCandidate.id)
  }

  for (const msg of topicMessages) {
    if (!visited.has(msg.id) && msg.parentId !== null && existingMessageIds.has(msg.parentId)) {
      queue.push({ row: msg, resolvedParentId: msg.parentId })
      visited.add(msg.id)
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!
    ordered.push(current)
    for (const child of childrenByParent.get(current.row.id) ?? []) {
      if (visited.has(child.id)) continue
      visited.add(child.id)
      queue.push({ row: child, resolvedParentId: current.row.id })
    }
  }

  // Re-attach any orphaned non-root rows (whose parent was deleted or missing) to the session root
  // so composite (session_id, parent_id) FK and root_parent_check remain valid.
  const localRootId = topicMessages.find((m) => m.role === 'root' && m.parentId === null)?.id ?? persistedRootId
  if (localRootId) {
    for (const msg of topicMessages) {
      if (visited.has(msg.id) || msg.role === 'root') continue
      const fallbackParentId =
        msg.parentId && (byId.has(msg.parentId) || existingMessageIds.has(msg.parentId)) ? msg.parentId : localRootId
      visited.add(msg.id)
      ordered.push({ row: msg, resolvedParentId: fallbackParentId })
    }
  }

  return ordered
}

/**
 * Idempotently backfills legacy `assistant`, `topic`, and `message` rows (plus MCP/KB
 * junction links) into unified `agent`, `agent_workspace`, `agent_session`,
 * `agent_session_message`, and `agent_session_message_part` tables.
 */
export function backfillAssistantsAndTopicsToUnifiedAgents(
  db: DbOrTx,
  options: UnifiedAgentSessionBackfillOptions
): UnifiedAgentSessionBackfillResult {
  return db.transaction(
    (tx) => {
      let agentsMigrated = 0
      let sessionsMigrated = 0
      let messagesMigrated = 0
      let partsMigrated = 0
      let workspacesCreated = 0

      // 1. Assistants -> Agents
      const existingAgentIds = new Set(
        tx
          .select({ id: agentTable.id })
          .from(agentTable)
          .all()
          .map((row) => row.id)
      )
      const assistants = tx.select().from(assistantTable).all()

      for (const assistant of assistants) {
        if (existingAgentIds.has(assistant.id)) continue
        const settingsConfig =
          assistant.settings && typeof assistant.settings === 'object'
            ? assistantSettingsToAgentConfiguration(assistant.settings)
            : {}
        const result = tx
          .insert(agentTable)
          .values({
            id: assistant.id,
            type: 'pi-durable',
            name: assistant.name,
            description: assistant.description,
            instructions: assistant.prompt,
            model: assistant.modelId,
            groupId: assistant.groupId,
            emoji: assistant.emoji,
            disabledTools: [...LIGHT_CHAT_DEFAULT_DISABLED_TOOLS],
            configuration: {
              ...settingsConfig,
              prompt_mode: 'instructions-only'
            },
            orderKey: assistant.orderKey,
            createdAt: assistant.createdAt,
            updatedAt: assistant.updatedAt,
            deletedAt: assistant.deletedAt
          })
          .onConflictDoNothing()
          .run()
        if (result.changes > 0) {
          agentsMigrated += 1
          existingAgentIds.add(assistant.id)
        }
      }

      // 2. Assistant MCP & Knowledge Base junction tables -> Agent junction tables
      const assistantMcps = tx.select().from(assistantMcpServerTable).all()
      for (const link of assistantMcps) {
        tx.insert(agentMcpServerTable)
          .values({
            agentId: link.assistantId,
            mcpServerId: link.mcpServerId,
            createdAt: link.createdAt,
            updatedAt: link.updatedAt
          })
          .onConflictDoNothing()
          .run()
      }

      const assistantKbs = tx.select().from(assistantKnowledgeBaseTable).all()
      for (const link of assistantKbs) {
        tx.insert(agentKnowledgeBaseTable)
          .values({
            agentId: link.assistantId,
            knowledgeBaseId: link.knowledgeBaseId,
            createdAt: link.createdAt,
            updatedAt: link.updatedAt
          })
          .onConflictDoNothing()
          .run()
      }

      // 3. Topics -> Implicit System Workspaces + Agent Sessions
      const existingSessionIds = new Set(
        tx
          .select({ id: agentSessionTable.id })
          .from(agentSessionTable)
          .all()
          .map((row) => row.id)
      )
      const topics = tx.select().from(topicTable).all()
      const topicsToMigrate = topics.filter((topic) => !existingSessionIds.has(topic.id))

      if (topicsToMigrate.length > 0) {
        const workspaceIdByPath = new Map(
          tx
            .select({ id: agentWorkspaceTable.id, path: agentWorkspaceTable.path })
            .from(agentWorkspaceTable)
            .all()
            .map((row) => [row.path, row.id])
        )

        const pendingWorkspaces: Array<{
          id: string
          name: string
          path: string
          type: 'system'
          createdAt: number
          updatedAt: number
        }> = []

        for (const topic of topicsToMigrate) {
          const workspacePath = path.join(options.systemWorkspaceBaseDir, topic.id)
          if (workspaceIdByPath.has(workspacePath)) continue
          const workspaceId = uuidv4()
          workspaceIdByPath.set(workspacePath, workspaceId)
          pendingWorkspaces.push({
            id: workspaceId,
            name: path.basename(workspacePath) || topic.id,
            path: workspacePath,
            type: AGENT_WORKSPACE_TYPE.SYSTEM,
            createdAt: topic.createdAt,
            updatedAt: topic.updatedAt
          })
        }

        if (pendingWorkspaces.length > 0) {
          const insertedWorkspaces = insertManyWithOrderKey(tx, agentWorkspaceTable, pendingWorkspaces, {
            pkColumn: agentWorkspaceTable.id,
            position: 'last'
          })
          workspacesCreated += insertedWorkspaces.length
        }

        for (const topic of topicsToMigrate) {
          const workspacePath = path.join(options.systemWorkspaceBaseDir, topic.id)
          const workspaceId = workspaceIdByPath.get(workspacePath)!
          const result = tx
            .insert(agentSessionTable)
            .values({
              id: topic.id,
              type: 'conversation',
              agentId: topic.assistantId,
              name: topic.name,
              isNameManuallyEdited: topic.isNameManuallyEdited,
              description: '',
              workspaceId,
              traceId: topic.traceId,
              activeNodeId: topic.activeNodeId,
              lastPos: 0,
              orderKey: topic.orderKey,
              lastActivityAt: topic.lastActivityAt,
              createdAt: topic.createdAt,
              updatedAt: topic.updatedAt,
              deletedAt: topic.deletedAt
            })
            .onConflictDoNothing()
            .run()
          if (result.changes > 0) {
            sessionsMigrated += 1
            existingSessionIds.add(topic.id)
          }
        }
      }

      // 4. Messages -> Agent Session Messages + Agent Session Message Parts (BFS parent-first)
      const existingMessageIds = new Set(
        tx
          .select({ id: agentSessionMessageTable.id })
          .from(agentSessionMessageTable)
          .all()
          .map((row) => row.id)
      )
      const existingRootRows = tx
        .select({ id: agentSessionMessageTable.id, sessionId: agentSessionMessageTable.sessionId })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.role, 'root'))
        .all()
      const persistedRootBySession = new Map(existingRootRows.map((row) => [row.sessionId, row.id]))

      const activeMessages = tx
        .select()
        .from(messageTable)
        .where(isNull(messageTable.deletedAt))
        .orderBy(asc(messageTable.topicId), asc(messageTable.createdAt), asc(messageTable.id))
        .all()

      const unmigratedByTopic = new Map<string, MessageRow[]>()
      for (const msg of activeMessages) {
        if (existingMessageIds.has(msg.id)) continue
        const list = unmigratedByTopic.get(msg.topicId)
        if (list) list.push(msg)
        else unmigratedByTopic.set(msg.topicId, [msg])
      }

      for (const [topicId, topicMessages] of unmigratedByTopic) {
        if (!existingSessionIds.has(topicId)) continue
        const ordered = orderMessagesLevelByLevel(
          topicMessages,
          existingMessageIds,
          persistedRootBySession.get(topicId)
        )

        for (const { row: msg, resolvedParentId } of ordered) {
          const { parts: rawParts, storedData } = sanitizeStoredMessageData(msg.data)
          const parts = attachLegacyCompactionAnchorPart(rawParts, msg.id, msg.compactionSummary)
          const searchableText = extractSearchableTextFromParts(parts)

          const msgResult = tx
            .insert(agentSessionMessageTable)
            .values({
              id: msg.id,
              sessionId: topicId,
              role: msg.role,
              parentId: resolvedParentId,
              data: storedData,
              searchableText,
              status: msg.status,
              siblingsGroupId: msg.siblingsGroupId,
              modelId: msg.modelId,
              messageSnapshot: msg.messageSnapshot,
              stats: msg.stats,
              createdAt: msg.createdAt,
              updatedAt: msg.updatedAt
            })
            .onConflictDoNothing()
            .run()

          if (msgResult.changes > 0) {
            messagesMigrated += 1
            existingMessageIds.add(msg.id)

            if (parts.length > 0) {
              const partRows = parts.map((part, seq) => ({
                id: uuidv7(),
                messageId: msg.id,
                sessionId: topicId,
                seq,
                type: typeof part.type === 'string' ? part.type : '',
                payload: part,
                pos: null,
                createdAt: msg.createdAt,
                updatedAt: msg.updatedAt
              }))
              const partResult = tx.insert(agentSessionMessagePartTable).values(partRows).onConflictDoNothing().run()
              partsMigrated += partResult.changes
            }
          }
        }
      }

      return {
        agentsMigrated,
        sessionsMigrated,
        messagesMigrated,
        partsMigrated,
        workspacesCreated
      }
    },
    { behavior: 'immediate' }
  )
}
