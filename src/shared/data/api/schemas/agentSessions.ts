/**
 * Agent session domain API Schema definitions.
 */

import * as z from 'zod'

import { PersistedAgentSessionContextUsageSchema } from '@shared/ai/agentSessionContextUsage'
import { AgentSessionImportMetadataSchema } from '@shared/data/types/conversationImport'
import { GroupIdSchema } from '@shared/data/types/group'
import { UniqueModelIdSchema } from '@shared/data/types/model'
import { TraceIdSchema } from '@shared/data/types/trace'

import { ConversationListSortBySchema, ConversationListSortLocaleSchema } from '../../types/conversationList'
import type { CursorPaginationResponse } from '../types'
import { type OrderEndpoints, OrderRequestSchema } from './_endpointHelpers'
import { AgentWorkspaceEnvironmentEntitySchema } from './agentWorkspaceEnvironments'
import {
  type AgentSessionWorkspaceSource,
  AgentSessionWorkspaceSourceSchema,
  AgentWorkspaceEntitySchema
} from './agentWorkspaces'

// ============================================================================
// Entity & DTOs (Rule C: derive DTOs via .pick())
// ============================================================================

/**
 * Session name validator. Empty is allowed for an untitled placeholder session,
 * and the length is capped at 255 — matching topic.name semantics
 * (`TopicNameEntitySchema`).
 */
export const SessionNameEntitySchema = z.string().max(255)

export const AgentSessionEntitySchema = z.strictObject({
  id: z.string(),
  agentId: z.string().nullable(),
  /** Optional custom group ID. */
  groupId: GroupIdSchema.nullable().optional(),
  /** Per-session model override; null/missing follows the parent agent's model. */
  model: UniqueModelIdSchema.nullable().optional(),
  /** May be empty for an untitled placeholder session, matching topic.name semantics. */
  name: SessionNameEntitySchema,
  isNameManuallyEdited: z.boolean(),
  description: z.string().optional(),
  /** List-only classification. `scheduled` means linked to tasks but bound by none, and takes precedence over a channel association. */
  linkedSource: z.enum(['scheduled', 'channel']).optional(),
  importMetadata: AgentSessionImportMetadataSchema.nullable().optional(),
  workspaceId: z.string(),
  workspace: AgentWorkspaceEntitySchema,
  environmentId: z.string().nullable().optional(),
  environment: AgentWorkspaceEnvironmentEntitySchema.nullable().optional(),
  /** Last confirmed harness context-usage snapshot (included on `GET /agent-sessions/:sessionId`). */
  contextUsage: PersistedAgentSessionContextUsageSchema.nullable().optional(),
  /** Container-level OTel trace id — one trace tree per session. */
  traceId: TraceIdSchema.optional(),
  orderKey: z.string(),
  /** Last real conversation activity timestamp. */
  lastActivityAt: z.iso.datetime(),
  /** Explicit user completion timestamp; null/missing means the session is active. */
  completedAt: z.iso.datetime().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Read-only soft-delete timestamp, present only for trashed sessions. */
  deletedAt: z.string().optional()
})
export type AgentSessionEntity = z.infer<typeof AgentSessionEntitySchema>

/**
 * Canonical working directory for an Agent Session: the bound plugin-provisioned
 * environment path when present, otherwise the logical workspace path.
 */
export function getSessionWorkingDirectory(session: Pick<AgentSessionEntity, 'workspace' | 'environment'>): string {
  return session.environment?.path ?? session.workspace.path
}

// Create requires a real `agentId` — orphans only happen via cascade, never on insert.
export const CreateAgentSessionSchema = z.strictObject({
  agentId: z.string().min(1),
  name: SessionNameEntitySchema,
  description: z.string().optional(),
  model: UniqueModelIdSchema.nullable().optional(),
  workspace: AgentSessionWorkspaceSourceSchema
})
export type CreateAgentSessionDto = z.infer<typeof CreateAgentSessionSchema>

export const UpdateAgentSessionSchema = z.strictObject({
  name: SessionNameEntitySchema.optional(),
  isNameManuallyEdited: z.boolean().optional(),
  description: z.string().optional(),
  groupId: GroupIdSchema.nullable().optional(),
  model: UniqueModelIdSchema.nullable().optional(),
  completed: z.boolean().optional()
})

export type UpdateAgentSessionDto = z.infer<typeof UpdateAgentSessionSchema>

