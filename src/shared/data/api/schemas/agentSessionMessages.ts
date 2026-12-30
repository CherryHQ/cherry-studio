/**
 * Agent session message domain API Schema definitions.
 */

import * as z from 'zod'

import type { PersistedAgentSessionContextUsage } from '@shared/ai/agentSessionContextUsage'
import type { AgentSessionCostSnapshot } from '@shared/ai/agentSessionCost'
import type { AgentSessionDeliveryReadSnapshot } from '@shared/ai/agentSessionDelivery'
import { AgentSessionDeliverySchema } from '@shared/ai/agentSessionDelivery'
import { agentSessionEditFailureReasons } from '@shared/ai/agentSessionEdit'
import { AGENT_SESSION_FORK_FAILURE_REASONS } from '@shared/ai/agentSessionFork'
import type { AgentSessionStats } from '@shared/ai/agentSessionStats'
import { MessageProvenanceSchema } from '@shared/data/types/conversationImport'
import {
  type CherryUIMessage,
  ContentMessageRoleSchema,
  MessageDataSchema,
  MessageSnapshotSchema,
  MessageStatsSchema,
  MessageStatusSchema
} from '@shared/data/types/message'

import type { CursorPaginationResponse } from '../types'

/** Cursor-paginated query for `/agent-sessions/:sessionId/messages`. Walks history
 *  newest-first; an absent `cursor` returns the most recent page unless
 *  `messageId` anchors the first page at a known message, then each
 *  `nextCursor` walks one page older. Limit caps at 200 — the renderer
 *  expands a seam through a referenced Run, so a returned page may exceed that window. The renderer
 *  flattens with `useInfiniteFlatItems` and the virtualizer scrolls older
 *  pages in on demand, so per-page size never has to cover a whole session.
 *  If `messageId` cannot be resolved inside the session, the endpoint falls
 *  back to the newest page. */
export const AGENT_SESSION_MESSAGES_MAX_LIMIT = 200
export const AGENT_SESSION_MESSAGES_DEFAULT_LIMIT = 50

export const AgentSessionMessagesListQuerySchema = z.strictObject({
  cursor: z.string().optional(),
  messageId: z.string().min(1).optional(),
  limit: z.coerce.number().int().positive().max(AGENT_SESSION_MESSAGES_MAX_LIMIT).optional(),
  deferToolOutputs: z.boolean().optional()
})
export type AgentSessionMessagesListQuery = z.infer<typeof AgentSessionMessagesListQuerySchema>
export const AgentSessionMessageReadQuerySchema = AgentSessionMessagesListQuerySchema.pick({ deferToolOutputs: true })
export type AgentSessionMessageReadQuery = z.infer<typeof AgentSessionMessageReadQuerySchema>

// ============================================================================
// Entity & DTOs (Rule C: derive DTOs via .pick())
// ============================================================================

const AgentSessionMessageBaseSchema = z.strictObject({
  role: ContentMessageRoleSchema,
  data: MessageDataSchema,
  status: MessageStatusSchema,
  modelId: z.string().nullable(),
  messageSnapshot: MessageSnapshotSchema.nullable(),
  stats: MessageStatsSchema.nullable(),
  /** Trusted Main-authored cross-session delivery context; renderer writes cannot set it. */
  delivery: AgentSessionDeliverySchema.nullable().optional()
})

const AgentSessionHistoryActionsSchema = z.strictObject({
  /** Main permits the action with null; otherwise the value explains why it is unavailable. */
  fork: z.enum(AGENT_SESSION_FORK_FAILURE_REASONS).nullable(),
  edit: z.enum(agentSessionEditFailureReasons).nullable()
})
export type AgentSessionHistoryActions = z.infer<typeof AgentSessionHistoryActionsSchema>

