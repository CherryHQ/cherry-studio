import * as z from 'zod'

import { McpEventSubscriptionStatusSchema, type McpEventSubscriptionSummary } from '../../../types/mcpEvents'
import { type McpTaskDetail, McpTaskStatusSchema, type McpTaskSummary } from '../../../types/mcpTasks'

const QueryBooleanSchema = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((value) => (typeof value === 'boolean' ? value : value === 'true'))

export const ListMcpTasksQuerySchema = z.strictObject({
  sessionId: z.string().optional(),
  topicId: z.string().optional(),
  status: McpTaskStatusSchema.optional(),
  includeTerminal: QueryBooleanSchema.optional()
})
export type ListMcpTasksQuery = z.input<typeof ListMcpTasksQuerySchema>

export const GetMcpTaskQuerySchema = ListMcpTasksQuerySchema.pick({ sessionId: true })

export const ListMcpEventSubscriptionsQuerySchema = z.strictObject({
  agentId: z.string().optional(),
  sessionId: z.string().optional(),
  status: McpEventSubscriptionStatusSchema.optional()
})
export type ListMcpEventSubscriptionsQuery = z.input<typeof ListMcpEventSubscriptionsQuerySchema>

export type McpAutomationSchemas = {
  '/mcp-tasks': {
    GET: {
      query?: ListMcpTasksQuery
      response: McpTaskSummary[]
    }
  }
  '/mcp-tasks/:id': {
    GET: {
      params: { id: string }
      query?: z.input<typeof GetMcpTaskQuerySchema>
      response: McpTaskDetail | null
    }
  }
  '/mcp-event-subscriptions': {
    GET: {
      query?: ListMcpEventSubscriptionsQuery
      response: McpEventSubscriptionSummary[]
    }
  }
}