export const ModelSwitchHandoffSchema = z.strictObject({
  updateAgentDefault: z.strictObject({ agentId: z.string().min(1) }).optional(),
  previousModel: UniqueModelIdSchema,
  nextModel: UniqueModelIdSchema,
  sourceHead: z.string().min(1),
  sourceVersion: z.string().min(1),
  text: z
    .string()
    .min(1)
    .max(100_000)
    .refine((text) => text.trim().length > 0)
})
export type ModelSwitchHandoff = z.infer<typeof ModelSwitchHandoffSchema>
export type ModelSwitchHandoffDraft = Omit<ModelSwitchHandoff, 'nextModel' | 'updateAgentDefault'>

/** Atomically update a session's custom group and global order. */
export const MoveAgentSessionSchema = z.strictObject({
  groupId: GroupIdSchema.nullable().optional(),
  order: OrderRequestSchema
})
export type MoveAgentSessionDto = z.infer<typeof MoveAgentSessionSchema>

/** Workspace replacement is an IPC command limited to empty conversations. */
export const SetAgentSessionWorkspaceSchema = AgentSessionWorkspaceSourceSchema
export type SetAgentSessionWorkspaceDto = AgentSessionWorkspaceSource

/** Query for `GET /agent-sessions` (cursor pagination + optional agent filter). */
export const ListAgentSessionsQuerySchema = z.strictObject({
  sortBy: ConversationListSortBySchema.optional(),
  sortLocale: ConversationListSortLocaleSchema.optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  ids: z.array(z.string().min(1)).min(1).max(200).optional(),
  agentId: z.string().optional(),
  workspaceId: z.string().min(1).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
  /** `true` lists only trashed sessions; omitted/false lists active sessions. */
  inTrash: z.boolean().optional()
})
export type ListAgentSessionsQueryParams = z.input<typeof ListAgentSessionsQuerySchema>
export type ListAgentSessionsQuery = z.output<typeof ListAgentSessionsQuerySchema>

/** Optional owner scope for `GET /agent-sessions/latest`; omitted means global latest. */
export const LatestAgentSessionQuerySchema = z.strictObject({
  agentId: z.string().min(1).optional()
})
export type LatestAgentSessionQuery = z.infer<typeof LatestAgentSessionQuerySchema>

/** Exact creation target for atomically reusing or creating an empty session. */
export const ReuseOrCreateAgentSessionSchema = z.strictObject({
  agentId: z.string().min(1),
  workspace: AgentSessionWorkspaceSourceSchema,
  excludeSessionId: z.string().min(1).optional()
})
export type ReuseOrCreateAgentSessionDto = z.infer<typeof ReuseOrCreateAgentSessionSchema>

export interface DeleteAgentSessionsResult {
  deletedIds: string[]
}

/** Response for `GET /agent-sessions/latest` — the most-recently-active session in the requested scope, or `null`. */
export interface LatestAgentSessionResponse {
  session: AgentSessionEntity | null
}

/** The reusable empty session selected or created for the exact target. */
export interface ReusableAgentSessionPlaceholdersResponse {
  session: AgentSessionEntity
  created: boolean
  deletedDuplicateSessionIds: string[]
}

// ============================================================================
// API Schema definitions
// ============================================================================

export type AgentSessionSchemas = {
  '/agent-sessions': {
    GET: {
      query?: ListAgentSessionsQueryParams
      response: CursorPaginationResponse<AgentSessionEntity>
    }
    POST: {
      body: CreateAgentSessionDto
      response: AgentSessionEntity
    }
  }

  /**
   * Most-recently-active session, globally or within one owner scope.
   *
   * First-entry restore reads this to resume the last-touched session. Declared
   * before `/agent-sessions/:sessionId` and matched exactly by the server router,
   * so `latest` is never mistaken for a session id. Proves global latest via
   * `lastActivityAt DESC LIMIT 1`, unlike the `orderKey`-paged `/agent-sessions` first
   * page. `agentId=unlinked` covers sessions without a live agent.
   */
  '/agent-sessions/latest': {
    GET: {
      query?: LatestAgentSessionQuery
      response: LatestAgentSessionResponse
    }
  }

  '/agent-sessions/:sessionId': {
    GET: {
      params: { sessionId: string }
      response: AgentSessionEntity
    }
    PATCH: {
      params: { sessionId: string }
      body: UpdateAgentSessionDto
      response: AgentSessionEntity
    }
  }

  '/agent-sessions/:sessionId/model-switch': {
    POST: {
      params: { sessionId: string }
      body: ModelSwitchHandoff
      response: AgentSessionEntity
    }
  }

  /** Atomically move a session to another custom group and order position. */
  '/agent-sessions/:sessionId/move': {
    POST: {
      params: { sessionId: string }
      body: MoveAgentSessionDto
      response: AgentSessionEntity
    }
  }
} & OrderEndpoints<'/agent-sessions'>
