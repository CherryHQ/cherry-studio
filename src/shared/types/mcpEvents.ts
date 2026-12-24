import * as z from 'zod'

/**
 * Shared Zod schemas and TypeScript contracts for agent-native MCP Events (`io.modelcontextprotocol/events`, SEP-3415).
 */
export const McpEventSubscriptionScopeSchema = z.enum(['session', 'agent'])
export type McpEventSubscriptionScope = z.infer<typeof McpEventSubscriptionScopeSchema>

export const McpEventSubscriptionLifecycleSchema = z.enum(['once', 'ttl', 'manual', 'persistent'])
export type McpEventSubscriptionLifecycle = z.infer<typeof McpEventSubscriptionLifecycleSchema>

export const McpEventDeliveryModeSchema = z.enum(['push', 'poll'])
export type McpEventDeliveryMode = z.infer<typeof McpEventDeliveryModeSchema>

export const McpEventPermissionProfileSchema = z.enum(['readonly_notify', 'elevated'])
export type McpEventPermissionProfile = z.infer<typeof McpEventPermissionProfileSchema>

export const McpEventSubscriptionStatusSchema = z.enum(['active', 'paused', 'circuit_open', 'error', 'completed'])
export type McpEventSubscriptionStatus = z.infer<typeof McpEventSubscriptionStatusSchema>

export const MCP_EVENTS_CIRCUIT_BREAKER_LIMIT = 15

export const McpEventSubscriptionReasonCodeSchema = z.enum(['kill_switch', 'server_changed', 'circuit_breaker'])
export type McpEventSubscriptionReasonCode = z.infer<typeof McpEventSubscriptionReasonCodeSchema>

export const McpEventSubscriptionSummarySchema = z.object({
  id: z.string(),
  scope: McpEventSubscriptionScopeSchema,
  agentId: z.string(),
  sessionId: z.string().nullable(),
  serverId: z.string(),
  serverName: z.string(),
  eventName: z.string(),
  deliveryMode: McpEventDeliveryModeSchema,
  lifecycle: McpEventSubscriptionLifecycleSchema,
  expiresAt: z.number().int().nullable(),
  debounceMs: z.number().int().positive(),
  instruction: z.string(),
  reuseSession: z.boolean(),
  permissionProfile: McpEventPermissionProfileSchema,
  consecutiveAutoFires: z.number().int().nonnegative(),
  status: McpEventSubscriptionStatusSchema,
  lastError: z.string().nullable(),
  lastErrorCode: McpEventSubscriptionReasonCodeSchema.nullable(),
  lastFiredAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
})
export type McpEventSubscriptionSummary = z.infer<typeof McpEventSubscriptionSummarySchema>

export const McpEventCatalogItemSchema = z.object({
  serverId: z.string(),
  serverName: z.string(),
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
  delivery: z.array(z.enum(['push', 'poll', 'webhook'])).optional(),
  supported: z.boolean(),
  preferredMode: McpEventDeliveryModeSchema.nullable(),
  unsupportedReason: z.string().optional()
})
export type McpEventCatalogItem = z.infer<typeof McpEventCatalogItemSchema>
