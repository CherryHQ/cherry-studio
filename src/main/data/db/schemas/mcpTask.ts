import type { CallToolResult } from '@modelcontextprotocol/client'
import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'

/**
 * Durable record of background MCP tasks (`io.modelcontextprotocol/tasks`, SEP-2663)
 * so detached tool calls, `input_required` prompts, and wakeup notifications survive
 * transient UI disconnects and app restarts within their server-granted TTL.
 */
export const mcpTaskTable = sqliteTable(
  'mcp_task',
  {
    id: uuidPrimaryKey(),
    serverId: text().notNull(),
    serverName: text().notNull(),
    serverKey: text().notNull(),
    remoteTaskId: text().notNull(),
    toolName: text().notNull(),
    agentId: text(),
    sessionId: text(),
    topicId: text(),
    status: text().notNull(),
    statusMessage: text(),
    pollIntervalMs: integer(),
    ttlMs: integer(),
    expiresAt: integer(),
    pendingInputRequestsJson: text({ mode: 'json' }).$type<Record<string, unknown>>(),
    questionDigest: text(),
    resultJson: text({ mode: 'json' }).$type<CallToolResult>(),
    errorText: text(),
    detached: integer({ mode: 'boolean' }).notNull().default(false),
    cancelRequestedAt: integer(),
    pendingWakeStatus: text(),
    wakeSentAt: integer(),
    lastWokeStatus: text(),

    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('mcp_task_server_remote_uidx').on(t.serverId, t.serverKey, t.remoteTaskId),
    index('mcp_task_session_status_idx').on(t.sessionId, t.status),
    index('mcp_task_status_expires_idx').on(t.status, t.expiresAt),
    index('mcp_task_pending_wake_idx').on(t.pendingWakeStatus),
    check(
      'mcp_task_status_check',
      sql`${t.status} IN ('working', 'input_required', 'completed', 'failed', 'cancelled')`
    )
  ]
)

export type InsertMcpTaskRow = typeof mcpTaskTable.$inferInsert
export type McpTaskRow = typeof mcpTaskTable.$inferSelect
