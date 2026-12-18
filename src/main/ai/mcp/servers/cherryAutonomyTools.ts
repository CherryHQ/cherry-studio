/**
 * Agent autonomy tools (cron / notify / config / session_*) hosted by the in-process
 * `cherry-tools` MCP server (see `cherryBuiltinTools.ts`).
 *
 * Unlike the stateless builtin lookup tools, these act on behalf of a specific
 * agent (schedule its tasks, notify through its channels, delegate to other Sessions,
 * manage its own configuration), so they take the per-session agent context.
 */

import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server'
import QRCode from 'qrcode'
import * as z from 'zod'

import { application } from '@application'
import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { AgentSessionDeliveryRoutingError, agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { type AgentTaskRunRecord, agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentTaskService as taskService } from '@data/services/AgentTaskService'
import { loggerService } from '@logger'
import {
  CREATE_AGENT_TOOL_DESCRIPTION,
  CREATE_ASSISTANT_TOOL_DESCRIPTION,
  createAgentFromTool,
  createAssistantFromTool,
  toolOutput,
  updateAgentFromTool
} from '@main/ai/agents/agentConfigTool'
import {
  CreateAgentToolInputSchema,
  CreateAssistantToolInputSchema,
  SelfUpdateToolInputSchema
} from '@main/ai/agents/agentConfigToolSchemas'
import {
  createAgentChannel,
  createAgentChannelAndWaitForQr,
  deleteAgentChannel,
  reconnectAgentChannel,
  reconnectAgentChannelWithQr,
  type ChannelAdapter,
  resolveWorkspaceFile,
  sanitizeChannelOutput,
  updateAgentChannel,
  updateAgentChannelAndWaitForQr
} from '@main/ai/channels'
import type { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { conversationEvidence } from '@main/ai/messages/conversationEvidence'
import { findPersistedToolOutput } from '@main/ai/messages/persistedToolOutput'
import { readConversation, type ReadConversationInput } from '@main/ai/messages/readConversation'
import type { NotifyChannel } from '@main/ai/runtime/agentMcpServers'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { READONLY_EVENT_TURN_BLOCK_REASON } from '@main/ai/toolApproval/readonlyEventPolicy'
import { AgentConfigToolOutputSchema, AssistantCreateToolOutputSchema } from '@shared/ai/agentConfigToolOutput'
import {
  AGENT_DELEGATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  DELEGATION_RESPOND_APPROVAL_TOOL_NAME,
  AgentSessionDeliveryStatusSchema,
  SESSION_CREATE_TOOL_NAME,
  SESSION_DELIVERIES_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_RENAME_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { MAX_CONSECUTIVE_DELEGATION_ROUNDS, normalizeSubagentDelegation } from '@shared/ai/agentSubagentDelegation'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import {
  AGENT_CREATE_TOOL_NAME,
  ASSISTANT_CREATE_TOOL_NAME,
  CONFIG_TOOL_NAME,
  CONFIG_UPDATE_TOOL_NAME,
  CRON_TOOL_NAME,
  MCP_EVENTS_LIST_TOOL_NAME,
  MCP_EVENTS_UNWATCH_TOOL_NAME,
  MCP_EVENTS_WATCH_TOOL_NAME,
  MCP_TASK_CANCEL_TOOL_NAME,
  MCP_TASK_LIST_TOOL_NAME,
  MCP_TASK_STATUS_TOOL_NAME,
  NOTIFY_TOOL_NAME
} from '@shared/ai/builtinTools'
import type { ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AgentTaskRunStatusSchema } from '@shared/data/api/schemas/agentTaskRuns'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import { JOB_ERROR_CODES, type TimeTrigger } from '@shared/data/api/schemas/jobs'
import { ChannelConfigSchema } from '@shared/data/types/channel'
import { McpTaskStatusSchema } from '@shared/types/mcpTasks'

const logger = loggerService.withContext('McpServer:CherryAutonomyTools')

const AGENT_LIST_TOOL_NAME = 'agent_list'

/** Per-session agent context the autonomy tools act on behalf of. */
export interface AutonomyToolsContext {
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

const DURATION_UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
const MIN_INTERVAL_MS = 60_000

function parseDurationToMs(duration: string): number {
  if (!/^\s*(?:\d+(?:\.\d+)?\s*[smhd]\s*)+$/i.test(duration)) {
    throw new Error(`Invalid duration: "${duration}". Use formats like '30m', '2h', '1d', '1h30m'.`)
  }

  let totalMs = 0
  for (const [, amount, unit] of duration.matchAll(/(\d+(?:\.\d+)?)\s*([smhd])/gi)) {
    totalMs += Number(amount) * DURATION_UNIT_MS[unit.toLowerCase() as keyof typeof DURATION_UNIT_MS]
  }
  totalMs = Math.round(totalMs)

  if (totalMs < MIN_INTERVAL_MS) throw new Error(`Invalid duration: "${duration}". The minimum interval is 1 minute.`)
  return totalMs
}

const CRON_DESCRIPTION = [
  "Manage your scheduled jobs: add, update, list, remove, pause, resume, and runs to read a job's run history. Use it whenever the user asks for a scheduled, recurring or timed task (定时任务); it runs as you, so it needs no new Agent. Prefer update over recreating, and pause over remove when the user only wants a job stopped for now; to start a job paused, add it and then pause it. One-time jobs use an RFC3339 'at'.",
  "Each run decides whether to tell the user; when nothing is worth telling, it stays quiet. Put the user's conditions for being told in 'message', such as 'only if it will rain'. The task delivers each run's result itself: never make 'message' send it with session or messaging tools."
].join(' ')

const CronInputSchema = z.object({
  action: z.enum(['add', 'update', 'list', 'remove', 'pause', 'resume', 'runs']).describe('The action to perform'),
  name: z
    .string()
    .min(1)
    .optional()
    .describe('Name of the job (required for add). Names are unique across all Agents, including disabled jobs.'),
  message: z.string().min(1).optional().describe('The prompt/instruction to execute on schedule (required for add)'),
  cron: z
    .string()
    .min(1)
    .optional()
    .describe("Cron expression, e.g. '0 9 * * 1-5' for weekdays at 9am (use cron OR every, not both)"),
  every: z
    .string()
    .min(1)
    .optional()
    .describe("Duration of at least 1 minute, e.g. '30m', '2h', '1d', '1h30m' (use every OR cron, not both)"),
  at: z
    .string()
    .min(1)
    .optional()
    .describe(
      "RFC3339 timestamp for a one-time job, e.g. '2024-01-15T14:30:00+08:00' (use at OR cron OR every, not combined)"
    ),
  channel_ids: z
    .array(z.string())
    .optional()
    .describe(
      'Channel IDs to send task results to. On add, omit to use this turn’s configured notification recipients; on update, omit to keep existing recipients; use an empty array [] to skip channel delivery. Explicit IDs must be configured recipients, except a source-channel session may select another live channel owned by this Agent.'
    ),
  // Gemini's function-declaration schema rejects a nullable union (`anyOf: [number, null]`)
  // with "didn't specify the schema type field". Agent runtimes consume this schema straight
  // from MCP tools/list, without the provider middleware that rewrites such unions, so
  // advertise a plain number. 0 already means "no timeout" in AgentJobsService; preprocess
  // keeps older callers that send null working.
  timeout_minutes: z.preprocess(
    (value) => (value === null ? 0 : value),
    z
      .number()
      .min(0)
      .optional()
      .describe(
        'Timeout in minutes before the task is aborted. Default is 2 on add; omit on update to keep the current timeout. Use 0 for no timeout.'
      )
  ),
  reuse_session: z
    .boolean()
    .optional()
    .describe(
      'Whether results come to this conversation. Default is true on add: this conversation becomes the bound conversation, each run works in the background from its context, and its result arrives here. A run whose runtime cannot fork that conversation starts from empty context. Set false only when the user wants each result in a new conversation; each run then starts from empty context. On update, true makes this conversation the bound conversation; omit to keep the current setting.'
    ),
  session_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Bind another of your conversations instead of this one, on add or update: a sessionId that session_list returns with your agentId. Implies reuse_session true.'
    ),
  id: z.string().min(1).optional().describe('Job ID (required for update, remove, pause, resume and runs)'),
  status: z
    .array(AgentTaskRunStatusSchema)
    .optional()
    .describe('For runs: only return runs in these states, e.g. ["failed", "missed"]. Omit for every run.'),
  cursor: z.string().optional().describe('For runs: the next_cursor of the previous page.')
})
type CronInput = z.output<typeof CronInputSchema>

const RUNS_PAGE_SIZE = 20

const NOTIFY_DESCRIPTION =
  'Send a message or workspace file to configured IM recipients. Omit channel_id to reach all; files need file_path.'

// ponytail: no root union — some providers (xAI) reject union root schemas; the handler
// enforces "message or file_path" on the trimmed values anyway.
const NotifyInputSchema = z.object({
  message: z
    .string()
    .optional()
    .describe('The notification message to send to the user. Optional if file_path is provided.'),
  file_path: z
    .string()
    .optional()
    .describe(
      'A workspace file to deliver. Provide this, message, or both. Use a relative path or an absolute path inside the session workspace.'
    ),
  channel_id: z
    .string()
    .optional()
    .describe('Optional explicit destination channel. Omit to deliver to all configured recipients for this turn.')
})
type NotifyInput = z.output<typeof NotifyInputSchema>

/** Per-adapter-type config schema descriptions (for agent self-documentation). */
const CHANNEL_CONFIG_SCHEMAS: Record<string, { required: string[]; optional: string[]; description: string }> = {
  dingtalk: {
    required: ['client_id', 'client_secret', 'robot_code'],
    optional: ['allowed_chat_ids', 'allowed_user_ids', 'card_template_id'],
    description:
      'DingTalk internal app robot. Enable Stream mode. Chat IDs: dm:<senderStaffId> or group:<conversationId>. Both allowlists must match when configured. Optional AI card template uses msgContent and flowStatus fields.'
  },
  telegram: {
    required: ['bot_token'],
    optional: ['allowed_chat_ids'],
    description: 'Telegram Bot. Get bot_token from @BotFather.'
  },
  feishu: {
    required: ['app_id', 'app_secret', 'encrypt_key', 'verification_token', 'domain'],
    optional: ['allowed_chat_ids', 'mention_only'],
    description:
      'Feishu/Lark bot. Set auth_mode to "qr" to register interactively without config. For credential setup, provide all required fields and set domain to "feishu" or "lark".'
  },
  qq: {
    required: ['app_id', 'client_secret'],
    optional: ['allowed_chat_ids'],
    description: 'QQ official bot via QQ Open Platform.'
  },
  wechat: {
    required: ['token_path'],
    optional: ['allowed_chat_ids'],
    description:
      'WeChat via local WeChat desktop client bridge. Set auth_mode to "qr" to log in interactively without config. For an existing login, provide its token_path.'
  },
  discord: {
    required: ['bot_token'],
    optional: ['allowed_channel_ids'],
    description: [
      'Discord bot via WebSocket gateway.',
      'Setup steps:',
      '1. Go to https://discord.com/developers/applications and click "New Application".',
      '2. Go to the "Bot" tab, click "Reset Token" to generate a new token — this is your bot_token.',
      '3. Under "Privileged Gateway Intents", enable "MESSAGE CONTENT INTENT".',
      '4. Go to "OAuth2 > URL Generator", select scopes: "bot", and bot permissions: "Send Messages", "Read Message History", "View Channels".',
      '5. Copy the generated URL, open it in a browser to invite the bot to your server.',
      '6. allowed_channel_ids format: "channel:<channel_id>" for guild channels, "dm:<channel_id>" for DMs. Send /whoami in Discord to get the correct ID.'
    ].join(' ')
  },
  slack: {
    required: ['bot_token', 'app_token'],
    optional: ['allowed_channel_ids'],
    description: [
      'Slack bot via Socket Mode (WebSocket).',
      'Setup steps:',
      '1. Go to https://api.slack.com/apps and click "Create New App" > "From scratch".',
      '2. Go to "OAuth & Permissions", add Bot Token Scopes: "chat:write", "reactions:write", "channels:history", "groups:history", "im:history", "mpim:history", "users:read", "files:read".',
      '3. Click "Install to Workspace" and copy the "Bot User OAuth Token" (xoxb-...) — this is your bot_token.',
      '4. Go to "Socket Mode" and enable it. Generate an App-Level Token with scope "connections:write" — this is your app_token (xapp-...).',
      '5. Go to "Event Subscriptions", enable events, and subscribe to bot events: "message.channels", "message.groups", "message.im", "message.mpim", "app_mention".',
      '6. Invite the bot to channels by typing /invite @YourBotName in the desired Slack channel.',
      '7. allowed_channel_ids is optional — leave empty to allow all channels the bot is in.'
    ].join(' ')
  }
}

const CONFIG_DESCRIPTION =
  'Inspect or change your agent config: status, rename, add/update/remove/reconnect channels, complete or reset bootstrap.'

const ConfigInputSchema = z.object({
  action: z
    .enum([
      'status',
      'rename',
      'add_channel',
      'update_channel',
      'remove_channel',
      'reconnect_channel',
      'complete_bootstrap',
      'reset_bootstrap'
    ])
    .describe('The action to perform'),
  type: z
    .enum(Object.keys(CHANNEL_CONFIG_SCHEMAS) as [string, ...string[]])
    .optional()
    .describe("Channel adapter type (required for 'add_channel')"),
  name: z
    .string()
    .optional()
    .describe("For 'rename': the new agent display name. For 'add_channel': human-readable channel name."),
  channel_id: z.string().optional().describe("Channel ID (required for 'update_channel' and 'remove_channel')"),
  config: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Adapter-specific configuration (required for credential-based 'add_channel', optional for QR authentication and 'update_channel')"
    ),
  auth_mode: z
    .enum(['credentials', 'qr'])
    .optional()
    .describe(
      'Authentication mode for add_channel. Use "qr" only with WeChat or Feishu for interactive setup; defaults to "credentials".'
    ),
  enabled: z
    .boolean()
    .optional()
    .describe('Enable or disable the channel (optional; defaults to true on add, unchanged when omitted on update)')
})
type ConfigInput = z.output<typeof ConfigInputSchema>

const SessionListInputSchema = z.object({
  agent_id: z.string().optional().describe('Optional Agent id filter.'),
  cursor: z.string().optional().describe('Opaque cursor returned by the previous page.'),
  limit: z.number().optional().describe('Maximum Sessions to return (default 50, max 100).')
})

const SessionSearchInputSchema = z.object({
  query: z.string().max(4096).describe('Natural-language or keyword query, ranked by lexical relevance.'),
  agent_id: z.string().optional().describe('Optional Agent id filter.'),
  limit: z.number().optional().describe('Maximum Sessions to return (default 20, max 100).')
})

const SessionReadInputSchema = z.strictObject({
  session_id: z.string().min(1).describe('Chat topic, Agent Session, or temporary conversation id.'),
  cursor: z.string().optional().describe('Opaque cursor returned by the previous page.'),
  limit: z.number().int().positive().optional().describe('Maximum messages to return.'),
  node_id: z.string().optional().describe('Topic branch endpoint message id.'),
  include_siblings: z.boolean().optional().describe('Include sibling replies for topic messages.'),
  message_id: z.string().min(1).optional().describe('Read one exact message in the conversation.'),
  tool_call_id: z.string().min(1).optional().describe('Restore the persisted output for message_id tool call.')
})

const SessionDeliveriesInputSchema = z.object({
  direction: z.enum(['incoming', 'outgoing']).optional(),
  request_id: z.string().optional().describe('Optional request id; correlated results are included.'),
  status: AgentSessionDeliveryStatusSchema.optional(),
  limit: z.number().optional().describe('Maximum deliveries to return (default 20, max 100).')
})

const SessionRenameInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(255).describe('New Session title (1–255 characters).'),
  session_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Target Agent Session id, including another Agent’s Session. Omit to rename the current Session.')
})

