import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import { primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { EndpointType } from '@shared/data/types/model'

import { createUpdateTimestamps } from './_columnHelpers'
import { agentSessionTable } from './agentSession'

export interface ClaudeCodeReplayState {
  modelAddress: string
  endpointType?: EndpointType
  metadata: SharedV3ProviderMetadata
}

export type ClaudeCodeReplayEntry = ClaudeCodeReplayState | 'ambiguous' | null

/**
 * Provider replay state for one assistant content block of a Claude Code Session, keyed by the block fingerprint.
 * One row per block keeps each gateway turn's read and write proportional to that turn, not to the Session's history.
 */
export const agentSessionClaudeCodeReplayTable = sqliteTable(
  'agent_session_claude_code_replay',
  {
    sessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    key: text().notNull(),
    state: text({ mode: 'json' }).$type<ClaudeCodeReplayEntry>(),
    ...createUpdateTimestamps
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.key] })]
)

export type AgentSessionClaudeCodeReplayRow = typeof agentSessionClaudeCodeReplayTable.$inferSelect
export type InsertAgentSessionClaudeCodeReplayRow = typeof agentSessionClaudeCodeReplayTable.$inferInsert
