import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { mcpServerTable } from './mcpServer'

// Null inherits the declaration. A session server is scoped to its owning plugin component.
export const mcpToolOverrideTable = sqliteTable(
  'mcp_tool_override',
  {
    serverId: text()
      .notNull()
      .references(() => mcpServerTable.id, { onDelete: 'cascade' }),
    toolName: text().notNull(),
    enabled: integer({ mode: 'boolean' }),
    autoApprove: integer({ mode: 'boolean' })
  },
  (t) => [primaryKey({ columns: [t.serverId, t.toolName] })]
)