const SessionCreateInputSchema = z.object({
  message: z.string().describe('First message for the new Session.'),
  title: z.string().max(255).optional().describe('Optional Session title.'),
  target_agent_id: z.string().optional().describe('Optional target Agent id.')
})

const AgentDelegateInputSchema = z.strictObject({
  target_agent_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Enabled target Agent id from agent_list. Omit to use the configured default subagent when set.'),
  message: z.string().trim().min(1).describe('Task to delegate to the subagent.'),
  title: z.string().trim().max(255).optional().describe('Optional task title.'),
  workspace_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Existing user workspace id. Omit to use the current project; without a user project, create a fresh managed workspace.'
    )
})

const SessionSendInputSchema = z.object({
  target_session_id: z.string().describe('Target sessionId returned by session_list or delivery sender.'),
  message: z.string().describe('Message for the target Agent.'),
  reply: z
    .enum(['none', 'completion'])
    .optional()
    .describe('completion returns one asynchronous terminal result in a separate turn.')
})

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

const McpEventsListInputSchema = z.object({
  server_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Optional MCP server ID (e.g. "cherry-events" or external serverId). Omit to discover all supported events.'
    )
})

const McpEventsWatchInputSchema = z.strictObject({
  server_id: z.string().trim().min(1).describe('MCP server ID publishing the event (use mcp_events_list to discover).'),
  event_name: z.string().trim().min(1).describe('Exact event name advertised by events/list.'),
  instruction: z.string().trim().min(1).describe('What this agent should do when matching events arrive.'),
  scope: z
    .enum(['session', 'agent'])
    .optional()
    .describe(
      'session wakes this current Session (default); agent runs as a standing trigger in fresh/reused sessions.'
    ),
  lifecycle: z
    .enum(['once', 'ttl', 'manual', 'persistent'])
    .optional()
    .describe(
      'once auto-unwatches after first batch; ttl expires after ttl_seconds; persistent stays active until stopped.'
    ),
  ttl_seconds: z
    .number()
    .int()
    .positive()
    .max(86_400 * 30)
    .optional()
    .describe('TTL in seconds when lifecycle="ttl".'),
  debounce_ms: z
    .number()
    .int()
    .min(200)
    .max(10_000)
    .optional()
    .describe('Coalescing window in milliseconds (default 3000 ms).'),
  arguments: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional filter arguments declared in inputSchema.'),
  reuse_session: z.boolean().optional().describe('For standing agent triggers, reuse one sticky session across fires.')
})

