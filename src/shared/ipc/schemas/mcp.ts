import { GetPromptResultSchema } from '@modelcontextprotocol/core'
import * as z from 'zod'

import { ProtocolMcpInstallRequestSchema } from '@shared/data/types/mcpProtocolInstall'
import { McpServerSchema } from '@shared/data/types/mcpServer'
import type { McpProgressEvent, McpServerLogEntry } from '@shared/types/mcp'
import {
  McpPromptSchema,
  McpResourceSchema,
  McpResourceTemplateSchema,
  McpServerInstructionsSchema
} from '@shared/types/mcp'
import { McpAppMessageReferenceSchema } from '@shared/types/mcpApp'
import {
  McpEventCatalogItemSchema,
  type McpEventSubscriptionSummary,
  McpEventSubscriptionStatusSchema,
  McpEventSubscriptionSummarySchema
} from '@shared/types/mcpEvents'
import { McpSkillEntrySchema } from '@shared/types/mcpSkills'
import {
  McpTaskDetailSchema,
  McpTaskStatusSchema,
  type McpTaskSummary,
  McpTaskSummarySchema
} from '@shared/types/mcpTasks'

import { defineRoute } from '../define'

/**
 * MCP (Model Context Protocol) IPC schemas, grouped by subject:
 *   - `mcp.protocol_install.*` — one-shot external install preview handoff
 *   - `mcp.server.*` — server lifecycle + per-server queries (all serverId-scoped)
 *   - `mcp.tool.*`   — in-flight tool-call control
 * plus three push events. Handlers delegate to McpRuntimeService / McpCatalogService
 * (.dxt/.mcpb package uploads now route through plugin.install.preview_archive).
 *
 * `server.read_resource_preview` is typed, since its shape exists for the composer alone.
 */
const serverId = z.object({ serverId: z.string() })
const serverIdNonEmpty = z.object({ serverId: z.string().min(1) })
const protocolInstallRequestId = z.object({ requestId: z.uuid() })
const interactionDecision = z.enum(['accept', 'decline', 'cancel'])

export const localMcpPlacementSchema = z.object({
  sourceName: z.string(),
  configPath: z.string()
})

export const localMcpCandidateSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  type: z.enum(['stdio', 'sse', 'streamableHttp']),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  baseUrl: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  manualAuthEnvVars: z.array(z.string()).optional(),
  status: z.enum(['available', 'installed']),
  placements: z.array(localMcpPlacementSchema)
})

export type LocalMcpPlacement = z.infer<typeof localMcpPlacementSchema>
export type LocalMcpCandidate = z.infer<typeof localMcpCandidateSchema>

