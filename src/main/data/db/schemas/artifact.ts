import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { uuidPrimaryKey } from './_columnHelpers'
import { agentTable } from './agent'
import { agentSessionTable } from './agentSession'

/**
 * Outputs of an Agent (workspace files reported through `report_artifacts` or generated images
 * persisted as `file_entry` rows), owned by a session and agent.
 */
export const artifactTable = sqliteTable(
  'artifact',
  {
    id: uuidPrimaryKey(),
    agentId: text()
      .notNull()
      .references(() => agentTable.id, { onDelete: 'cascade' }),
    sessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    /** Path relative to the session workspace; legacy rows may store an absolute path. */
    path: text(),
    /** Managed file (e.g. `generate_image` output). No FK: an output must not keep its file
     * from cleanup, and a removed file shows as unavailable. */
    fileEntryId: text(),
    title: text().notNull(),
    // Null when the size was unknown at report time.
    size: integer(),
    // Moves forward when a session reports the same path again.
    reportedAt: integer().notNull().$defaultFn(Date.now)
  },
  (t) => [
    uniqueIndex('artifact_session_path_uq').on(t.sessionId, t.path),
    index('artifact_agent_reported_idx').on(t.agentId, t.reportedAt),
    index('artifact_file_entry_idx').on(t.fileEntryId),
    check(
      'artifact_owner_check',
      sql`(${t.path} IS NOT NULL AND ${t.fileEntryId} IS NULL) OR (${t.path} IS NULL AND ${t.fileEntryId} IS NOT NULL)`
    )
  ]
)

export type ArtifactRow = typeof artifactTable.$inferSelect