const McpEventsUnwatchInputSchema = z.strictObject({
  subscription_id: z
    .string()
    .trim()
    .min(1)
    .describe('Subscription ID returned by mcp_events_watch or active triggers list.')
})

async function listMcpEventCatalog(args: z.output<typeof McpEventsListInputSchema>): Promise<CallToolResult> {
  const catalog = await application.get('McpEventSubscriptionService').listCatalog(args.server_id)
  return { content: [{ type: 'text', text: JSON.stringify({ events: catalog }) }] }
}

async function watchMcpEvent(
  ctx: AutonomyToolsContext,
  args: z.output<typeof McpEventsWatchInputSchema>
): Promise<CallToolResult> {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId, ctx.contextId)
  if (interaction.currentTurn === 'headless' || interaction.userResponse === 'unavailable') {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: 'Creating dynamic MCP event subscriptions requires an interactive user turn with explicit approval.'
          })
        }
      ]
    }
  }
  const scope = args.scope ?? 'session'
  const lifecycle = args.lifecycle ?? (scope === 'agent' ? 'persistent' : 'once')
  const subscription = await application.get('McpEventSubscriptionService').createSubscription({
    scope,
    agentId: ctx.agentId,
    sessionId: scope === 'session' ? ctx.sessionId : null,
    serverId: args.server_id,
    eventName: args.event_name,
    arguments: args.arguments,
    lifecycle,
    ttlMs: args.ttl_seconds !== undefined ? args.ttl_seconds * 1_000 : undefined,
    debounceMs: args.debounce_ms,
    instruction: args.instruction,
    reuseSession: args.reuse_session ?? false,
    permissionProfile: 'readonly_notify'
  })
  return { content: [{ type: 'text', text: JSON.stringify({ subscription }) }] }
}

function readonlyEventTurnError(ctx: AutonomyToolsContext, toolName: string): CallToolResult | null {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId, ctx.contextId)
  if (interaction.readonlyEventTurn !== true) return null
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: false, error: `${READONLY_EVENT_TURN_BLOCK_REASON} (${toolName})` })
      }
    ]
  }
}

function unwatchMcpEvent(
  ctx: AutonomyToolsContext,
  args: z.output<typeof McpEventsUnwatchInputSchema>
): CallToolResult {
  const blocked = readonlyEventTurnError(ctx, MCP_EVENTS_UNWATCH_TOOL_NAME)
  if (blocked) return blocked
  const removed = application
    .get('McpEventSubscriptionService')
    .deleteSubscription(args.subscription_id, { agentId: ctx.agentId, sessionId: ctx.sessionId })
  if (!removed) {
    return {
      isError: true,
      content: [
        { type: 'text', text: JSON.stringify({ ok: false, error: `Subscription not found: ${args.subscription_id}` }) }
      ]
    }
  }
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, subscriptionId: args.subscription_id }) }] }
}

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

function assertCurrentSessionIdentity(ctx: AutonomyToolsContext): void {
  const session = agentSessionService.getById(ctx.sessionId)
  if (session.agentId !== ctx.agentId) {
    throw new AgentSessionDeliveryRoutingError('SENDER_FORBIDDEN', 'The active runtime no longer owns this Session')
  }
}

function assertSessionToolsAuthorized(
  ctx: AutonomyToolsContext,
  scope: 'general' | 'delegation-dispatch' | 'delegation-control' | 'delegation-approval' = 'general'
): void {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId)
  if (interaction.currentTurn === 'headless' || interaction.userResponse === 'unavailable') {
    throw new AgentSessionDeliveryRoutingError(
      'SESSION_TOOL_FORBIDDEN',
      'Cross-Session discovery and delegation require an interactive user turn'
    )
  }
  const deliveryKind = interaction.deliveryTurnKind
  if (!deliveryKind) return
  if (scope === 'delegation-dispatch' && deliveryKind === 'delegation-reply') return
  if (scope === 'delegation-approval' && deliveryKind === 'delegation-approval-review') return
  if (
    scope === 'delegation-control' &&
    (deliveryKind === 'delegation-reply' || deliveryKind === 'delegation-approval-review')
  ) {
    return
  }
  throw new AgentSessionDeliveryRoutingError(
    'SESSION_TOOL_FORBIDDEN',
    'Cross-Session tools are restricted during automatic delivery turns'
  )
}

/** Session tools share the sender gates; routing failures keep a machine-readable code for the model. */
async function runSessionTool(
  ctx: AutonomyToolsContext,
  run: () => CallToolResult | Promise<CallToolResult>,
  scope: 'general' | 'delegation-dispatch' | 'delegation-control' | 'delegation-approval' = 'general'
): Promise<CallToolResult> {
  try {
    assertCurrentSessionIdentity(ctx)
    assertSessionToolsAuthorized(ctx, scope)
    return await run()
  } catch (error) {
    if (!(error instanceof AgentSessionDeliveryRoutingError)) throw error
    return {
      content: [
        { type: 'text', text: JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }) }
      ],
      isError: true
    }
  }
}

function clampLimit(limit: number | undefined, fallback: number): number {
  return limit === undefined ? fallback : Math.min(Math.max(Math.trunc(limit), 1), 100)
}

function listSessions(ctx: AutonomyToolsContext, args: z.output<typeof SessionListInputSchema>): CallToolResult {
  const agentId = args.agent_id?.trim() || undefined
  const cursor = args.cursor?.trim() || undefined
  const page = agentSessionService.listAddressableByCursor({ agentId, cursor, limit: clampLimit(args.limit, 50) })
  const sessions = page.items.map((session) => ({
    ...session,
    isCurrent: session.sessionId === ctx.sessionId
  }))
  return {
    content: [{ type: 'text', text: JSON.stringify({ sessions, nextCursor: page.nextCursor }) }]
  }
}

function listAgents(ctx: AutonomyToolsContext): CallToolResult {
  const delegation = normalizeSubagentDelegation(agentSessionService.getSubagentDelegation(ctx.sessionId), ctx.agentId)
  const memberById = delegation ? new Map(delegation.members.map((member) => [member.agentId, member])) : undefined
  const agents = agentService
    .listAgents()
    .agents.filter((agent) => {
      if (agent.type === 'local' && !agent.localRuntime?.enabled) return false
      if (memberById) return agent.id !== ctx.agentId && memberById.has(agent.id)
      return true
    })
    .map((agent) => {
      const configured = memberById?.get(agent.id)
      return {
        id: agent.id,
        name: agent.name,
        emoji: agent.configuration?.avatar ?? '',
        description: agent.description ?? '',
        model: agent.model,
        readOnly: isProtectedBuiltinAgentRole(agent.configuration?.builtin_role),
        runtime: {
          type: agent.type,
          available: runtimeDriverRegistry.getAgentSessionDriver(agent.type) !== undefined
        },
        ...(configured?.role ? { role: configured.role } : {}),
        ...(delegation?.defaultAgentId === agent.id ? { isDefault: true } : {}),
        ...(agent.type === 'local' ? { readiness: 'unchecked' } : { modelConfigured: agent.model !== null })
      }
    })
  return { content: [{ type: 'text', text: JSON.stringify({ agents }) }] }
}

function renameSession(ctx: AutonomyToolsContext, args: z.output<typeof SessionRenameInputSchema>): CallToolResult {
  const sessionId = args.session_id ?? ctx.sessionId
  const updated = agentSessionService.update(sessionId, { name: args.title })
  return {
    content: [{ type: 'text', text: JSON.stringify({ sessionId: updated.id, sessionName: updated.name }) }]
  }
}

function searchSessions(ctx: AutonomyToolsContext, args: z.output<typeof SessionSearchInputSchema>): CallToolResult {
  const query = args.query.trim()
  if (!query) throw new Error("'query' is required")
  const agentId = args.agent_id?.trim() || undefined
  const limit = clampLimit(args.limit, 20)
  const matches = agentSessionMessageService.searchRanked({ q: query, limit, agentId, addressableOnly: true })
  const sessions = new Map<
    string,
    {
      agentId?: string
      agentName?: string
      sessionId: string
      sessionName: string
      isCurrent: boolean
      matches: Array<{ messageId: string; snippet: string; createdAt: string }>
      metadataMatches: Array<{ field: 'name' | 'description'; snippet: string }>
    }
  >()
  for (const match of matches) {
    const candidate = sessions.get(match.sessionId) ?? {
      agentId: match.agentId,
      agentName: match.agentName,
      sessionId: match.sessionId,
      sessionName: match.sessionName,
      isCurrent: match.sessionId === ctx.sessionId,
      matches: [],
      metadataMatches: []
    }
    candidate.matches.push({ messageId: match.messageId, snippet: match.snippet, createdAt: match.createdAt })
    sessions.set(match.sessionId, candidate)
  }
  for (const result of agentSessionService.searchWithMetadataEvidence({
    q: query,
    limit,
    agentId,
    addressableOnly: true
  })) {
    const match = result.item
    const existing = sessions.get(match.id)
    if (existing) {
      existing.metadataMatches.push(...result.matches)
      continue
    }
    if (sessions.size >= limit) continue
    sessions.set(match.id, {
      agentId: match.target.agentId ?? undefined,
      agentName: match.subtitle,
      sessionId: match.id,
      sessionName: match.title,
      isCurrent: match.id === ctx.sessionId,
      matches: [],
      metadataMatches: result.matches
    })
  }
  return { content: [{ type: 'text', text: JSON.stringify({ sessions: [...sessions.values()] }) }] }
}

