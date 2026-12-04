import { and, eq } from 'drizzle-orm'

import { application } from '@application'
import {
  automaticWindow,
  extractContextCandidates as extractCandidates,
  type ConversationMessage
} from '@cherrystudio/memory'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import {
  type AgentSessionMessageRecord,
  attachAgentSessionMessagePartsTx
} from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { topicService } from '@data/services/TopicService'
import type { MemoryExtractionRange } from '@shared/types/memory'

import { agentMemoryAuthority, assistantMemoryAuthority } from './memoryAuthority'
import { DreamingError, resolveDreamingModel } from './memoryDreamingModel'
import { memoryHash } from './memoryFiles'

export type ExtractionInput =
  | { kind: 'assistant'; topicId: string; responseId: string }
  | { kind: 'agent'; sessionId: string; userMessageId: string; responseId: string }

export class InvalidExtractionSource extends DreamingError {
  constructor() {
    super('unavailable')
  }
}

type SourceRow = typeof messageTable.$inferSelect | AgentSessionMessageRecord

function readAgentSourceRow(db: DbOrTx, sessionId: string, id: string): AgentSessionMessageRecord | undefined {
  const row = db
    .select()
    .from(agentSessionMessageTable)
    .where(and(eq(agentSessionMessageTable.sessionId, sessionId), eq(agentSessionMessageTable.id, id)))
    .get()
  return row && attachAgentSessionMessagePartsTx(db, [row])[0]
}

function turnHash(user: SourceRow, response: SourceRow, entityKey: string): string {
  return memoryHash(Buffer.from(JSON.stringify({ user, response, entityKey })))
}

/** Resolve identities from persisted owners before reading any message body. */
export function readExtractionSource(input: ExtractionInput, allowOversized = false) {
  const db = application.get('DbService').getDb()
  const turn = { assertActive: (): undefined => undefined, isHeadless: () => false }
  let entityKey: string
  let user: SourceRow | undefined
  let response: typeof user
  let authority: ReturnType<typeof assistantMemoryAuthority>
  if (input.kind === 'assistant') {
    const topic = topicService.getById(input.topicId)
    if (!topic.assistantId) throw new InvalidExtractionSource()
    authority = assistantMemoryAuthority(
      { kind: 'conversation', topicId: topic.id, assistantId: topic.assistantId },
      turn
    )
    entityKey = `assistant/${topic.assistantId}`
    response = db.select().from(messageTable).where(eq(messageTable.id, input.responseId)).get()
    if (
      !response ||
      response.topicId !== topic.id ||
      response.deletedAt ||
      !response.parentId ||
      response.messageSnapshot?.id !== topic.assistantId
    )
      throw new InvalidExtractionSource()
    user = db.select().from(messageTable).where(eq(messageTable.id, response.parentId)).get()
    if (!user || user.topicId !== topic.id || user.deletedAt) throw new InvalidExtractionSource()
  } else {
    const session = agentSessionService.getConversationById(input.sessionId)
    authority = agentMemoryAuthority(session.id, 'shared', turn)
    entityKey = `agent/${session.agentId}`
    response = readAgentSourceRow(db, session.id, input.responseId)
    user = readAgentSourceRow(db, session.id, input.userMessageId)
    if (
      !user ||
      !response ||
      user.sessionId !== session.id ||
      response.sessionId !== session.id ||
      !agentSessionMessageService.inputsForReply(session.id, response.id).includes(user.id) ||
      user.delivery ||
      response.messageSnapshot?.id !== session.agentId
    )
      throw new InvalidExtractionSource()
    if (response.parentId !== user.id && !extractionBranch(input, user.id).has(user.id))
      throw new InvalidExtractionSource()
  }
  if (
    user.role !== 'user' ||
    user.status !== 'success' ||
    response.role !== 'assistant' ||
    response.status !== 'success'
  )
    throw new InvalidExtractionSource()
  const text = (user.data.parts ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  if (!text.trim()) throw new InvalidExtractionSource()
  if (!allowOversized && Buffer.byteLength(text, 'utf8') > 8000) throw new DreamingError('budget')
  return {
    input,
    authority,
    entityKey,
    key: `memory:extraction:${input.kind}/${input.kind === 'assistant' ? input.topicId : input.sessionId}`,
    messageId: user.id,
    createdAt: user.createdAt,
    hash: turnHash(user, response, entityKey),
    inputHash: memoryHash(Buffer.from(JSON.stringify(user.data.parts ?? []))),
    text
  }
}

export type ExtractionSource = ReturnType<typeof readExtractionSource>
export type ExtractionTicket = Omit<ExtractionSource, 'text' | 'authority' | 'inputHash'> & { inputHash?: string }

export function extractionBranch(input: ExtractionInput, until?: string, requireResponse = true): Set<string> {
  const db = application.get('DbService').getDb()
  const owner =
    input.kind === 'assistant'
      ? db.select().from(topicTable).where(eq(topicTable.id, input.topicId)).get()
      : db.select().from(agentSessionTable).where(eq(agentSessionTable.id, input.sessionId)).get()
  if (!owner || owner.deletedAt) throw new InvalidExtractionSource()
  let id: string | null = owner.activeNodeId ?? input.responseId
  const ids = new Set<string>()
  while (id) {
    if (ids.has(id)) throw new DreamingError('conflict')
    ids.add(id)
    const row =
      input.kind === 'assistant'
        ? db.select().from(messageTable).where(eq(messageTable.id, id)).get()
        : db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, id)).get()
    if (!row || ('deletedAt' in row && row.deletedAt)) {
      ids.delete(id)
      break
    }
    if (
      input.kind === 'assistant'
        ? !('topicId' in row) || row.topicId !== input.topicId
        : !('sessionId' in row) || row.sessionId !== input.sessionId
    )
      throw new InvalidExtractionSource()
    if (id === until) break
    id = row.parentId
  }
  if (requireResponse && !ids.has(input.responseId)) throw new InvalidExtractionSource()
  return ids
}

