import * as z from 'zod'

/**
 * Shared Zod schemas and TypeScript contracts for MCP background tasks (`io.modelcontextprotocol/tasks`, SEP-2663).
 */
export const McpTaskStatusSchema = z.enum(['working', 'input_required', 'completed', 'failed', 'cancelled'])
export type McpTaskStatus = z.infer<typeof McpTaskStatusSchema>

export const McpTaskSummarySchema = z.object({
  id: z.string(),
  serverId: z.string(),
  serverName: z.string(),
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
})
export type McpTaskSummary = z.infer<typeof McpTaskSummarySchema>

export const McpTaskDetailSchema = McpTaskSummarySchema.extend({
  pendingInputRequests: z.record(z.string(), z.unknown()).nullable(),
  result: z.unknown().nullable(),
  errorText: z.string().nullable()
})
export type McpTaskDetail = z.infer<typeof McpTaskDetailSchema>
