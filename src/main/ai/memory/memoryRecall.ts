import { sql } from 'drizzle-orm'

import { application } from '@application'
import {
  memoryRecallCorrections,
  memoryRecallItems,
  memoryRecallNeighbors,
  memoryRecallReference,
  type MemorySearchInput
} from '@cherrystudio/memory'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import {
  extractFtsTokens,
  extractMatchTerms,
  extractShortTerms,
  toFtsLikePattern,
  toFtsMatchQuery
} from '@main/utils/trigramFtsQuery'

import { agentMemoryAuthority, assistantMemoryAuthority, type MemoryTurn } from './memoryAuthority'
import type { MemorySession } from './MemoryService'

const logger = loggerService.withContext('MemoryRecall')
type RecallOwner = ({ sessionId: string } | { topicId: string; assistantId: string }) & {
  assistantMessageId?: string
}
type RecallRow = {
  messageId: string
  conversationId: string
  createdAt: number
  text: string
  role: 'user' | 'assistant'
  activeNodeId: string | null
}

export {
  MEMORY_SEARCH_LIMIT,
  MEMORY_SEARCH_EXHAUSTED,
  MEMORY_SEARCH_DESCRIPTION,
  memorySearchInputSchema,
  type MemorySearchInput
} from '@cherrystudio/memory'