/** Explicit, bounded ancestor range. Never search siblings or infer a branch by timestamps. */
export function readExtractionRange(
  range: MemoryExtractionRange,
  boundary: number,
  recent = false,
  excludedThrough?: { createdAt: number; messageIds: readonly string[] },
  admissions?: ReadonlyMap<string, ExtractionTicket>
) {
  const source = readExtractionSource(range.source)
  const db = application.get('DbService').getDb()
  const messages: {
    id: string
    role: 'user' | 'assistant'
    text: string
    version: string
    createdAt: number
    parentId: string | null
    status: string
  }[] = []
  const contextGaps: { afterMessageId: string | null; beforeMessageId: string | null }[] = []
  let windowHash: string | undefined
  const rows = new Map<string, SourceRow>()
  const admissionsByUser = new Map([...(admissions?.values() ?? [])].map((ticket) => [ticket.messageId, ticket]))
  const seen = new Set<string>()
  let id: string | null = recent ? range.source.responseId : source.messageId
  let bytes = 0
  let leftContextIncomplete = false
  const result = () => {
    if (!messages.length) throw new DreamingError(recent ? 'budget' : 'unavailable')
    return {
      source,
      messages: messages.map(({ id, role, text, version, createdAt }) => ({ id, role, text, version, createdAt })),
      leftContextIncomplete,
      contextGaps,
      hash: memoryHash(
        Buffer.from(JSON.stringify({ source: source.hash, messages, leftContextIncomplete, contextGaps, windowHash }))
      )
    }
  }
  // Walk the real tree for membership, then place admitted Agent replies beside their inputs.
  const pairAgentReplies = () => {
    if (range.source.kind !== 'agent' || !admissions) return
    const replies = new Map(
      messages.filter((message) => message.role === 'assistant').map((message) => [message.id, message])
    )
    const paired = new Map<string, (typeof messages)[number]>()
    for (const user of messages) {
      const ticket = admissionsByUser.get(user.id)
      if (!ticket) continue
      const reply = replies.get(ticket.input.responseId)
      if (reply && ticket.hash === turnHash(rows.get(user.id)!, rows.get(reply.id)!, source.entityKey)) {
        paired.set(user.id, reply)
        replies.delete(reply.id)
      }
    }
    const ordered = messages.flatMap((message) => {
      if (message.role === 'assistant' && !replies.has(message.id)) return []
      const reply = paired.get(message.id)
      return reply ? [message, reply] : [message]
    })
    messages.splice(0, messages.length, ...ordered)
  }
  while (id && messages.length < (recent ? 16 : 64)) {
    source.authority.assertAuthorized()
    if (seen.has(id)) throw new DreamingError('conflict')
    seen.add(id)
    const row =
      range.source.kind === 'assistant'
        ? db.select().from(messageTable).where(eq(messageTable.id, id)).get()
        : readAgentSourceRow(db, range.source.sessionId, id)
    const admittedAt = row?.role === 'user' ? admissionsByUser.get(row.id)?.createdAt : undefined
    const sourceTime = admittedAt ?? row?.createdAt ?? 0
    if (
      recent &&
      row?.role === 'user' &&
      excludedThrough &&
      (sourceTime < excludedThrough.createdAt ||
        (sourceTime === excludedThrough.createdAt && excludedThrough.messageIds.includes(row.id)))
    ) {
      leftContextIncomplete = true
      id = null
      break
    }
    if (recent && row && (row.role === 'root' || sourceTime <= boundary)) {
      leftContextIncomplete = row.role !== 'root'
      id = null
      break
    }
    if (
      !row ||
      (!recent && row.status !== 'success') ||
      (row.role !== 'user' && row.role !== 'assistant') ||
      sourceTime <= boundary ||
      ('deletedAt' in row && row.deletedAt) ||
      ('delivery' in row && row.delivery) ||
      (row.role === 'assistant' && row.messageSnapshot?.id !== source.entityKey.split('/')[1]) ||
      (range.source.kind === 'assistant'
        ? !('topicId' in row) || row.topicId !== range.source.topicId
        : !('sessionId' in row) || row.sessionId !== range.source.sessionId)
    ) {
      if (!recent) throw new InvalidExtractionSource()
      leftContextIncomplete = true
      break
    }
    if (recent || admissions) rows.set(row.id, row)
    const text = row.data.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
    const size = Buffer.byteLength(text, 'utf8')
    bytes += size
    if (!recent && (bytes > 64_000 || size > 8000)) throw new DreamingError('budget')
    messages.unshift({
      id: row.id,
      role: row.role,
      text,
      version: memoryHash(Buffer.from(JSON.stringify(row))),
      createdAt: sourceTime,
      parentId: row.parentId,
      status: row.status
    })
    if (row.id === range.fromMessageId) {
      if (row.role !== 'user') throw new DreamingError('unavailable')
      pairAgentReplies()
      if (!recent && admissions) {
        for (let index = 0; index < messages.length; index += 2) {
          const user = messages[index]
          const reply = messages[index + 1]
          const responseId = reply?.id ?? range.source.responseId
          const ticket = admissions.get(responseId)
          const hash = reply ? turnHash(rows.get(user.id)!, rows.get(reply.id)!, source.entityKey) : source.hash
          if (
            user.role !== 'user' ||
            (reply &&
              (reply.role !== 'assistant' || (range.source.kind === 'assistant' && reply.parentId !== user.id))) ||
            ticket?.messageId !== user.id ||
            ticket.hash !== hash
          )
            throw new InvalidExtractionSource()
        }
      }
      return result()
    }
    id = row.parentId
  }
  if (recent) {
    leftContextIncomplete ||= id !== null
    windowHash = memoryHash(Buffer.from(JSON.stringify(messages)))
    pairAgentReplies()
    while (messages[0]?.role === 'assistant') messages.shift()
    const turns: (typeof messages)[] = []
    for (let index = 0; index < messages.length;) {
      const user = messages[index]
      const response = messages[index + 1]
      const paired =
        user.role === 'user' &&
        response?.role === 'assistant' &&
        (range.source.kind === 'agent'
          ? admissions?.get(response.id)?.messageId === user.id
          : response.parentId === user.id)
      const count = paired ? 2 : 1
      if (
        paired &&
        admissions?.get(response.id)?.hash === turnHash(rows.get(user.id)!, rows.get(response.id)!, source.entityKey) &&
        user.status === 'success' &&
        response.status === 'success'
      )
        turns.push([user, response])
      else
        contextGaps.push({
          afterMessageId: messages[index - 1]?.id ?? null,
          beforeMessageId: messages[index + count]?.id ?? null
        })
      index += count
    }
    const window = automaticWindow(turns.map(([user, reply]) => ({ user, reply })))
    messages.splice(0, messages.length, ...window.messages)
    leftContextIncomplete ||= window.leftContextIncomplete
    return result()
  }
  throw new DreamingError('budget')
}

