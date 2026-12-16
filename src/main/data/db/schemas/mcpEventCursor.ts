import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'
import { jobScheduleTable } from './job'
import { mcpServerTable } from './mcpServer'

export interface McpEventPendingBatch {
  events: Array<{ eventId: string; timestamp?: string; data?: unknown }>
  truncated: boolean
}

/**
 * 1:1 protocol checkpoint satellite table for `job_schedule` rows with
 * `trigger.kind = 'mcp_event'` (SEP-3415). Keeps high-frequency cursor,
 * eventId dedup window, and crash-safe pending batch out of `job_schedule`.
 */
export const mcpEventCursorTable = sqliteTable(
  'mcp_event_cursor',
  {
    scheduleId: text()
      .primaryKey()
      .references(() => jobScheduleTable.id, { onDelete: 'cascade' }),
    /** Real FK to `mcp_server.id` for external MCP servers; NULL for in-process host events (`internalEventRegistry`). */
    serverId: text().references(() => mcpServerTable.id, { onDelete: 'cascade' }),
    serverKey: text().notNull(),
    cursor: text(),
    recentEventIds: text({ mode: 'json' }).$type<string[]>(),
    pendingBatch: text({ mode: 'json' }).$type<McpEventPendingBatch | null>(),
    ...createUpdateTimestamps
  },
  (t) => [index('mcp_event_cursor_server_id_idx').on(t.serverId)]
)

export type InsertMcpEventCursorRow = typeof mcpEventCursorTable.$inferInsert
export type McpEventCursorRow = typeof mcpEventCursorTable.$inferSelect
