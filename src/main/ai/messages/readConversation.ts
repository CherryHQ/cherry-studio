import * as z from 'zod'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { temporaryChatService } from '@data/services/TemporaryChatService'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import { AgentSessionMessagesListQuerySchema } from '@shared/data/api/schemas/agentSessionMessages'

export type ConversationSource = 'agent' | 'temporary'

export class ConversationReadError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'AMBIGUOUS' | 'INVALID_PARAMS',
    message: string
  ) {
    super(message)
    this.name = 'ConversationReadError'
  }
}

const conversationQuerySchema = z.strictObject({
  sessionId: z.string().min(1),
  cursor: z.string().optional(),
  limit: z.number().int().positive().optional(),
  messageId: z.string().min(1).optional()
})

export type ReadConversationInput = z.infer<typeof conversationQuerySchema>
export type ReadConversationResult = ReturnType<typeof readConversation>

type ConversationCandidate = {
  source: ConversationSource
  sessionId: string
  sessionName?: string
}

function assertValidQuery(input: ReadConversationInput): void {
  const common = conversationQuerySchema.safeParse(input)
  if (!common.success)
    throw new ConversationReadError('INVALID_PARAMS', common.error.issues[0]?.message ?? 'Invalid query')
  if (input.messageId && (input.cursor || input.limit !== undefined)) {
    throw new ConversationReadError('INVALID_PARAMS', "'message_id' cannot be combined with list query parameters")
  }
}

function readableSessionName(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('name' in value)) return undefined
  const name = (value as { name?: unknown }).name
  if (typeof name !== 'string') return undefined
  const trimmed = name.trim()
  return trimmed || undefined
}

function tryCandidate(
  read: () => unknown,
  source: ConversationSource,
  sessionId: string
): ConversationCandidate | null {
  try {
    const sessionName = readableSessionName(read())
    return { source, sessionId, ...(sessionName ? { sessionName } : {}) }
  } catch (error) {
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) return null
    throw error
  }
}

function identifyConversation(sessionId: string): ConversationCandidate {
  const candidates = [
    tryCandidate(() => agentSessionService.getById(sessionId), 'agent', sessionId),
    temporaryChatService.hasTopic(sessionId) ? { source: 'temporary' as const, sessionId } : null
  ].filter((candidate): candidate is ConversationCandidate => candidate !== null)

  if (candidates.length === 0) {
    throw new ConversationReadError('NOT_FOUND', `Conversation not found: ${sessionId}`)
  }
  if (candidates.length > 1) {
    throw new ConversationReadError(
      'AMBIGUOUS',
      `Conversation id is ambiguous: ${sessionId} matches ${candidates.map((candidate) => candidate.source).join(', ')}`
    )
  }
  return candidates[0]
}

function assertSourceQuery(source: ConversationSource, input: ReadConversationInput): void {
  if (source === 'agent') {
    const result = AgentSessionMessagesListQuerySchema.safeParse({ cursor: input.cursor, limit: input.limit })
    if (!result.success && !input.messageId) {
      throw new ConversationReadError('INVALID_PARAMS', result.error.issues[0]?.message ?? 'Invalid Agent query')
    }
    return
  }
  if (input.cursor !== undefined || input.limit !== undefined || input.messageId !== undefined) {
    throw new ConversationReadError('INVALID_PARAMS', 'Temporary conversations do not support query parameters')
  }
}

function readExactMessage(candidate: ConversationCandidate, messageId: string): AgentSessionMessageEntity {
  return agentSessionMessageService.getSessionMessage(candidate.sessionId, messageId)
}

export function readConversation(input: ReadConversationInput) {
  assertValidQuery(input)
  const candidate = identifyConversation(input.sessionId)
  assertSourceQuery(candidate.source, input)

  if (input.messageId) {
    if (candidate.source !== 'agent') {
      throw new ConversationReadError('INVALID_PARAMS', 'Temporary conversations do not support exact message reads')
    }
    const message = readExactMessage(candidate, input.messageId)
    return {
      source: candidate.source,
      sessionId: candidate.sessionId,
      sessionName: candidate.sessionName ?? '',
      message
    }
  }

  return readConversationPage(candidate, input)
}

function readConversationPage(candidate: ConversationCandidate, input: ReadConversationInput) {
  if (candidate.source === 'agent') {
    const result = agentSessionMessageService.listSessionMessages(candidate.sessionId, {
      cursor: input.cursor,
      limit: input.limit
    })
    return {
      source: 'agent' as const,
      sessionId: candidate.sessionId,
      sessionName: candidate.sessionName ?? '',
      messages: result.items,
      nextCursor: result.nextCursor
    }
  }
  return {
    source: 'temporary' as const,
    sessionId: candidate.sessionId,
    sessionName: candidate.sessionName ?? '',
    messages: temporaryChatService.listMessages(candidate.sessionId)
  }
}