async function readSession(args: z.output<typeof SessionReadInputSchema>): Promise<CallToolResult> {
  const sessionId = args.session_id.trim()
  if (args.tool_call_id && !args.message_id) {
    throw new Error("'tool_call_id' requires 'message_id'")
  }

  const readInput: ReadConversationInput = {
    sessionId,
    cursor: args.cursor,
    limit: args.limit,
    nodeId: args.node_id,
    includeSiblings: args.include_siblings,
    messageId: args.message_id
  }
  const conversation = conversationEvidence(readConversation(readInput))
  if (args.tool_call_id && args.message_id) {
    const topicId = conversation.source === 'agent' ? buildAgentSessionTopicId(sessionId) : sessionId
    const toolResult = await findPersistedToolOutput(topicId, args.message_id, args.tool_call_id)
    return { content: [{ type: 'text', text: JSON.stringify({ ...conversation, toolResult }) }] }
  }
  return { content: [{ type: 'text', text: JSON.stringify(conversation) }] }
}

function listSessionDeliveries(
  ctx: AutonomyToolsContext,
  args: z.output<typeof SessionDeliveriesInputSchema>
): CallToolResult {
  const deliveries = agentSessionMessageService
    .listSessionDeliveries({
      sessionId: ctx.sessionId,
      direction: args.direction ?? 'incoming',
      requestId: args.request_id?.trim(),
      status: args.status,
      limit: clampLimit(args.limit, 20)
    })
    .flatMap((message) =>
      message.delivery
        ? [
            {
              id: message.id,
              envelope: message.delivery,
              content: (message.data.parts ?? [])
                .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
                .map((part) => part.text)
                .join('\n')
            }
          ]
        : []
    )
  return { content: [{ type: 'text', text: JSON.stringify({ deliveries }) }] }
}

function activeEnvironmentId(
  session: Pick<AgentSessionEntity, 'workspaceId' | 'environmentId' | 'environment'> | null | undefined,
  expectedWorkspaceId: string
): string | undefined {
  if (!session?.environmentId || session.workspaceId !== expectedWorkspaceId) return undefined
  if (session.environment && session.environment.releasedAt !== null) return undefined
  return session.environmentId
}

function resolveInheritedCallerWorkspace(ctx: AutonomyToolsContext): {
  workspace: AgentSessionWorkspaceSource
  environmentId?: string
} {
  if (ctx.workspaceSource.type !== AGENT_WORKSPACE_TYPE.USER) {
    return { workspace: ctx.workspaceSource }
  }
  const caller = agentSessionService.getById(ctx.sessionId)
  const environmentId = activeEnvironmentId(caller, ctx.workspaceSource.workspaceId)
  return {
    workspace: ctx.workspaceSource,
    ...(environmentId ? { environmentId } : {})
  }
}

function resolveWorkspaceForNewSession(
  ctx: AutonomyToolsContext,
  targetAgentId: string | undefined
): { workspace: AgentSessionWorkspaceSource; environmentId?: string } {
  if (!targetAgentId || targetAgentId === ctx.agentId) return resolveInheritedCallerWorkspace(ctx)
  // Match a human opening the target Agent: continue that Agent's own last workspace.
  const latest = agentSessionService.getLatestActive({ agentId: targetAgentId })
  if (!latest) return resolveInheritedCallerWorkspace(ctx)
  if (latest.workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
    return { workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM } }
  }
  const environmentId = activeEnvironmentId(latest, latest.workspaceId)
  return {
    workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: latest.workspaceId },
    ...(environmentId ? { environmentId } : {})
  }
}

function delegateAgent(ctx: AutonomyToolsContext, args: z.output<typeof AgentDelegateInputSchema>): CallToolResult {
  if (agentSessionService.isDelegatedSubagentSession(ctx.sessionId)) {
    throw new Error('Subagent sessions cannot delegate to other subagents')
  }
  const delegation = normalizeSubagentDelegation(agentSessionService.getSubagentDelegation(ctx.sessionId), ctx.agentId)
  const enabledMembers = delegation?.members.filter((member) => {
    if (member.agentId === ctx.agentId) return false
    const candidate = agentService.getAgent(member.agentId)
    if (!candidate) return false
    if (candidate.type === 'local' && !candidate.localRuntime?.enabled) return false
    return Boolean(runtimeDriverRegistry.getAgentSessionDriver(candidate.type))
  })
  const targetId =
    args.target_agent_id?.trim() ||
    delegation?.defaultAgentId ||
    (enabledMembers?.length === 1 ? enabledMembers[0].agentId : undefined)
  if (!targetId) {
    throw new Error('target_agent_id is required')
  }
  if (targetId === ctx.agentId) {
    throw new Error('An Agent cannot delegate to itself')
  }
  const target = agentService.getAgent(targetId)
  const memberConfig = delegation?.members.find((member) => member.agentId === targetId)
  if (delegation) {
    if (!memberConfig) {
      throw new Error('Target Agent is not in the configured subagent roster')
    }
    if (!target || (target.type === 'local' && !target.localRuntime?.enabled)) {
      throw new Error('Target subagent is disabled or unavailable')
    }
  } else if (!target || target.type !== 'local' || !target.localRuntime?.enabled) {
    throw new Error('Delegation requires an enabled local Agent from Agent Services')
  }
  if (!runtimeDriverRegistry.getAgentSessionDriver(target.type)) {
    throw new Error('The target Agent runtime is unavailable')
  }
  if (
    agentSessionMessageService.countConsecutiveDelegationReplies(ctx.sessionId) >= MAX_CONSECUTIVE_DELEGATION_ROUNDS
  ) {
    throw new Error(
      `Reached the maximum of ${MAX_CONSECUTIVE_DELEGATION_ROUNDS} consecutive subagent rounds for this user turn; summarize current progress and ask the user how to proceed.`
    )
  }
  const created = application.get('AgentSessionDeliveryService').acceptWithNewSession({
    delegation: true,
    senderAgentId: ctx.agentId,
    senderSessionId: ctx.sessionId,
    targetAgentId: target.id,
    sessionName: args.title ?? '',
    workspace: args.workspace_id
      ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: args.workspace_id }
      : ctx.workspaceSource,
    ...(target.type === 'local' && memberConfig?.localModel ? { localModel: memberConfig.localModel } : {}),
    ...(target.type !== 'local' && memberConfig?.model ? { model: memberConfig.model } : {}),
    ...(memberConfig?.reasoningEffort ? { reasoningEffort: memberConfig.reasoningEffort } : {}),
    content: args.message
  })
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          agentId: created.session.agentId,
          sessionId: created.session.id,
          requestId: created.message.id,
          workspace: created.session.workspace,
          delivery: created.message.delivery
        })
      }
    ]
  }
}

function createSession(ctx: AutonomyToolsContext, args: z.output<typeof SessionCreateInputSchema>): CallToolResult {
  const content = args.message.trim()
  const title = args.title?.trim() ?? ''
  if (!content) throw new Error("'message' is required")

  let targetAgentId: string | undefined
  if (args.target_agent_id !== undefined) {
    targetAgentId = args.target_agent_id.trim()
    if (!targetAgentId) throw new Error("'target_agent_id' must be a non-empty string")
    if (!agentService.getAgent(targetAgentId)) {
      throw new AgentSessionDeliveryRoutingError('TARGET_AGENT_DELETED', `Target Agent not found: ${targetAgentId}`)
    }
  }

  const { workspace, environmentId } = resolveWorkspaceForNewSession(ctx, targetAgentId)
  const created = application.get('AgentSessionDeliveryService').acceptWithNewSession({
    senderAgentId: ctx.agentId,
    senderSessionId: ctx.sessionId,
    sessionName: title,
    workspace,
    content,
    ...(environmentId ? { environmentId } : {}),
    ...(targetAgentId ? { targetAgentId } : {})
  })
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          agentId: created.session.agentId,
          sessionId: created.session.id,
          requestId: created.message.id,
          delivery: created.message.delivery
        })
      }
    ]
  }
}

function sendSessionMessage(ctx: AutonomyToolsContext, args: z.output<typeof SessionSendInputSchema>): CallToolResult {
  const receiverSessionId = args.target_session_id.trim()
  const content = args.message.trim()
  if (!receiverSessionId) throw new Error("'target_session_id' is required")
  if (!content) throw new Error("'message' is required")

  const accepted = application.get('AgentSessionDeliveryService').accept({
    senderAgentId: ctx.agentId,
    senderSessionId: ctx.sessionId,
    receiverSessionId,
    content,
    replyPolicy: args.reply ?? 'none'
  })
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          requestId: accepted.id,
          status: 'accepted',
          delivery: accepted.delivery
        })
      }
    ]
  }
}