export const mcpRequestSchemas = {
  'mcp.app.open': defineRoute({
    input: McpAppMessageReferenceSchema.extend({ requestId: z.uuid() }),
    output: z.object({ id: z.uuid(), src: z.string(), partition: z.string(), origins: z.array(z.string()) })
  }),
  'mcp.app.close': defineRoute({ input: z.object({ id: z.uuid() }), output: z.void() }),
  'mcp.catalog.observe': defineRoute({ input: serverIdNonEmpty.extend({ requestId: z.uuid() }), output: z.void() }),
  'mcp.resource.observe': defineRoute({
    input: serverIdNonEmpty.extend({ requestId: z.uuid(), uri: z.string().min(1).max(8192) }),
    output: z.void()
  }),
  // Server lifecycle + per-server queries.
  'mcp.server.remove': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.restart': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.stop': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.authorize': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.cancel_authorization': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.refresh_tools': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.list_skills': defineRoute({
    input: serverIdNonEmpty.extend({ requestId: z.uuid(), includeDisabled: z.boolean().optional() }),
    output: McpSkillEntrySchema.array()
  }),
  'mcp.server.list_prompts': defineRoute({ input: serverIdNonEmpty, output: McpPromptSchema.array() }),
  'mcp.server.list_resources': defineRoute({ input: serverIdNonEmpty, output: McpResourceSchema.array() }),
  'mcp.server.list_resource_templates': defineRoute({
    input: serverIdNonEmpty,
    output: McpResourceTemplateSchema.array()
  }),
  'mcp.server.get_instructions': defineRoute({
    input: serverIdNonEmpty,
    output: McpServerInstructionsSchema.optional()
  }),
  'mcp.server.get_prompt': defineRoute({
    input: z.object({
      serverId: z.string().min(1),
      name: z.string().min(1),
      requestId: z.uuid().optional(),
      topicId: z.string().optional(),
      args: z.record(z.string(), z.string()).optional()
    }),
    output: GetPromptResultSchema
  }),
  // Bounded read for the composer: capped main-side so an oversized resource never crosses IPC in
  // full just to be discarded (`readMcpResourcePreview`).
  'mcp.server.read_resource_preview': defineRoute({
    input: z.object({
      serverId: z.string().min(1),
      uri: z.string().min(1),
      maxChars: z.number().int().positive().max(65_536),
      refresh: z.boolean().optional(),
      requestId: z.uuid().optional(),
      topicId: z.string().optional()
    }),
    output: z.object({
      text: z.string(),
      totalChars: z.number().int().nonnegative(),
      mimeType: z.string().optional(),
      isBinary: z.boolean()
    })
  }),
  'mcp.server.get_version': defineRoute({
    // `connect: false` reads an existing connection only, so passive views never start sign-in.
    input: serverIdNonEmpty.extend({ connect: z.boolean().optional() }),
    output: z.string().nullable()
  }),
  'mcp.server.get_logs': defineRoute({ input: serverIdNonEmpty, output: z.custom<McpServerLogEntry[]>() }),
  'mcp.server.discover_local': defineRoute({
    input: z.void(),
    output: z.array(localMcpCandidateSchema)
  }),
  'mcp.protocol_install.list_pending': defineRoute({
    input: z.void(),
    output: ProtocolMcpInstallRequestSchema.array()
  }),
  'mcp.protocol_install.install': defineRoute({
    input: protocolInstallRequestId,
    output: McpServerSchema.array()
  }),
  'mcp.protocol_install.cancel': defineRoute({ input: protocolInstallRequestId, output: z.void() }),
  // In-flight tool-call control. `scope` is the caller-isolation key the call was registered
  // under (topicId for chat) — abort only matches within the same scope.
  'mcp.tool.abort_call': defineRoute({
    input: z.object({ callId: z.string().min(1), scope: z.string().min(1).optional() }),
    output: z.boolean()
  }),
  'mcp.interaction.respond': defineRoute({
    input: z.object({
      requestId: z.string().min(1),
      decision: interactionDecision,
      value: z.unknown().optional()
    }),
    output: z.boolean()
  }),
  'mcp.request.cancel': defineRoute({ input: z.object({ requestId: z.uuid() }), output: z.void() }),
  // Background MCP task control & input_required verification.
  'mcp.task.list': defineRoute({
    input: z.object({
      sessionId: z.string().optional(),
      topicId: z.string().optional(),
      status: McpTaskStatusSchema.optional(),
      includeTerminal: z.boolean().optional()
    }),
    output: McpTaskSummarySchema.array()
  }),
  'mcp.task.get': defineRoute({
    input: z.object({ taskId: z.string().min(1) }),
    output: McpTaskDetailSchema.nullable()
  }),
  'mcp.task.cancel': defineRoute({
    input: z.object({ taskId: z.string().min(1) }),
    output: z.boolean()
  }),
  'mcp.task.respond_input': defineRoute({
    input: z.object({
      taskId: z.string().min(1),
      decision: interactionDecision,
      value: z.unknown().optional(),
      responses: z
        .record(
          z.string(),
          z.object({
            decision: interactionDecision,
            value: z.unknown().optional()
          })
        )
        .optional(),
      questionDigest: z.string().optional()
    }),
    output: z.boolean()
  }),
  // MCP Events discovery and durable subscriptions.
  'mcp.events.list_catalog': defineRoute({
    input: z.object({ serverId: z.string().optional() }),
    output: McpEventCatalogItemSchema.array()
  }),
  'mcp.events.list_subscriptions': defineRoute({
    input: z.object({
      agentId: z.string().optional(),
      sessionId: z.string().optional(),
      status: McpEventSubscriptionStatusSchema.optional()
    }),
    output: McpEventSubscriptionSummarySchema.array()
  }),
  'mcp.events.pause_subscription': defineRoute({
    input: z.object({ subscriptionId: z.string().min(1) }),
    output: z.boolean()
  }),
  'mcp.events.resume_subscription': defineRoute({
    input: z.object({ subscriptionId: z.string().min(1) }),
    output: z.boolean()
  }),
  'mcp.events.delete_subscription': defineRoute({
    input: z.object({ subscriptionId: z.string().min(1) }),
    output: z.boolean()
  }),
  'mcp.events.kill_all': defineRoute({
    input: z.void(),
    output: z.number().int().nonnegative()
  })
}

export type McpEventSchemas = {
  'mcp.app.state_changed': { id: string; state: 'ready' | 'size' | 'closed' | 'error'; height?: number }
  'mcp.catalog.changed': { serverId: string; kind: 'prompts' | 'resources' | 'events' }
  'mcp.resource.changed': {
    requestId: string
    serverId: string
    uri: string
    state: 'subscribed' | 'reconnecting' | 'unsupported' | 'closed' | 'updated'
  }
  'mcp.server.log': McpServerLogEntry & { serverId: string }
  'mcp.tool.call_progress': McpProgressEvent
  'mcp.interaction.requested': {
    serverId: string
    serverName: string
    sourceRequestId?: string
    requestId: string
    topicId: string
    kind: 'elicitation' | 'sampling' | 'roots'
    payload: unknown
    taskId?: string
    toolName?: string
    questionDigest?: string
  }
  'mcp.interaction.ended': { requestId: string }
  'mcp.task.updated': McpTaskSummary
  'mcp.events.subscription_updated': McpEventSubscriptionSummary
}