type ExtractionRange = ReturnType<typeof readExtractionRange>
type ExistingMemory = { path: string; hash: string | null; content: string | null }[]

export { CONTEXT_EXTRACTION_INSTRUCTIONS, CANDIDATE_RECONCILIATION_INSTRUCTIONS } from '@cherrystudio/memory'

export async function extractContextCandidates(
  source: Pick<ExtractionRange, 'hash'> & {
    messages: (Omit<ConversationMessage, 'role'> & { role: string })[]
    leftContextIncomplete?: boolean
    contextGaps?: ExtractionRange['contextGaps']
  },
  existing: ExistingMemory,
  signal: AbortSignal,
  assertCurrent: () => undefined | Promise<undefined>,
  retryFiles?: readonly { path: string; before: string | null }[]
) {
  const { messages } = source
  if (
    !messages.every(
      (message): message is ConversationMessage => message.role === 'user' || message.role === 'assistant'
    )
  )
    throw new InvalidExtractionSource()
  const resolved = await resolveDreamingModel()
  let calls = 0
  try {
    return await extractCandidates(
      { ...source, messages, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      existing,
      signal,
      assertCurrent,
      {
        id: resolved.id,
        contextWindow: resolved.model.contextWindow!,
        maxInputTokens: resolved.model.maxInputTokens ?? undefined,
        maxOutputTokens: resolved.model.maxOutputTokens ?? undefined,
        countTokens: (text) => resolved.tokenizer.count(text),
        generate: ({ system, prompt, maxOutputTokens, signal }) =>
          application.get('AiService').generateText({
            uniqueModelId: resolved.id,
            resolvedModel: { provider: resolved.provider, model: resolved.model },
            conversation: { id: `memory-preview:${source.hash}:${calls++}` },
            system,
            prompt,
            disableTools: true,
            contextOwner: 'caller',
            callOverrides: { maxOutputTokens },
            requestOptions: { signal, maxRetries: 0 }
          })
      },
      retryFiles
    )
  } catch (error) {
    if (error instanceof Error && (error.message === 'budget' || error.message === 'output'))
      throw new DreamingError(error.message)
    throw error
  }
}