function getNotifyChannelAccess(
  ctx: AutonomyToolsContext,
  channelId: string,
  adapters?: readonly { channelId: string; connected: boolean }[]
): 'allowed' | 'not-owned' | 'not-granted' {
  const channel = channelService.getChannel(channelId)
  if (!channel || channel.agentId !== ctx.agentId) return 'not-owned'
  if (ctx.trustedNotifyChannels.some((trustedChannel) => trustedChannel.id === channelId)) return 'allowed'
  // A dropped adapter stays registered for reconnection, so require a live connection here —
  // otherwise this fallback authorizes an offline channel the turn was never granted.
  return ctx.allowAnyOwnedNotifyChannel &&
    (adapters ?? application.get('ChannelManager').getAgentAdapters(ctx.agentId)).some(
      (adapter) => adapter.channelId === channelId && adapter.connected
    )
    ? 'allowed'
    : 'not-granted'
}

/** The calling conversation, when a task created from it can report back to it (#21190). */
function bindableCallerSessionId(ctx: AutonomyToolsContext): string | undefined {
  const facts = agentSessionService.getTaskBindingFactsTx(application.get('DbService').getDb(), ctx.sessionId)
  return facts?.type === 'conversation' && facts.agentId === ctx.agentId ? ctx.sessionId : undefined
}

/** Where the results of a task not bound to the calling conversation go, for the Agent to pass on. */
function unboundNote(task: ScheduledTaskEntity): string {
  const destination = task.reuseSessionId
    ? 'Its results keep arriving in the conversation it is already bound to, not here.'
    : 'Its next run opens a new conversation, and its results arrive there, not here.'
  return `\n\nNote: this task is not bound here because it was not set up from a conversation it can report to. ${destination} Tell the user where to find them.`
}

function saveJob(ctx: AutonomyToolsContext, args: CronInput, action: 'add' | 'update'): CallToolResult {
  const {
    name,
    message,
    cron: cronExpr,
    every,
    at,
    timeout_minutes: timeoutMinutes,
    reuse_session: reuseSessionArg,
    session_id: targetSessionId,
    id
  } = args
  if (targetSessionId && reuseSessionArg === false) throw new Error("'session_id' needs reuse_session true")
  // A task set up in a conversation reports back to it, or to the one named, unless the Agent opts out.
  const reuseSession = targetSessionId ? true : action === 'add' ? (reuseSessionArg ?? true) : reuseSessionArg
  if (action === 'update' && !id) throw new Error("'id' is required for update")
  if (action === 'add' && !name) throw new Error("'name' is required for add")
  if (action === 'add' && !message) throw new Error("'message' is required for add")

  // Determine trigger shape (cron expression / interval ms / one-shot timestamp)
  const scheduleCount = [cronExpr, every, at].filter(Boolean).length
  if (action === 'add' && scheduleCount === 0) throw new Error("One of 'cron', 'every', or 'at' is required")
  if (scheduleCount > 1) throw new Error("Use only one of 'cron', 'every', or 'at'")

  let trigger: TimeTrigger | undefined

  if (cronExpr) {
    trigger = { kind: 'cron', expr: cronExpr }
  } else if (every) {
    trigger = { kind: 'interval', ms: parseDurationToMs(every) }
  } else if (at) {
    const date = new Date(at)
    if (isNaN(date.getTime())) throw new Error(`Invalid timestamp: "${at}"`)
    trigger = { kind: 'once', at: date.getTime() }
  }

  let channelIds = args.channel_ids
  if (channelIds === undefined && action === 'add' && ctx.trustedNotifyChannels.length > 0) {
    channelIds = ctx.trustedNotifyChannels.map((channel) => channel.id)
  }

  // Task targets have the same live ownership and turn authority requirements as immediate notifications.
  for (const channelId of channelIds ?? []) {
    const access = getNotifyChannelAccess(ctx, channelId)
    if (access === 'not-owned') throw new Error(`Channel "${channelId}" not found`)
    if (access === 'not-granted') {
      throw new Error(`Channel "${channelId}" is not a configured notification recipient for this turn`)
    }
  }

  const service = application.get('AgentJobsService')
  // Asking for results binds the named conversation, else this one; the service rejects another Agent's
  // conversation and a background session.
  const reuseSessionId = targetSessionId ?? (reuseSession === true ? bindableCallerSessionId(ctx) : undefined)
  const patch = {
    name,
    prompt: message,
    trigger,
    timeoutMinutes,
    channelIds,
    ...(reuseSession !== undefined ? { reuseSession } : {}),
    ...(reuseSessionId ? { reuseSessionId } : {})
  }
  const task =
    action === 'add'
      ? service.createTask(ctx.agentId, {
          ...patch,
          name: name!,
          prompt: message!,
          trigger: trigger!,
          workspace: ctx.workspaceSource,
          channelIds: channelIds?.length ? channelIds : undefined
        })
      : service.updateTask(ctx.agentId, id!, patch)
  if (!task) throw new Error(`Job "${id}" not found`)

  const outcome = action === 'add' ? 'created' : 'updated'
  logger.info(`Cron job ${outcome} via tool`, { agentId: ctx.agentId, taskId: task.id })
  // When this session cannot be bound, say plainly where the task reports.
  // The note follows a blank line so the chat card still parses the task JSON.
  const note = !targetSessionId && reuseSession && task.reuseSessionId !== ctx.sessionId ? unboundNote(task) : ''
  return {
    content: [{ type: 'text', text: `Job ${outcome}:\n${JSON.stringify(task, null, 2)}${note}` }]
  }
}

function listJobs(ctx: AutonomyToolsContext): CallToolResult {
  const { tasks } = taskService.listTasks(ctx.agentId, { limit: 100 })

  if (tasks.length === 0) {
    return { content: [{ type: 'text', text: 'No scheduled jobs.' }] }
  }

  const pauseReasons = taskService.getPauseReasons(tasks.map((task) => task.id))
  const jobs = tasks.map((task) => {
    const pauseReason = pauseReasons.get(task.id)
    return pauseReason ? { ...task, pauseReason } : task
  })
  return {
    content: [{ type: 'text', text: JSON.stringify(jobs, null, 2) }]
  }
}

function listRuns(ctx: AutonomyToolsContext, args: CronInput): CallToolResult {
  if (!args.id) throw new Error("'id' is required for runs")
  if (!taskService.getTask(ctx.agentId, args.id)) throw new Error(`Job "${args.id}" not found`)
  const { runs, nextCursor } = agentTaskRunService.listAgentRuns(ctx.agentId, args.id, {
    statuses: args.status,
    cursor: args.cursor,
    limit: RUNS_PAGE_SIZE
  })
  return {
    content: [{ type: 'text', text: JSON.stringify({ runs: runs.map(toRunView), next_cursor: nextCursor }, null, 2) }]
  }
}

/** A run as the Agent reads it: times in ISO, the session ids it can pass to session_read. */
function toRunView(run: AgentTaskRunRecord) {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
  return {
    id: run.id,
    status: run.status,
    trigger: run.trigger,
    scheduledAt: iso(run.scheduledAt),
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    reasonCode: run.reasonCode,
    reason: run.reason,
    ...(run.status === 'missed' ? { missedCount: run.missedCount, lastFireAt: iso(run.lastFireAt) } : {}),
    summary: run.summary,
    contextSource: run.contextSource,
    contextReason: run.contextReason,
    report: run.report,
    runSessionId: run.runSessionId,
    reportSessionId: run.reportSessionId,
    reportMessageId: run.reportMessageId,
    ...(run.cancelRequested ? { cancelRequested: true } : {})
  }
}

async function removeJob(ctx: AutonomyToolsContext, id: string | undefined): Promise<CallToolResult> {
  if (!id) throw new Error("'id' is required for remove")

  const deleted = await application.get('AgentJobsService').deleteTask(ctx.agentId, id)
  if (!deleted) throw new Error(`Job "${id}" not found`)

  logger.info('Cron job removed via tool', { agentId: ctx.agentId, taskId: id })
  return {
    content: [{ type: 'text', text: `Job "${id}" removed.` }]
  }
}

async function pauseJob(ctx: AutonomyToolsContext, id: string | undefined): Promise<CallToolResult> {
  if (!id) throw new Error("'id' is required for pause")

  const task = await application.get('AgentJobsService').pauseTask(ctx.agentId, id)
  if (!task) throw new Error(`Job "${id}" not found`)

  logger.info('Cron job paused via tool', { agentId: ctx.agentId, taskId: id })
  return { content: [{ type: 'text', text: `Job paused:\n${JSON.stringify(task, null, 2)}` }] }
}

function resumeJob(ctx: AutonomyToolsContext, id: string | undefined): CallToolResult {
  if (!id) throw new Error("'id' is required for resume")

  // Same rule as the task card: only an active or paused job has a schedule left to resume.
  const status = taskService.getTask(ctx.agentId, id)?.status
  if (status === 'completed') throw new Error(`Job "${id}" already ran its one-time trigger, so it cannot resume.`)
  if (status === 'missed') {
    throw new Error(
      `Job "${id}" missed runs while its Agent was unavailable. Give it a new schedule with update, then resume it.`
    )
  }
  const task = application.get('AgentJobsService').resumeTask(ctx.agentId, id)
  if (!task) throw new Error(`Job "${id}" not found`)

  logger.info('Cron job resumed via tool', { agentId: ctx.agentId, taskId: id })
  return { content: [{ type: 'text', text: `Job resumed:\n${JSON.stringify(task, null, 2)}` }] }
}

