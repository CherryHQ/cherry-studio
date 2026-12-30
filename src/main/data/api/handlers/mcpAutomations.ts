/**
 * MCP Automation Read API Handlers
 *
 * DataApi is read-only for persisted MCP tasks and MCP event subscriptions.
 * Commands (cancel, respond, pause/resume/delete, kill_all, catalog discovery)
 * live on McpTaskService / McpEventSubscriptionService via IpcApi.
 */

import { mcpAutomationReadService } from '@data/services/McpAutomationReadService'
import {
  GetMcpTaskQuerySchema,
  ListMcpEventSubscriptionsQuerySchema,
  ListMcpTasksQuerySchema,
  type McpAutomationSchemas
} from '@shared/data/api/schemas/mcpAutomations'
import type { HandlersFor } from '@shared/data/api/types'

export const mcpAutomationHandlers: HandlersFor<McpAutomationSchemas> = {
  '/mcp-tasks': {
    GET: async ({ query }) => {
      const parsed = ListMcpTasksQuerySchema.parse(query ?? {})
      return mcpAutomationReadService.listTasks(parsed)
    }
  },

  '/mcp-tasks/:id': {
    GET: async ({ params, query }) => {
      return mcpAutomationReadService.getTask(params.id, GetMcpTaskQuerySchema.parse(query ?? {}))
    }
  },

  '/mcp-event-subscriptions': {
    GET: async ({ query }) => {
      const parsed = ListMcpEventSubscriptionsQuerySchema.parse(query ?? {})
      return mcpAutomationReadService.listEventSubscriptions(parsed)
    }
  }
}
