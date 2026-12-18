/**
 * Agents domain API Handlers
 *
 * Thin routing layer between the DataApi transport and the existing agent
 * service singletons. Each handler validates required inputs and delegates
 * to the appropriate service method.
 */

import { agentService } from '@data/services/AgentService'
import { agentTaskService as taskService } from '@data/services/AgentTaskService'
import { DataApiErrorFactory, toDataApiError } from '@shared/data/api/errors'
import { OrderBatchRequestSchema, OrderRequestSchema } from '@shared/data/api/schemas/_endpointHelpers'
import {
  type AgentSchemas,
  ListAgentsQuerySchema,
  ListAgentTaskRunsQuerySchema,
  type ListQuery,
  ListQuerySchema,
  ListTasksQuerySchema,
  UpdateAgentSchema
} from '@shared/data/api/schemas/agents'
import type { HandlersFor } from '@shared/data/api/types'

function paginationFromQuery(query: ListQuery) {
  const page = query.page ?? 1
  const limit = query.limit ?? 50
  const offset = (page - 1) * limit
  return { page, limit, offset }
}

function parseListQuery(query: unknown): ListQuery {
  const parsed = ListQuerySchema.safeParse(query ?? {})
  if (!parsed.success) throw toDataApiError(parsed.error)
  return parsed.data
}

export const agentHandlers: HandlersFor<AgentSchemas> = {
  '/agent-tasks': {
    GET: async ({ query }) => {
      const parsed = ListTasksQuerySchema.safeParse(query ?? {})
      if (!parsed.success) throw toDataApiError(parsed.error)
      const { page, limit, offset } = paginationFromQuery(parsed.data)
      const { tasks, total } = taskService.listAllTasks({
        limit,
        offset,
        ...('status' in parsed.data ? { status: parsed.data.status } : {}),
        ...('sortBy' in parsed.data ? { sortBy: parsed.data.sortBy } : {})
      })
      return { items: tasks, total, page }
    }
  },

  '/agent-task-runs': {
    GET: async ({ query }) => {
      const parsed = ListAgentTaskRunsQuerySchema.safeParse(query ?? {})
      if (!parsed.success) throw toDataApiError(parsed.error)
      const { page, limit, offset } = paginationFromQuery(parsed.data)
      const { filter, taskId, includeRunId } = parsed.data
      const { runs, total } = taskService.listAllRuns({ filter, taskId, includeRunId, limit, offset })
      return { items: runs, total, page }
    }
  },

  '/agent-task-runs/attention': {
    GET: async () => taskService.getRunAttention()
  },

  '/agent-task-conversations': {
    GET: async () => taskService.listBoundTasks()
  },

  '/agent-task-runs/:runId/process': {
    GET: async ({ params }) => taskService.getRunProcess(params.runId)
  },

  '/agent-tasks/:taskId/related-conversations': {
    GET: async ({ params }) => ({ count: taskService.listRelatedConversationIds(params.taskId).length })
  },
  '/agent-tasks/:taskId': {
    GET: async ({ params }) => {
      const task = taskService.getTaskDetail(params.taskId)
      if (!task) throw DataApiErrorFactory.notFound('Task', params.taskId)
      return task
    }
  },

  '/agents': {
    GET: async ({ query }) => {
      const parsed = ListAgentsQuerySchema.safeParse(query ?? {})
      if (!parsed.success) throw toDataApiError(parsed.error)
      const { ids, builtinRole, inTrash, search, page, limit } = parsed.data
      const offset = (page - 1) * limit
      const { agents, total } = agentService.listAgents({ ids, builtinRole, limit, offset, search, inTrash })
      return { items: agents, total, page }
    }
  },

  '/agents/:agentId/stats': {
    GET: async ({ params }) => {
      const stats = agentService.getStats(params.agentId)
      if (!stats) throw DataApiErrorFactory.notFound('Agent', params.agentId)
      return stats
    }
  },

  '/agents/:agentId': {
    GET: async ({ params }) => {
      const agent = agentService.getAgent(params.agentId)
      if (!agent) throw DataApiErrorFactory.notFound('Agent', params.agentId)
      return agent
    },

    PATCH: async ({ params, body }) => {
      const parsed = UpdateAgentSchema.safeParse(body)
      if (!parsed.success) throw toDataApiError(parsed.error)
      const agent = agentService.updateAgent(params.agentId, parsed.data)
      if (!agent) throw DataApiErrorFactory.notFound('Agent', params.agentId)
      return agent
    }
  },

  // Task reads only — task mutations are mixed-effect commands (schedule row +
  // subscriptions + timer) and live on IpcApi `ai.agent.task.*` (AgentJobsService).
  '/agents/:agentId/tasks': {
    GET: async ({ params, query }) => {
      const { page, limit, offset } = paginationFromQuery(parseListQuery(query))
      const { tasks, total, activeTotal } = taskService.listTasks(params.agentId, { limit, offset })
      return { items: tasks, total, activeTotal, page }
    }
  },

  '/agents/:agentId/tasks/:taskId': {
    GET: async ({ params }) => {
      const task = taskService.getTask(params.agentId, params.taskId)
      if (!task) throw DataApiErrorFactory.notFound('Task', params.taskId)
      return task
    }
  },

  '/agents/:agentId/tasks/:taskId/logs': {
    GET: async ({ params, query }) => {
      const task = taskService.getTask(params.agentId, params.taskId)
      if (!task) throw DataApiErrorFactory.notFound('Task', params.taskId)
      const { page, limit, offset } = paginationFromQuery(parseListQuery(query))
      const { logs, total } = taskService.getTaskLogs(params.taskId, { limit, offset })
      return { items: logs, total, page }
    }
  },

  '/agents/:id/order': {
    PATCH: async ({ params, body }) => {
      const parsed = OrderRequestSchema.parse(body)
      agentService.reorder(params.id, parsed)
      return undefined
    }
  },

  '/agents/order:batch': {
    PATCH: async ({ body }) => {
      const parsed = OrderBatchRequestSchema.parse(body)
      agentService.reorderBatch(parsed.moves)
      return undefined
    }
  }
}
