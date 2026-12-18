import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { assertPluginEnabled, eventsPlugin } from '@main/services/plugins/builtinAgentPlugins'
import {
  MCP_EVENTS_LIST_TOOL_NAME,
  MCP_EVENTS_WATCH_TOOL_NAME,
  MCP_EVENTS_UNWATCH_TOOL_NAME
} from '@shared/ai/builtinTools'

import type { AutonomyToolsContext } from './cherryAutonomyTools'
import { assertCurrentSessionIdentity, readonlyEventTurnError } from './sessionIdentity'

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

export function registerMcpEvents(server: McpServer, ctx: AutonomyToolsContext) {
  server.registerTool(
    MCP_EVENTS_LIST_TOOL_NAME,
    {
      title: 'List MCP events',
      description: 'Discover available SEP-3415 event types across active MCP servers and Cherry internal signals.',
      inputSchema: McpEventsListInputSchema
    },
    async (args) => {
      assertPluginEnabled(eventsPlugin)
      assertCurrentSessionIdentity(ctx)
      return listMcpEventCatalog(args)
    }
  )
  server.registerTool(
    MCP_EVENTS_WATCH_TOOL_NAME,
    {
      title: 'Subscribe to MCP events',
      description:
        'Subscribe to an MCP event type (push/poll). Requires interactive user approval; wakes the Session or runs as a standing trigger.',
      inputSchema: McpEventsWatchInputSchema
    },
    async (args) => {
      assertPluginEnabled(eventsPlugin)
      assertCurrentSessionIdentity(ctx)
      return watchMcpEvent(ctx, args)
    }
  )
  server.registerTool(
    MCP_EVENTS_UNWATCH_TOOL_NAME,
    {
      title: 'Unsubscribe from MCP events',
      description: 'Unsubscribe and stop an active MCP event watch owned by this Agent or Session.',
      inputSchema: McpEventsUnwatchInputSchema
    },
    (args) => {
      assertPluginEnabled(eventsPlugin)
      assertCurrentSessionIdentity(ctx)
      return unwatchMcpEvent(ctx, args)
    }
  )
}