function search(owner: RecallOwner, query: string, target?: MemorySearchInput) {
  const agent = 'sessionId' in owner
  const table = sql.raw(agent ? 'agent_session_message' : 'message')
  const fts = sql.raw(agent ? 'agent_session_message_fts' : 'message_fts')
  const conversations = sql.raw(agent ? 'agent_session' : 'topic')
  const conversationId = sql.raw(agent ? 'm.session_id' : 'm.topic_id')
  const parentConversationId = sql.raw(agent ? 'p.session_id' : 'p.topic_id')
  const ownerCondition = agent
    ? sql`c.agent_id = ${agentSessionService.getById(owner.sessionId).agentId}
        AND c.type = 'conversation' AND c.owner_session_id IS NULL AND c.task_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_channel_session WHERE session_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM agent_channel WHERE session_id = c.id)
        AND m.delivery IS NULL`
    : sql`c.assistant_id = ${owner.assistantId} AND m.deleted_at IS NULL`
  const match = toFtsMatchQuery(query)
  const terms = extractFtsTokens(query).slice(0, 16)
  const shortTerms = extractShortTerms(query).slice(0, 16)
  const relevanceTerms = [...new Set([...extractMatchTerms(query), ...shortTerms].map((term) => term.toLowerCase()))]
  if (!terms.length && !target?.messageId) return { items: [], truncated: false }
  const condition = target?.messageId
    ? sql`m.id = ${target.messageId} AND ${conversationId} = ${target.conversationId}`
    : shortTerms.length
      ? sql`(${sql.join(
          [
            ...(match ? [sql`m.fts_rowid IN (SELECT rowid FROM ${fts} WHERE ${fts} MATCH ${match})`] : []),
            ...shortTerms.map((term) => sql`m.searchable_text LIKE ${toFtsLikePattern(term)} ESCAPE '\\'`)
          ],
          sql` OR `
        )})`
      : sql`${fts} MATCH ${match}`
  const coverage = sql.join(
    relevanceTerms.map(
      (term) => sql`CASE WHEN m.searchable_text LIKE ${toFtsLikePattern(term)} ESCAPE '\\' THEN 1 ELSE 0 END`
    ),
    sql` + `
  )
  const order = target?.messageId
    ? sql`m.created_at DESC`
    : shortTerms.length
      ? sql`(${coverage}) DESC, length(m.searchable_text), m.created_at DESC`
      : sql`bm25(${fts}), m.created_at DESC`
  const database = application.get('DbService').getDb()
  const currentInputs = !owner.assistantMessageId
    ? []
    : agent
      ? agentSessionMessageService.inputsForReply(owner.sessionId, owner.assistantMessageId)
      : database
          .all<{ id: string }>(sql`
          SELECT parent_id AS id FROM message WHERE id = ${owner.assistantMessageId}
            AND topic_id = ${owner.topicId} AND role = 'assistant' AND parent_id IS NOT NULL
        `)
          .map((row) => row.id)
  const inputIds = sql.join(
    currentInputs.map((id) => sql`${id}`),
    sql`, `
  )
  // Native admission persists inputs before placement. A linked reply is evidence of placement.
  // In the live session, later inputs can also be waiting for their native binding.
  const pendingAfterCurrent =
    agent && currentInputs.length
      ? sql`OR (m.session_id = ${owner.sessionId} AND m.fts_rowid > (
        SELECT min(fts_rowid) FROM agent_session_message WHERE session_id = ${owner.sessionId} AND id IN (${inputIds})
      ))`
      : sql``
  const excludeCurrent = currentInputs.length ? sql`AND m.id NOT IN (${inputIds})` : sql``
  const rows = database.all<RecallRow>(sql`
    SELECT m.id AS messageId, ${conversationId} AS conversationId,
           m.created_at AS createdAt, m.searchable_text AS text, m.role, c.active_node_id AS activeNodeId
    FROM ${fts} JOIN ${table} m ON m.fts_rowid = ${fts}.rowid
    JOIN ${conversations} c ON c.id = ${conversationId}
    WHERE ${condition} AND ${ownerCondition} AND c.deleted_at IS NULL
      AND ${target?.messageId ? sql`m.role IN ('user', 'assistant')` : sql`m.role = 'user'`} AND m.status = 'success'
      ${excludeCurrent}
    ORDER BY ${order}, m.id DESC LIMIT 64
  `)
  const branches = new Map<string, string[]>()
  const matches: RecallRow[] = []
  for (const row of rows) {
    let branch = branches.get(row.conversationId)
    if (!branch) {
      // Walk IDs to the real beginning; only selected excerpts load message bodies.
      const nodes = database.all<{
        id: string
        parentId: string | null
        eligible: number
        legacyInput: number
        replySucceeded: number | null
      }>(sql`
        WITH RECURSIVE branch(id, parent_id) AS (
          SELECT p.id, p.parent_id FROM ${table} p
          WHERE p.id = ${row.activeNodeId} AND ${parentConversationId} = ${row.conversationId}
            ${agent ? sql`` : sql`AND p.deleted_at IS NULL`}
          UNION
          SELECT p.id, p.parent_id FROM ${table} p JOIN branch b ON p.id = b.parent_id
          WHERE ${parentConversationId} = ${row.conversationId} ${agent ? sql`` : sql`AND p.deleted_at IS NULL`}
        )
        SELECT b.id, b.parent_id AS parentId,
          ${
            agent
              ? sql`(m.role = 'user' AND m.reply_id IS NULL AND
            (m.input_context_id IS NOT NULL OR m.native_input_id IS NOT NULL ${pendingAfterCurrent}))`
              : sql`0`
          } AS legacyInput,
          ${
            agent
              ? sql`CASE WHEN m.role = 'assistant' AND m.delivery IS NULL
            AND m.id NOT IN (SELECT u.reply_id FROM agent_session_message u
              WHERE u.session_id = ${row.conversationId} AND u.reply_id IS NOT NULL) THEN m.status = 'success' END`
              : sql`NULL`
          } AS replySucceeded,
          (${ownerCondition} AND m.status = 'success' AND m.role IN ('user', 'assistant')
            AND length(trim(m.searchable_text)) > 0
            ${excludeCurrent}
          ) AS eligible
        FROM branch b JOIN ${table} m ON m.id = b.id
        JOIN ${conversations} c ON c.id = ${conversationId}
      `)
      const byId = new Map(nodes.map((node) => [node.id, node]))
      const visited = new Set<string>()
      const selectedIds: string[] = []
      // Before reply links existed, consecutive queued inputs could be followed by their
      // replies in FIFO order. A paused reply occupies its slot without confirming its input.
      const legacyGroup: typeof nodes = []
      const outcomes: number[] = []
      const finishGroup = () => {
        if (!legacyGroup.length) return
        if (outcomes.length >= legacyGroup.length) {
          const offset = outcomes.length - legacyGroup.length
          for (const [index, input] of legacyGroup.entries()) {
            if (input.eligible && outcomes[offset + index]) selectedIds.push(input.id)
          }
        }
        legacyGroup.length = 0
        outcomes.length = 0
      }
      let id = row.activeNodeId
      while (id && !visited.has(id)) {
        visited.add(id)
        const node = byId.get(id)
        if (!node) break
        if (node.legacyInput) legacyGroup.push(node)
        else {
          finishGroup()
          if (node.replySucceeded === null) outcomes.length = 0
          else outcomes.push(node.replySucceeded)
          if (node.eligible) selectedIds.push(id)
        }
        id = node.parentId
      }
      finishGroup()
      branch = selectedIds.reverse()
      branches.set(row.conversationId, branch)
    }
    if (branch.includes(row.messageId)) matches.push(row)
    if (matches.length > 6) break
  }
  const selected = matches.slice(0, 6)
  const first = selected[0]
  let expanded: RecallRow[] = []
  if (first) {
    const branch = branches.get(first.conversationId)!
    const ids = memoryRecallNeighbors(branch, first.messageId)
    expanded = database.all<RecallRow>(sql`
      SELECT m.id AS messageId, ${conversationId} AS conversationId,
             m.created_at AS createdAt, m.searchable_text AS text, m.role
      FROM ${table} m WHERE m.id IN (${sql.join(
        [...ids].map((id) => sql`${id}`),
        sql`, `
      )})
    `)
    expanded.sort((a, b) => branch.indexOf(a.messageId) - branch.indexOf(b.messageId))
  }
  return {
    items: memoryRecallItems(
      selected.map((row) => ({ ...row, matchTerms: relevanceTerms })),
      expanded,
      query
    ),
    truncated: rows.length === 64 || matches.length > 6
  }
}

