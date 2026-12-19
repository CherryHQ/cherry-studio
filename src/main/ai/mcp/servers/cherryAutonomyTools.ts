import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import type { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import type { NotifyChannel } from '@main/ai/runtime/agentMcpServers'
import { registerSessionMcpTools } from '@main/services/plugins/builtin/sessionMcpTools'
import { MCP_TASK_CANCEL_TOOL_NAME, MCP_TASK_LIST_TOOL_NAME, MCP_TASK_STATUS_TOOL_NAME } from '@shared/ai/builtinTools'
import { type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import { McpTaskStatusSchema } from '@shared/types/mcpTasks'

import { assertCurrentSessionIdentity, readonlyEventTurnError } from './sessionIdentity'

/** Per-session agent context the autonomy tools act on behalf of. */
export interface AutonomyToolsContext {
  disabledTools?: readonly string[] | null
  /** Includes the session and channel restrictions from resolveAgentMcpToolExposure. */
  genUiEnabled?: boolean
  agentId: string
  /** Trusted current Session identity injected by the runtime; never accepted from tool args. */
  sessionId: string
  /** Trusted Pi Durable root context identity injected by the runtime when present. */
  contextId?: string
  workspaceSource: AgentSessionWorkspaceSource
  workspacePath: string
  /** Notification recipients authorized for this exact turn, supplied only by the runtime. */
  trustedNotifyChannels: readonly NotifyChannel[]
  /** Source-channel turns may explicitly select another live channel owned by this Agent. */
  allowAnyOwnedNotifyChannel: boolean
  /** Offer `agent_create` and `assistant_create`; see the `createResources` Agent capability. */
  resourceCreateEnabled?: boolean
  /** Offer `config_update`; built-in Agents cannot change these settings. */
  selfConfigEnabled?: boolean
}

const McpTaskListInputSchema = z.object({
  status: z
    .enum(['active', 'all', 'working', 'input_required', 'completed', 'failed', 'cancelled'])
    .optional()
    .describe('Filter tasks for the current Session. Defaults to active (working + input_required).')
})

const McpTaskStatusInputSchema = z.strictObject({
  task_id: z.string().trim().min(1).describe('The taskId returned by a detached MCP tool call or mcp_task_list.'),
  refresh: z
    .boolean()
    .optional()
    .describe('Fetch a fresh remote status snapshot via tasks/get if the task is still active.')
})

const McpTaskCancelInputSchema = z.strictObject({
  task_id: z.string().trim().min(1).describe('The taskId of the background MCP task to cancel.')
})

function listSessionMcpTasks(ctx: AutonomyToolsContext, args: z.output<typeof McpTaskListInputSchema>): CallToolResult {
  const mode = args.status ?? 'active'
  const statusParsed = McpTaskStatusSchema.safeParse(mode)
  const tasks = application.get('McpTaskService').listTasks({
    sessionId: ctx.sessionId,
    status: statusParsed.success ? statusParsed.data : undefined,
    includeTerminal: mode === 'all' || statusParsed.success
  })
  return { content: [{ type: 'text', text: JSON.stringify({ tasks }) }] }
}

async function getSessionMcpTask(
  ctx: AutonomyToolsContext,
  args: z.output<typeof McpTaskStatusInputSchema>
): Promise<CallToolResult> {
  const task = await application
    .get('McpTaskService')
    .getTask(args.task_id, { sessionId: ctx.sessionId, refresh: args.refresh })
  if (!task) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `MCP task not found: ${args.task_id}` }) }]
    }
  }
  return { content: [{ type: 'text', text: JSON.stringify({ task }) }] }
}

async function cancelSessionMcpTask(
  ctx: AutonomyToolsContext,
  args: z.output<typeof McpTaskCancelInputSchema>
): Promise<CallToolResult> {
  const blocked = readonlyEventTurnError(ctx, MCP_TASK_CANCEL_TOOL_NAME)
  if (blocked) return blocked
  const cancelled = await application.get('McpTaskService').cancelTask(args.task_id, { sessionId: ctx.sessionId })
  if (!cancelled) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: false, error: `MCP task not found or already finished: ${args.task_id}` })
        }
      ]
    }
  }
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, taskId: args.task_id }) }] }
}

export function registerAutonomyTools(
  server: McpServer,
  ctx: AutonomyToolsContext,
  tasks?: TasksServerExtension,
  providers?: Parameters<typeof registerSessionMcpTools>[3]
): void {
  registerSessionMcpTools(server, ctx, tasks, providers)
  server.registerTool(
    MCP_TASK_LIST_TOOL_NAME,
    {
      title: 'List MCP tasks',
      description: 'List background MCP tasks belonging to this Session.',
      inputSchema: McpTaskListInputSchema
    },
    (args) => {
      assertCurrentSessionIdentity(ctx)
      return listSessionMcpTasks(ctx, args)
    }
  )
  server.registerTool(
    MCP_TASK_STATUS_TOOL_NAME,
    {
      title: 'Check MCP task status',
      description: 'Inspect the latest status, input prompt, or full result of a Session MCP task.',
      inputSchema: McpTaskStatusInputSchema
    },
    async (args) => {
      assertCurrentSessionIdentity(ctx)
      return getSessionMcpTask(ctx, args)
    }
  )
  server.registerTool(
    MCP_TASK_CANCEL_TOOL_NAME,
    {
      title: 'Cancel MCP task',
      description: 'Cancel an active background MCP task owned by this Session.',
      inputSchema: McpTaskCancelInputSchema
    },
    async (args) => {
      assertCurrentSessionIdentity(ctx)
      return cancelSessionMcpTask(ctx, args)
    }
  )
}