function assertCronMutationAuthorized(ctx: AutonomyToolsContext): void {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId, ctx.contextId)
  const interactive =
    interaction.currentTurn === 'interactive' &&
    interaction.userResponse !== 'unavailable' &&
    interaction.deliveryTurnKind === undefined
  const authorizedHeadless =
    interaction.currentTurn === 'headless' &&
    interaction.userResponse === 'unavailable' &&
    interaction.autoApproveHeadlessTools === true
  if (!interactive && !authorizedHeadless) {
    throw new Error(
      'External channel or unauthorized headless turns cannot create, update, pause, resume, or remove scheduled tasks. Ask the user to manage scheduled tasks in Cherry Studio.'
    )
  }
}

async function runCron(ctx: AutonomyToolsContext, args: CronInput): Promise<CallToolResult> {
  if (args.action !== 'list' && args.action !== 'runs') assertCronMutationAuthorized(ctx)
  try {
    switch (args.action) {
      case 'add':
      case 'update':
        return saveJob(ctx, args, args.action)
      case 'list':
        return listJobs(ctx)
      case 'remove':
        return await removeJob(ctx, args.id)
      case 'pause':
        return await pauseJob(ctx, args.id)
      case 'resume':
        return resumeJob(ctx, args.id)
      case 'runs':
        return listRuns(ctx, args)
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(JOB_ERROR_CODES.SCHEDULE_NAME_CONFLICT)) {
      throw new Error(
        `${error.message} Names are unique across all Agents, including disabled jobs; cron list only shows this Agent's jobs. Use update with the existing job id to edit your own task, choose a different name, or inspect the conflicting task in Settings > Scheduled Tasks.`
      )
    }
    throw error
  }
}

async function sendNotification(ctx: AutonomyToolsContext, args: NotifyInput): Promise<CallToolResult> {
  const message = args.message?.trim()
  const filePath = args.file_path?.trim()
  if (!message && !filePath) {
    throw new Error("Provide 'message', 'file_path', or both for notify")
  }

  const explicitChannelId = args.channel_id?.trim()
  if (args.channel_id !== undefined && !explicitChannelId) {
    throw new Error("'channel_id' must not be empty")
  }
  const targetChannelIds = explicitChannelId
    ? [explicitChannelId]
    : ctx.trustedNotifyChannels.map((channel) => channel.id)
  const targetChannelIdSet = new Set(targetChannelIds)
  const allAgentAdapters = application.get('ChannelManager').getAgentAdapters(ctx.agentId)
  for (const channelId of targetChannelIdSet) {
    if (getNotifyChannelAccess(ctx, channelId, allAgentAdapters) !== 'allowed') {
      throw new Error(`Channel "${channelId}" is not a configured notification recipient for this turn`)
    }
  }

  const adapters = allAgentAdapters.filter((adapter) => targetChannelIdSet.has(adapter.channelId))
  const availableChannelIds = new Set(adapters.map((adapter) => adapter.channelId))
  const unavailableChannelIds = [...targetChannelIdSet].filter((channelId) => !availableChannelIds.has(channelId))
  if (unavailableChannelIds.length > 0) {
    const recipients = unavailableChannelIds.join(', ')
    throw new Error(
      unavailableChannelIds.length === 1
        ? `Configured notification recipient is unavailable: ${recipients}.`
        : `Configured notification recipients are unavailable: ${recipients}.`
    )
  }

  // Resolve the file once after recipient validation so a bad path fails before dispatch.
  const file = filePath ? await resolveWorkspaceFile(ctx.workspacePath, filePath) : undefined
  const sanitizedMessage = message ? sanitizeChannelOutput(message).text : undefined

  let messagesSent = 0
  let filesSent = 0
  const errors: string[] = []

  const recordError = (adapter: ChannelAdapter, chatId: string, what: string, err: unknown) => {
    const errMsg = err instanceof Error ? err.message : String(err)
    errors.push(`${adapter.channelId}/${chatId} (${what}): ${errMsg}`)
    // Log the raw error, not just its message, so the SDK's cause chain and any
    // attached `response` payload survive to the logs for diagnosis.
    logger.warn(`Failed to send ${what} via notify`, {
      agentId: ctx.agentId,
      channelId: adapter.channelId,
      chatId,
      error: err
    })
  }

  for (const adapter of adapters) {
    for (const chatId of adapter.notifyChatIds) {
      // Message and file are independent — one failing must not skip the other.
      if (sanitizedMessage) {
        try {
          await adapter.sendMessage(chatId, sanitizedMessage)
          messagesSent++
        } catch (err) {
          recordError(adapter, chatId, 'message', err)
        }
      }
      if (file) {
        try {
          await adapter.sendFile(chatId, file)
          filesSent++
        } catch (err) {
          recordError(adapter, chatId, 'file', err)
        }
      }
    }
  }

  const parts: string[] = []
  if (sanitizedMessage) parts.push(`Message sent to ${messagesSent} chat(s).`)
  if (file) parts.push(`File "${file.filename}" sent to ${filesSent} chat(s).`)
  if (errors.length > 0) parts.push(`Errors: ${errors.join('; ')}`)

  logger.info('Notification sent via notify tool', {
    agentId: ctx.agentId,
    messagesSent,
    filesSent,
    errors: errors.length
  })

  // A requested payload that reached nobody because every attempt failed is a failed
  // tool call — otherwise the agent sees success while the user received nothing
  // (unsupported adapter, platform size reject, etc.). Zero recipients with no failed
  // attempts (no chats configured) stays a normal result.
  const messageFailed = sanitizedMessage !== undefined && messagesSent === 0
  const fileFailed = file !== undefined && filesSent === 0
  const deliveryFailed = errors.length > 0 && (messageFailed || fileFailed)

  return {
    content: [{ type: 'text', text: parts.join(' ') }],
    ...(deliveryFailed ? { isError: true } : {})
  }
}

// ── Config tool handlers ──────────────────────────────────────────

function configStatus(ctx: AutonomyToolsContext): CallToolResult {
  const agent = agentService.getAgent(ctx.agentId)
  if (!agent) throw new Error(`Agent not found: ${ctx.agentId}`)

  const channels = channelService.listChannels({ agentId: ctx.agentId })

  const adapterStatuses = application.get('ChannelManager').getAdapterStatuses(ctx.agentId)
  const statusMap = new Map(adapterStatuses.map((s) => [s.channelId, s.connected]))

  const channelSummary = channels.map((ch) => ({
    id: ch.id,
    type: ch.type,
    name: ch.name,
    enabled: ch.isActive,
    connected: statusMap.get(ch.id) ?? false
  }))

  const result = {
    agentId: agent.id,
    name: agent.name,
    model: agent.model,
    supported_channel_types: Object.entries(CHANNEL_CONFIG_SCHEMAS).map(([type, schema]) => ({
      type,
      description: schema.description,
      required_fields: schema.required,
      optional_fields: schema.optional
    })),
    channels: channelSummary
  }

  logger.info('Config status queried', { agentId: ctx.agentId })
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
  }
}

