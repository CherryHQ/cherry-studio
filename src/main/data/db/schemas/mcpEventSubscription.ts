import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'

/**
 * Durable record of MCP Events subscriptions (`io.modelcontextprotocol/events`, SEP-3415),
 * supporting session-scoped ephemeral watches and agent-scoped standing triggers with cursor
 * watermarking, eventId dedup, and consecutive-unattended circuit breaking.
 */
export const mcpEventSubscriptionTable = sqliteTable(
  'mcp_event_subscription',
  {
    id: uuidPrimaryKey(),
    scope: text().notNull(),
    agentId: text().notNull(),
    sessionId: text(),
    serverId: text().notNull(),
    serverName: text().notNull(),
    serverKey: text().notNull(),
    eventName: text().notNull(),
    argumentsJson: text({ mode: 'json' }).$type<Record<string, unknown>>(),
    deliveryMode: text().notNull(),
    lifecycle: text().notNull(),
    expiresAt: integer(),
    debounceMs: integer().notNull().default(3000),
    instruction: text().notNull(),
    reuseSession: integer({ mode: 'boolean' }).notNull().default(false),
    stickySessionId: text(),
    permissionProfile: text().notNull().default('readonly_notify'),
    cursor: text(),
    recentEventIdsJson: text({ mode: 'json' }).$type<string[]>(),
    pendingBatchJson: text({ mode: 'json' }).$type<{
      events: Array<{ eventId: string; timestamp?: string; data?: unknown }>
      truncated: boolean
    } | null>(),
    consecutiveAutoFires: integer().notNull().default(0),
    status: text().notNull().default('active'),
    lastError: text(),
    lastFiredAt: integer(),

    ...createUpdateTimestamps
  },
  (t) => [
    index('mcp_event_sub_server_status_idx').on(t.serverId, t.status),
    index('mcp_event_sub_agent_status_idx').on(t.agentId, t.status),
    index('mcp_event_sub_session_idx').on(t.sessionId),
    check('mcp_event_sub_scope_check', sql`${t.scope} IN ('session', 'agent')`),
    check('mcp_event_sub_delivery_check', sql`${t.deliveryMode} IN ('push', 'poll')`),
    check('mcp_event_sub_lifecycle_check', sql`${t.lifecycle} IN ('once', 'ttl', 'manual', 'persistent')`),
    check('mcp_event_sub_permission_check', sql`${t.permissionProfile} IN ('readonly_notify', 'elevated')`),
    check('mcp_event_sub_status_check', sql`${t.status} IN ('active', 'paused', 'circuit_open', 'error', 'completed')`)
  ]
)

export type InsertMcpEventSubscriptionRow = typeof mcpEventSubscriptionTable.$inferInsert
export type McpEventSubscriptionRow = typeof mcpEventSubscriptionTable.$inferSelect
