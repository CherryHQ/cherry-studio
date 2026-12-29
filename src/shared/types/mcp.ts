import { PromptSchema, ResourceSchema, ResourceTemplateSchema } from '@modelcontextprotocol/core'
import * as z from 'zod'

import type * as Protocol from '@cherrystudio/protocol/domain/mcp'
import { persistedResourceBlobRefSchema, type PersistedResourceBlobRef } from '@shared/ai/toolMediaRef'

export type {
  McpPrompt,
  McpPromptArguments,
  McpResourceTemplate,
  McpServerInstructions,
  McpTool,
  McpServerOrigin,
  McpSessionOwner,
  McpProgressEvent,
  McpServerLogEntry
} from '@cherrystudio/protocol/domain/mcp'

export type McpResource = Protocol.McpResource & { blobRef?: PersistedResourceBlobRef }

export const McpSessionOwnerSchema = z.strictObject({
  agentId: z.string().min(1),
  sessionId: z.string().min(1)
}) satisfies z.ZodType<Protocol.McpSessionOwner>

export const McpServerOriginSchema = z.object({
  serverId: z.string(),
  serverName: z.string()
}) satisfies z.ZodType<Protocol.McpServerOrigin>
const serverOrigin = McpServerOriginSchema.shape

export const MCP_SERVER_INSTRUCTIONS_MAX_CHARS = 32_768
export const McpServerInstructionsSchema = z.object({
  ...serverOrigin,
  text: z.string().max(MCP_SERVER_INSTRUCTIONS_MAX_CHARS),
  truncated: z.boolean()
}) satisfies z.ZodType<Protocol.McpServerInstructions>

export const McpPromptSchema = PromptSchema.extend({
  ...serverOrigin,
  id: z.string()
}) satisfies z.ZodType<Protocol.McpPrompt>
export const McpResourceSchema = ResourceSchema.extend({
  ...serverOrigin,
  text: z.string().optional(),
  blob: z.string().optional(),
  blobRef: persistedResourceBlobRefSchema.optional()
}) satisfies z.ZodType<McpResource>
export const McpResourceTemplateSchema = ResourceTemplateSchema.extend(
  serverOrigin
) satisfies z.ZodType<Protocol.McpResourceTemplate>