async function configAddChannel(
  ctx: AutonomyToolsContext,
  args: ConfigInput,
  tasks?: TasksServerExtension,
  serverCtx?: ServerContext
): Promise<CallToolResult> {
  const { type, name, enabled, config: rawConfig } = args
  const authMode = args.auth_mode ?? 'credentials'

  if (!type) throw new Error("'type' is required for add_channel")
  if (!name) throw new Error("'name' is required for add_channel")

  const schema = CHANNEL_CONFIG_SCHEMAS[type]
  if (authMode === 'qr' && type !== 'wechat' && type !== 'feishu') {
    throw new Error(`QR authentication is not supported for ${type} channels`)
  }
  if (authMode === 'qr' && enabled === false) {
    throw new Error('QR authentication requires the channel to be enabled')
  }

  let cfg: Record<string, unknown> = rawConfig ?? {}
  if (authMode === 'qr' && type === 'wechat') {
    cfg = { ...rawConfig, token_path: '' }
  } else if (authMode === 'qr' && type === 'feishu') {
    const unverifiedChannels = channelService
      .listChannels({ agentId: ctx.agentId, type: 'feishu' })
      .filter((channel) => channel.type === 'feishu' && !(channel.config.app_id && channel.config.app_secret))

    if (unverifiedChannels.length > 1) {
      const channelIds = unverifiedChannels.map((channel) => channel.id).join(', ')
      throw new Error(
        `Multiple unverified Feishu channels already exist (${channelIds}). Use reconnect_channel with the intended channel_id instead of creating another channel.`
      )
    }

    const existingChannel = unverifiedChannels[0]
    cfg = {
      allowed_chat_ids: [],
      domain: 'feishu',
      ...existingChannel?.config,
      ...rawConfig,
      app_id: '',
      app_secret: '',
      encrypt_key: '',
      verification_token: ''
    }

    if (existingChannel) {
      const config = ChannelConfigSchema.parse({ type, ...cfg })
      const runUpdateQr = async () => {
        const { qrUrl } = await updateAgentChannelAndWaitForQr(
          existingChannel.id,
          ctx.agentId,
          { name, config, isActive: true },
          30_000
        )
        return await configReconnectChannel(ctx, existingChannel.id, qrUrl)
      }
      if (tasks && serverCtx) {
        return tasks.runAsTaskIfSupported(
          serverCtx,
          { pollIntervalMs: 1_500, ttlMs: 5 * 60_000, statusMessage: 'Waiting for channel QR code...' },
          runUpdateQr
        )
      }
      return await runUpdateQr()
    }
  }
  if (authMode === 'credentials') {
    for (const field of schema.required) {
      if (!cfg[field]) {
        throw new Error(`Missing required config field "${field}" for ${type} channel`)
      }
    }
  }

  const config = ChannelConfigSchema.parse({ type, ...cfg })
  const channelType = config.type

  // For channels that use QR-based setup (WeChat login, Feishu app registration),
  // connect is blocking (waits for QR scan), so run sync in background
  // and wait only for the QR URL to return it to the agent.
  if (authMode === 'qr') {
    const channelLabel = type === 'wechat' ? 'WeChat' : 'Feishu'
    const scanHint =
      type === 'wechat'
        ? 'scan with WeChat to log in'
        : 'scan with Feishu to create a bot app and obtain credentials automatically'

    const runQrAdd = async (): Promise<CallToolResult> => {
      try {
        const { channel: newChannel, qrUrl } = await createAgentChannelAndWaitForQr(
          {
            type: channelType,
            name,
            agentId: ctx.agentId,
            workspace: ctx.workspaceSource,
            config,
            isActive: enabled ?? true
          },
          30_000
        )
        const qrDataUrl = await QRCode.toDataURL(qrUrl, { width: 300, margin: 2 })
        // Extract base64 from data URI: "data:image/png;base64,..."
        const base64 = qrDataUrl.split(',')[1]

        logger.info(`${channelLabel} channel added, QR code generated`, {
          agentId: ctx.agentId,
          channelId: newChannel.id
        })
        return {
          content: [
            {
              type: 'text',
              text: `${channelLabel} channel created (ID: ${newChannel.id}). QR code generated — display it to the user so they can ${scanHint}.`
            },
            {
              type: 'image',
              data: base64,
              mimeType: 'image/png'
            }
          ]
        }
      } catch (err) {
        logger.warn(`Failed to get ${channelLabel} QR code`, {
          agentId: ctx.agentId,
          error: err instanceof Error ? err.message : String(err)
        })
        return {
          content: [
            {
              type: 'text',
              text: `Failed to set up ${channelLabel} channel: ${err instanceof Error ? err.message : String(err)}. The channel was not saved. Please try again.`
            }
          ],
          isError: true
        }
      }
    }
    if (tasks && serverCtx) {
      return tasks.runAsTaskIfSupported(
        serverCtx,
        { pollIntervalMs: 1_500, ttlMs: 5 * 60_000, statusMessage: `Waiting for ${channelLabel} QR code...` },
        runQrAdd
      )
    }
    return runQrAdd()
  }

  const newChannel = createAgentChannel({
    type: channelType,
    name,
    agentId: ctx.agentId,
    workspace: ctx.workspaceSource,
    config,
    isActive: enabled ?? true
  })

  logger.info('Channel added via config tool', { agentId: ctx.agentId, channelId: newChannel.id, type })
  return {
    content: [
      {
        type: 'text',
        text: `Channel added and activated:\n${JSON.stringify({ id: newChannel.id, type, name, enabled: newChannel.isActive }, null, 2)}`
      }
    ]
  }
}

/** Resolve a channel owned by this Agent; another Agent's channel reads as missing so existence never leaks. */
function getOwnedChannel(ctx: AutonomyToolsContext, channelId: string | undefined, action: string) {
  if (!channelId) throw new Error(`'channel_id' is required for ${action}`)
  const channel = channelService.getChannel(channelId)
  if (!channel || channel.agentId !== ctx.agentId) throw new Error(`Channel "${channelId}" not found`)
  return channel
}

function configUpdateChannel(ctx: AutonomyToolsContext, args: ConfigInput): CallToolResult {
  const existing = getOwnedChannel(ctx, args.channel_id, 'update_channel')

  const updates: Record<string, unknown> = {}
  if (args.name !== undefined) updates.name = args.name
  if (args.enabled !== undefined) updates.isActive = args.enabled
  if (args.config !== undefined) {
    updates.config = { ...existing.config, ...args.config }
  }

  updateAgentChannel(existing.id, updates)

  logger.info('Channel updated via config tool', { agentId: ctx.agentId, channelId: existing.id })
  return {
    content: [{ type: 'text', text: `Channel "${existing.id}" updated and reloaded.` }]
  }
}

async function configRemoveChannel(ctx: AutonomyToolsContext, args: ConfigInput): Promise<CallToolResult> {
  const channel = getOwnedChannel(ctx, args.channel_id, 'remove_channel')

  await deleteAgentChannel(channel.id)

  logger.info('Channel removed via config tool', { agentId: ctx.agentId, channelId: channel.id, type: channel.type })
  return {
    content: [{ type: 'text', text: `Channel "${channel.id}" (${channel.name}) removed.` }]
  }
}

async function configReconnectChannel(
  ctx: AutonomyToolsContext,
  channelId: string | undefined,
  preparedQrUrl?: string,
  tasks?: TasksServerExtension,
  serverCtx?: ServerContext
): Promise<CallToolResult> {
  const channel = getOwnedChannel(ctx, channelId, 'reconnect_channel')

  const needsQr =
    channel.type === 'wechat' || (channel.type === 'feishu' && !(channel.config.app_id && channel.config.app_secret))

  if (!needsQr) {
    await reconnectAgentChannel(channel.id)
    return {
      content: [{ type: 'text', text: `Channel "${channel.id}" reconnected.` }]
    }
  }

  const channelLabel = channel.type === 'wechat' ? 'WeChat' : 'Feishu'

  const runQrReconnect = async (): Promise<CallToolResult> => {
    try {
      const qrUrl = preparedQrUrl ?? (await reconnectAgentChannelWithQr(ctx.agentId, channel.id, 30_000))
      const qrDataUrl = await QRCode.toDataURL(qrUrl, { width: 300, margin: 2 })
      const base64 = qrDataUrl.split(',')[1]

      logger.info(`${channelLabel} channel reconnect QR generated`, { agentId: ctx.agentId, channelId: channel.id })
      return {
        content: [
          {
            type: 'text',
            text: `${channelLabel} channel "${channel.id}" needs re-authentication. Display this QR code for the user to scan.`
          },
          {
            type: 'image',
            data: base64,
            mimeType: 'image/png'
          }
        ]
      }
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: `Failed to generate QR for reconnect: ${err instanceof Error ? err.message : String(err)}`
          }
        ],
        isError: true
      }
    }
  }
  if (tasks && serverCtx && !preparedQrUrl) {
    return tasks.runAsTaskIfSupported(
      serverCtx,
      { pollIntervalMs: 1_500, ttlMs: 5 * 60_000, statusMessage: `Waiting for ${channelLabel} reconnect QR code...` },
      runQrReconnect
    )
  }
  return runQrReconnect()
}

function configRename(ctx: AutonomyToolsContext, args: ConfigInput): CallToolResult {
  const name = args.name?.trim()
  if (!name) throw new Error("'name' is required for rename")

  agentService.updateAgent(ctx.agentId, { name })

  logger.info('Agent renamed via config tool', { agentId: ctx.agentId, name })
  return {
    content: [{ type: 'text', text: `Agent renamed to "${name}".` }]
  }
}

function configSetBootstrap(ctx: AutonomyToolsContext, completed: boolean): CallToolResult {
  const updated = agentService.updateAgent(ctx.agentId, { configuration: { bootstrap_completed: completed } })
  if (!updated) throw new Error(`Agent not found: ${ctx.agentId}`)

  logger.info(completed ? 'Bootstrap marked as completed' : 'Bootstrap reset', { agentId: ctx.agentId })
  const text = completed
    ? 'Bootstrap is turned off for this agent. Stop onboarding now; future sessions will skip it unless the user asks to reset it.'
    : 'Bootstrap has been reset. The next session will run the onboarding flow.'
  return { content: [{ type: 'text', text }] }
}

function assertConfigMutationAuthorized(ctx: AutonomyToolsContext): void {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId)
  if (interaction.currentTurn === 'headless') {
    throw new Error(
      'Headless channel or scheduled turns cannot mutate agent configuration. Ask the user to make this change in Cherry Studio.'
    )
  }
}

async function runConfig(
  ctx: AutonomyToolsContext,
  args: ConfigInput,
  tasks?: TasksServerExtension,
  serverCtx?: ServerContext
): Promise<CallToolResult> {
  if (args.action !== 'status') assertConfigMutationAuthorized(ctx)
  switch (args.action) {
    case 'status':
      return configStatus(ctx)
    case 'rename':
      return configRename(ctx, args)
    case 'add_channel':
      return configAddChannel(ctx, args, tasks, serverCtx)
    case 'update_channel':
      return configUpdateChannel(ctx, args)
    case 'remove_channel':
      return configRemoveChannel(ctx, args)
    case 'reconnect_channel':
      return configReconnectChannel(ctx, args.channel_id, undefined, tasks, serverCtx)
    case 'complete_bootstrap':
      return configSetBootstrap(ctx, true)
    case 'reset_bootstrap':
      return configSetBootstrap(ctx, false)
  }
}

