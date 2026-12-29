import { TaskStatusSchema } from '@modelcontextprotocol/core/ext/tasks'
import * as z from 'zod'

import type * as Protocol from '@cherrystudio/protocol/domain/mcp'

import { McpServerOriginSchema } from './mcp'

export type { McpTaskStatus, McpTaskSummary, McpTaskDetail } from '@cherrystudio/protocol/domain/mcp'

/**
 * Shared Zod schemas and TypeScript contracts for MCP background tasks (`io.modelcontextprotocol/tasks`, SEP-2663).
 */
export const McpTaskStatusSchema = TaskStatusSchema satisfies z.ZodType<Protocol.McpTaskStatus>

export const McpTaskSummarySchema = z.object({
  id: z.string(),
  ...McpServerOriginSchema.shape,
  remoteTaskId: z.string(),
  toolName: z.string(),
  agentId: z.string().nullable(),
  sessionId: z.string().nullable(),
  topicId: z.string().nullable(),
  status: McpTaskStatusSchema,
  statusMessage: z.string().nullable(),
  pollIntervalMs: z.number().int().nullable(),
  ttlMs: z.number().int().nullable(),
  expiresAt: z.number().int().nullable(),
  detached: z.boolean(),
  questionDigest: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
}) satisfies z.ZodType<Protocol.McpTaskSummary>

export const McpTaskDetailSchema = McpTaskSummarySchema.extend({
  pendingInputRequests: z.record(z.string(), z.unknown()).nullable(),
  result: z.unknown().nullable(),
  errorText: z.string().nullable()
}) satisfies z.ZodType<Protocol.McpTaskDetail>
