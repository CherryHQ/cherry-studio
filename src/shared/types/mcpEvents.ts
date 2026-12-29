import * as z from 'zod'

import type * as Protocol from '@cherrystudio/protocol/domain/mcp'

import { McpServerOriginSchema } from './mcp'

export type {
  McpEventSubscriptionScope,
  McpEventSubscriptionLifecycle,
  McpEventDeliveryMode,
  McpEventPermissionProfile,
  McpEventSubscriptionStatus,
  McpEventSubscriptionReasonCode,
  McpEventSubscriptionSummary,
  McpEventCatalogItem
} from '@cherrystudio/protocol/domain/mcp'

/**
 * Shared Zod schemas and TypeScript contracts for agent-native MCP Events (`io.modelcontextprotocol/events`, SEP-3415).
 */
export const McpEventSubscriptionScopeSchema = z.enum([
  'session',
  'agent'
]) satisfies z.ZodType<Protocol.McpEventSubscriptionScope>

export const McpEventSubscriptionLifecycleSchema = z.enum([
  'once',
  'ttl',
  'manual',
  'persistent'
]) satisfies z.ZodType<Protocol.McpEventSubscriptionLifecycle>

export const McpEventDeliveryModeSchema = z.enum(['push', 'poll']) satisfies z.ZodType<Protocol.McpEventDeliveryMode>

export const McpEventPermissionProfileSchema = z.enum([
  'readonly_notify',
  'elevated'
]) satisfies z.ZodType<Protocol.McpEventPermissionProfile>

export const McpEventSubscriptionStatusSchema = z.enum([
  'active',
  'paused',
  'circuit_open',
  'error',
  'completed'
]) satisfies z.ZodType<Protocol.McpEventSubscriptionStatus>

export const MCP_EVENTS_CIRCUIT_BREAKER_LIMIT = 15

export const McpEventSubscriptionReasonCodeSchema = z.enum([
  'kill_switch',
  'server_changed',
  'circuit_breaker'
]) satisfies z.ZodType<Protocol.McpEventSubscriptionReasonCode>

export const McpEventSubscriptionSummarySchema = z.object({
  id: z.string(),
  scope: McpEventSubscriptionScopeSchema,
  agentId: z.string(),
  sessionId: z.string().nullable(),
  ...McpServerOriginSchema.shape,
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
}) satisfies z.ZodType<Protocol.McpEventSubscriptionSummary>

export const McpEventCatalogItemSchema = z.object({
  ...McpServerOriginSchema.shape,
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
  delivery: z.array(z.enum(['push', 'poll', 'webhook'])).optional(),
  supported: z.boolean(),
  preferredMode: McpEventDeliveryModeSchema.nullable(),
  unsupportedReason: z.string().optional()
}) satisfies z.ZodType<Protocol.McpEventCatalogItem>