export const AgentSessionMessageEntitySchema = AgentSessionMessageBaseSchema.extend({
  /** Message ID (UUIDv7) */
  id: z.string(),
  /** Session ID this message belongs to */
  sessionId: z.string(),
  partIds: z.array(z.string()).optional(),
  partPositions: z.array(z.number().int().nullable()).optional(),
  pos: z.number().int().nullable().optional(),
  replyId: z.string().nullable().optional(),
  siblings: z.array(z.string()).optional(),
  historyActions: AgentSessionHistoryActionsSchema.optional(),
  provenance: MessageProvenanceSchema.nullable().optional(),
  searchableText: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime()
})
export type AgentSessionMessageEntity = z.infer<typeof AgentSessionMessageEntitySchema>

export const CreateAgentSessionMessageSchema = AgentSessionMessageBaseSchema.pick({
  modelId: true,
  messageSnapshot: true
})
  .partial()
  .extend({
    id: z.string().optional(),
    role: ContentMessageRoleSchema,
    data: MessageDataSchema,
    status: MessageStatusSchema.optional()
  })
export type CreateAgentSessionMessageDto = z.infer<typeof CreateAgentSessionMessageSchema>

export const CreateAgentSessionMessagesSchema = z.strictObject({
  sessionId: z.string(),
  messages: z.array(CreateAgentSessionMessageSchema)
})
export type CreateAgentSessionMessagesDto = z.infer<typeof CreateAgentSessionMessagesSchema>

export const UpdateAgentSessionMessageSchema = AgentSessionMessageBaseSchema.pick({ data: true })
export type UpdateAgentSessionMessageDto = z.infer<typeof UpdateAgentSessionMessageSchema>

// ============================================================================
// API Schema definitions
// ============================================================================

export const SelectAgentSessionBranchSchema = z.strictObject({ messageId: z.string().min(1) })

export type AgentSessionMessageSchemas = {
  '/agent-sessions/:sessionId/children/:toolCallId/history': {
    GET: {
      params: { sessionId: string; toolCallId: string }
      query: { before: string; cursor?: string; limit?: number }
      response: CursorPaginationResponse<CherryUIMessage>
    }
  }
  '/agent-sessions/:sessionId/children/:toolCallId/context-usage': {
    GET: {
      params: { sessionId: string; toolCallId: string }
      response: PersistedAgentSessionContextUsage | null
    }
  }
  '/agent-sessions/:sessionId/cost': {
    GET: {
      params: { sessionId: string }
      response: AgentSessionCostSnapshot | null
    }
  }
  '/agent-sessions/:sessionId/context-usage': {
    GET: {
      params: { sessionId: string }
      response: PersistedAgentSessionContextUsage | null
    }
  }
  '/agent-sessions/:sessionId/stats': {
    GET: {
      params: { sessionId: string }
      response: AgentSessionStats
    }
  }

  '/agent-sessions/:sessionId/branch': {
    PUT: {
      params: { sessionId: string }
      body: z.infer<typeof SelectAgentSessionBranchSchema>
      response: void
    }
  }
  '/agent-sessions/:sessionId/messages': {
    GET: {
      params: { sessionId: string }
      query?: AgentSessionMessagesListQuery
      response: CursorPaginationResponse<z.infer<typeof AgentSessionMessageEntitySchema>>
    }
  }

  '/agent-sessions/:sessionId/messages/:messageId': {
    GET: {
      params: { sessionId: string; messageId: string }
      query?: AgentSessionMessageReadQuery
      response: AgentSessionMessageEntity
    }
    PATCH: {
      params: { sessionId: string; messageId: string }
      body: UpdateAgentSessionMessageDto
      response: AgentSessionMessageEntity
    }
    DELETE: {
      params: { sessionId: string; messageId: string }
      response: void
    }
  }

  /**
   * Focused delivery projection for `session_send` sender cards.
   *
   * Returns the live delivery attempt for an original receipt without
   * hydrating message parts. Follows `retriedAsRequestId` so a target-side
   * retry un-stales the sender card. `null` is an explicit miss (deleted
   * row: stop polling, keep frozen accept-time presentation).
   */
  '/agent-sessions/:sessionId/deliveries/:requestId': {
    GET: {
      params: { sessionId: string; requestId: string }
      response: AgentSessionDeliveryReadSnapshot | null
    }
  }
}