/** Read-only recall, scoped by the main-owned caller rather than model-supplied identities. */
export async function conversationRecallReference(
  owner: RecallOwner,
  query: string,
  turn: MemoryTurn,
  target?: MemorySearchInput
): Promise<string> {
  let result: ReturnType<typeof search> & {
    corrections?: Array<{ previous: string; reason: string; replacement: string; recordedAt: string }>
  } = { items: [], truncated: false }
  // Keep both scope guards alive until the final synchronous database read.
  const guards: MemorySession[] = []
  try {
    if (query.trim() || target?.messageId) {
      const authority =
        'sessionId' in owner
          ? agentMemoryAuthority(owner.sessionId, 'shared', turn)
          : assistantMemoryAuthority({ kind: 'conversation', ...owner }, turn)
      const service = application.get('MemoryService')
      guards.push(service.open(authority))
      if ('sessionId' in owner) guards.push(service.open(agentMemoryAuthority(owner.sessionId, 'private', turn)))
      const read = async () => {
        for (const guard of guards) await guard.assertRuntimeSafe()
        const revisions = (await Promise.all(guards.map((guard) => guard.revisions()))).flat()
        authority.assertAuthorized()
        result = application
          .get('DbService')
          .getDb()
          .transaction(() => search(owner, query.slice(0, 512), target))
        if (result.items.length && revisions.length) {
          const { corrections, truncated } = memoryRecallCorrections(revisions, true)
          result.corrections = corrections
          result.truncated ||= truncated
        }
      }
      await guards.reduceRight<() => Promise<void>>((next, guard) => () => guard.inspectHistory(next), read)()
    }
  } catch {
    logger.debug('Conversation recall is unavailable for this request')
  } finally {
    for (const guard of guards) guard.dispose()
  }
  return memoryRecallReference(result)
}