export function registerAutonomyTools(
  server: McpServer,
  ctx: AutonomyToolsContext,
  tasks?: TasksServerExtension
): void {
  server.registerTool(CRON_TOOL_NAME, { description: CRON_DESCRIPTION, inputSchema: CronInputSchema }, (args) =>
    runCron(ctx, args)
  )
  // Without recipients there is nothing notify could reach, so the tool is not offered at all.
  if (ctx.trustedNotifyChannels.length > 0) {
    const recipients = ctx.trustedNotifyChannels.map((channel) => `${channel.type} (${channel.id})`).join(', ')
    server.registerTool(
      NOTIFY_TOOL_NAME,
      { description: `${NOTIFY_DESCRIPTION} Configured recipients: ${recipients}.`, inputSchema: NotifyInputSchema },
      (args) => sendNotification(ctx, args)
    )
  }
  server.registerTool(
    CONFIG_TOOL_NAME,
    {
      description: ctx.selfConfigEnabled
        ? `${CONFIG_DESCRIPTION} Use ${CONFIG_UPDATE_TOOL_NAME} for other settings.`
        : CONFIG_DESCRIPTION,
      inputSchema: ConfigInputSchema
    },
    (args, serverCtx) => runConfig(ctx, args, tasks, serverCtx)
  )
  if (ctx.selfConfigEnabled) {
    server.registerTool(
      CONFIG_UPDATE_TOOL_NAME,
      {
        description:
          'Change your own settings: avatar, description, instructions, model, permission mode, skills, knowledge bases, MCP servers, built-in tools, reply language. Pass only the fields to change; the user approves every call.',
        inputSchema: SelfUpdateToolInputSchema,
        outputSchema: AgentConfigToolOutputSchema
      },
      (args) => {
        assertConfigMutationAuthorized(ctx)
        return toolOutput(updateAgentFromTool(ctx.agentId, args, { self: true }))
      }
    )
  }
  if (ctx.resourceCreateEnabled) {
    const fallbackModel = () => agentService.getAgent(ctx.agentId)?.model ?? undefined
    server.registerTool(
      AGENT_CREATE_TOOL_NAME,
      {
        description: CREATE_AGENT_TOOL_DESCRIPTION,
        inputSchema: CreateAgentToolInputSchema,
        outputSchema: AgentConfigToolOutputSchema
      },
      async (args) => {
        assertConfigMutationAuthorized(ctx)
        return toolOutput(await createAgentFromTool(args, { fallbackModel: fallbackModel() }))
      }
    )
    server.registerTool(
      ASSISTANT_CREATE_TOOL_NAME,
      {
        description: CREATE_ASSISTANT_TOOL_DESCRIPTION,
        inputSchema: CreateAssistantToolInputSchema,
        outputSchema: AssistantCreateToolOutputSchema
      },
      (args) => {
        assertConfigMutationAuthorized(ctx)
        return toolOutput(createAssistantFromTool(args, { fallbackModel: fallbackModel() }))
      }
    )
  }
  server.registerTool(
    SESSION_LIST_TOOL_NAME,
    {
      description:
        'List active Cherry Agent Sessions that can receive a message. Returns both agentId and sessionId for every address.',
      inputSchema: SessionListInputSchema
    },
    (args) => runSessionTool(ctx, () => listSessions(ctx, args))
  )
  server.registerTool(
    AGENT_LIST_TOOL_NAME,
    {
      description: 'List available Cherry Agents with their public identity and runtime readiness.',
      inputSchema: z.object({})
    },
    () => runSessionTool(ctx, () => listAgents(ctx), 'delegation-control')
  )
  server.registerTool(
    SESSION_SEARCH_TOOL_NAME,
    {
      description: 'Search visible Cherry Agent Sessions by metadata and message evidence.',
      inputSchema: SessionSearchInputSchema
    },
    (args) => runSessionTool(ctx, () => searchSessions(ctx, args))
  )
  server.registerTool(
    SESSION_READ_TOOL_NAME,
    {
      description:
        'Read messages from a Chat topic, Agent Session, or temp chat. Use message_id for one message; attachments are omitted.',
      inputSchema: SessionReadInputSchema
    },
    (args) => runSessionTool(ctx, () => readSession(args))
  )
  server.registerTool(
    SESSION_RENAME_TOOL_NAME,
    {
      description:
        'Rename the current Agent Session, or another Agent Session by id. The title is protected from automatic renaming.',
      inputSchema: SessionRenameInputSchema
    },
    (args) => runSessionTool(ctx, () => renameSession(ctx, args))
  )
  server.registerTool(
    SESSION_CREATE_TOOL_NAME,
    {
      description:
        "Create a Session and send its first message. Omit target_agent_id for this Agent; it inherits the current workspace. With target_agent_id, the Session uses that Agent's own most recent workspace, falling back to the current workspace when the Agent has no Session.",
      inputSchema: SessionCreateInputSchema
    },
    (args) => runSessionTool(ctx, () => createSession(ctx, args))
  )
  server.registerTool(
    DELEGATION_CANCEL_TOOL_NAME,
    {
      description:
        'Cancel one delegated task owned by this Session, using its requestId. Stopping a parent reply does not cancel its tasks.',
      inputSchema: z.strictObject({ request_id: z.string().trim().min(1) })
    },
    (args) =>
      runSessionTool(
        ctx,
        async () => {
          await application.get('AgentDelegationService').cancel(ctx.sessionId, args.request_id)
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, requestId: args.request_id }) }] }
        },
        'delegation-control'
      )
  )
  server.registerTool(
    DELEGATION_RESPOND_APPROVAL_TOOL_NAME,
    {
      description:
        'Arbitrate a pending tool permission request from a delegated subagent ("approve", "deny", or "ask_user" to escalate to the user).',
      inputSchema: z.strictObject({
        request_id: z.string().trim().min(1),
        approval_id: z.string().trim().min(1),
        decision: z.enum(['approve', 'deny', 'ask_user']),
        reason: z.string().trim().max(500).optional()
      })
    },
    (args) =>
      runSessionTool(
        ctx,
        () => {
          const result = application
            .get('AgentDelegationService')
            .arbitrate(ctx.sessionId, args.request_id, args.approval_id, args.decision, args.reason)
          return { content: [{ type: 'text', text: JSON.stringify(result) }] }
        },
        'delegation-approval'
      )
  )
  server.registerTool(
    AGENT_DELEGATE_TOOL_NAME,
    {
      description:
        'Delegate a project task to an enabled local Agent in a new dedicated Session. Uses the current project unless workspace_id is provided. Returns a durable request immediately; one terminal result arrives asynchronously. Runtime availability does not prove CLI authentication or model access.',
      inputSchema: AgentDelegateInputSchema
    },
    (args) => runSessionTool(ctx, () => delegateAgent(ctx, args), 'delegation-dispatch')
  )
  server.registerTool(
    SESSION_DELIVERIES_TOOL_NAME,
    {
      description: 'Inspect durable incoming or outgoing cross-Session requests, results, and delivery state.',
      inputSchema: SessionDeliveriesInputSchema
    },
    (args) => runSessionTool(ctx, () => listSessionDeliveries(ctx, args))
  )
  server.registerTool(
    SESSION_SEND_TOOL_NAME,
    {
      description:
        'Send a durable message to another Agent Session. Sender identity is injected by the runtime and cannot be set.',
      inputSchema: SessionSendInputSchema
    },
    (args) => runSessionTool(ctx, () => sendSessionMessage(ctx, args))
  )
  server.registerTool(
    MCP_TASK_LIST_TOOL_NAME,
    {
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
      description: 'Cancel an active background MCP task owned by this Session.',
      inputSchema: McpTaskCancelInputSchema
    },
    async (args) => {
      assertCurrentSessionIdentity(ctx)
      return cancelSessionMcpTask(ctx, args)
    }
  )
  server.registerTool(
    MCP_EVENTS_LIST_TOOL_NAME,
    {
      description: 'Discover available SEP-3415 event types across active MCP servers and Cherry internal signals.',
      inputSchema: McpEventsListInputSchema
    },
    async (args) => {
      assertCurrentSessionIdentity(ctx)
      return listMcpEventCatalog(args)
    }
  )
  server.registerTool(
    MCP_EVENTS_WATCH_TOOL_NAME,
    {
      description:
        'Subscribe to an MCP event type (push/poll). Requires interactive user approval; wakes the Session or runs as a standing trigger.',
      inputSchema: McpEventsWatchInputSchema
    },
    async (args) => {
      assertCurrentSessionIdentity(ctx)
      return watchMcpEvent(ctx, args)
    }
  )
  server.registerTool(
    MCP_EVENTS_UNWATCH_TOOL_NAME,
    {
      description: 'Unsubscribe and stop an active MCP event watch owned by this Agent or Session.',
      inputSchema: McpEventsUnwatchInputSchema
    },
    (args) => {
      assertCurrentSessionIdentity(ctx)
      return unwatchMcpEvent(ctx, args)
    }
  )
}
