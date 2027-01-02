import { GetPromptResultSchema, PromptSchema, ResourceSchema, ResourceTemplateSchema } from '@modelcontextprotocol/core'
import { EventDescriptorSchema } from '@modelcontextprotocol/core/ext/events'
import { SkillSchema } from '@modelcontextprotocol/core/ext/skills'
import * as z from 'zod'

import type * as Protocol from '@cherrystudio/protocol/domain/mcp'
import { McpEventDeliveryModeSchema } from '@shared/data/api/schemas/mcpAutomations'
import { ProtocolMcpInstallRequestSchema } from '@shared/data/types/mcpProtocolInstall'
import { McpServerSchema } from '@shared/data/types/mcpServer'
import { MCP_SERVER_INSTRUCTIONS_MAX_CHARS } from '@shared/utils/mcp'

import { defineRoute } from '../define'

const owner = z.strictObject({
  agentId: z.string().min(1),
  sessionId: z.string().min(1)
}) satisfies z.ZodType<Protocol.McpSessionOwner>

const serverOrigin = { serverId: z.string(), serverName: z.string() }
const instructions = z.object({
  ...serverOrigin,
  text: z.string().max(MCP_SERVER_INSTRUCTIONS_MAX_CHARS),
  truncated: z.boolean()
}) satisfies z.ZodType<Protocol.McpServerInstructions>
const prompt = PromptSchema.extend({ ...serverOrigin, id: z.string() }) satisfies z.ZodType<Protocol.McpPrompt>
const resource = ResourceSchema.extend({
  ...serverOrigin,
  text: z.string().optional(),
  blob: z.string().optional()
}) satisfies z.ZodType<Protocol.McpResource>
const template = ResourceTemplateSchema.extend(serverOrigin) satisfies z.ZodType<Protocol.McpResourceTemplate>
const skill = SkillSchema.extend(serverOrigin) satisfies z.ZodType<Protocol.McpSkillEntry>
const event = EventDescriptorSchema.shape
const eventCatalogItem = z.object({
  ...serverOrigin,
  name: event.name,
  title: z.string().optional(),
  description: event.description,
  inputSchema: event.inputSchema.optional(),
  payloadSchema: event.payloadSchema.optional(),
  delivery: event.delivery.optional(),
  supported: z.boolean(),
  preferredMode: McpEventDeliveryModeSchema.nullable(),
  unsupportedReason: z.string().optional()
}) satisfies z.ZodType<Protocol.McpEventCatalogItem>

const serverId = z.object({ serverId: z.string() })
const serverIdNonEmpty = z.object({ serverId: z.string().min(1) })
const catalogSource = serverIdNonEmpty.extend({ owner: owner.optional() })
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
    input: z.object({
      topicId: z.string().min(1),
      messageId: z.string().min(1),
      toolCallId: z.string().min(1),
      requestId: z.uuid()
    }),
    output: z.object({
      id: z.uuid(),
      src: z.string(),
      partition: z.string(),
      origins: z.array(z.string()),
      prefersBorder: z.boolean()
    })
  }),
  'mcp.app.close': defineRoute({ input: z.object({ id: z.uuid() }), output: z.void() }),
  'mcp.catalog.observe': defineRoute({ input: serverIdNonEmpty.extend({ requestId: z.uuid() }), output: z.void() }),
  'mcp.resource.observe': defineRoute({
    input: serverIdNonEmpty.extend({ requestId: z.uuid(), uri: z.string().min(1).max(8192) }),
    output: z.void()
  }),
  // Server lifecycle + per-server queries.
  'mcp.server.remove': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.was_removed': defineRoute({ input: serverIdNonEmpty, output: z.boolean() }),
  'mcp.server.restart': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.stop': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.authorize': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.submit_oauth_callback': defineRoute({
    input: z.object({ serverId: z.string().min(1), callbackUrl: z.string().min(1) }),
    output: z.void()
  }),
  'mcp.server.cancel_authorization': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.refresh_tools': defineRoute({ input: serverId, output: z.void() }),
  'mcp.server.list_skills': defineRoute({
    input: catalogSource.extend({ requestId: z.uuid(), includeDisabled: z.boolean().optional() }),
    output: skill.array()
  }),
  'mcp.server.list_prompts': defineRoute({ input: catalogSource, output: prompt.array() }),
  'mcp.server.list_resources': defineRoute({ input: catalogSource, output: resource.array() }),
  'mcp.server.list_resource_templates': defineRoute({
    input: catalogSource,
    output: template.array()
  }),
  'mcp.server.get_instructions': defineRoute({
    input: serverIdNonEmpty,
    output: instructions.optional()
  }),
  'mcp.server.get_prompt': defineRoute({
    input: catalogSource.extend({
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
    input: catalogSource.extend({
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
  'mcp.server.get_logs': defineRoute({ input: serverIdNonEmpty, output: z.custom<Protocol.McpServerLogEntry[]>() }),
  'mcp.server.import_local': defineRoute({ input: z.strictObject({ id: z.string().min(1) }), output: z.void() }),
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
  'mcp.package.get_resolved_config': defineRoute({
    input: serverIdNonEmpty,
    output: z
      .object({
        command: z.string(),
        args: z.array(z.string()),
        env: z.record(z.string(), z.string())
      })
      .nullable()
  }),
  // Background MCP task control & input_required verification (persisted reads live on DataApi `/mcp-tasks`).
  'mcp.task.cancel': defineRoute({
    input: z.object({ taskId: z.string().min(1), sessionId: z.string().min(1).optional() }),
    output: z.boolean()
  }),
  'mcp.task.respond_input': defineRoute({
    input: z.object({
      taskId: z.string().min(1),
      sessionId: z.string().min(1).optional(),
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
  // MCP Events discovery and runner control (persisted subscriptions live on DataApi `/mcp-event-subscriptions`).
  'mcp.events.list_catalog': defineRoute({
    input: z.object({ serverId: z.string().optional() }),
    output: eventCatalogItem.array()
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
  'mcp.server.log': Protocol.McpServerLogEntry & { serverId: string }
  'mcp.tool.call_progress': Protocol.McpProgressEvent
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
}
