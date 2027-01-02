import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import { sql } from 'drizzle-orm'
import { type AnySQLiteColumn, check, index, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import type { EndpointType } from '@shared/data/types/model'

import { createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'
import { agentDurableStoreTable } from './agentDurableStore'
import { agentProviderTable } from './agentProvider'
import { agentSessionTable } from './agentSession'

export type AgentSessionContextRuntimeKind = 'pi-durable' | 'claude-code' | 'local'

export interface AgentSessionContextRuntimeMeta {
  configDir?: string
  /** SHA-256 digest of the last fallback `<agent_instructions>` delivered into this native thread. */
  injectedPromptHash?: string
  /** SHA-256 digest of the last `<agent_identity>` snapshot delivered into this native thread. */
  injectedIdentityHash?: string
  /** SHA-256 digest of the last `<attached_skills>` snapshot delivered into this native thread. */
  injectedSkillsHash?: string
}

export interface ClaudeCodeReplayState {
  modelAddress: string
  endpointType?: EndpointType
  metadata: SharedV3ProviderMetadata
}

export type ClaudeCodeReplayEntry = ClaudeCodeReplayState | 'ambiguous' | null

export interface AgentSessionProjectionState {
  nativePrefixDiverged?: boolean
  claudeCodeReplay?: Record<string, ClaudeCodeReplayEntry>
  root?: {
    version?: 2 | 3
    sources: Record<string, { messageId: string } & ({ partIds: string[] } | { offset: number; count: number })>
    removed: string[]
  }
  child?: {
    sources: Record<string, string>
    gap?: string
    removed?: readonly string[]
    composition?: Record<string, { messageId: string; parts: number[] }[]>
  }
  /**
   * Last stale-resume reset boundary this binding has already survived.
   * Rotation is limited to the invalidated binding: once a context records the
   * boundary it was rotated/allocated for, later native changes on descendants
   * (e.g. `/clear`) fork a separate context instead of rewriting this one in
   * place, preserving observers holding `(contextId, nativeThreadId)` (#23519).
   */
  staleResetHandled?: string
}

export const agentSessionContextTable = sqliteTable(
  'agent_session_context',
  {
    id: uuidPrimaryKey(),
    parentContextId: text().references((): AnySQLiteColumn => agentSessionContextTable.id, { onDelete: 'cascade' }),
    spawnToolCallId: text(),
    sessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    runtimeKind: text({ enum: ['pi-durable', 'claude-code', 'local'] }).notNull(),
    status: text({ enum: ['pending', 'active', 'reclaimable'] })
      .notNull()
      .default('pending'),
    nativeThreadId: text(),
    durableStoreId: text().references(() => agentDurableStoreTable.id, { onDelete: 'restrict' }),
    localProviderId: text().references(() => agentProviderTable.id, { onDelete: 'restrict' }),
    runtimeMeta: text({ mode: 'json' }).$type<AgentSessionContextRuntimeMeta>(),
    handoffCutoffMessageId: text(),
    handoffStatus: text({ enum: ['none', 'pending', 'delivered'] })
      .notNull()
      .default('none'),
    projectionState: text({ mode: 'json' }).$type<AgentSessionProjectionState>(),
    ...createUpdateTimestamps
  },
  (t) => [
    index('agent_session_context_durable_store_status_idx').on(t.durableStoreId, t.status),
    index('agent_session_context_durable_native_idx').on(t.durableStoreId, t.nativeThreadId),
    index('agent_session_context_session_status_idx').on(t.sessionId, t.status),
    index('agent_session_context_local_provider_idx').on(t.localProviderId),
    index('agent_session_context_kind_native_idx').on(t.runtimeKind, t.nativeThreadId),
    index('agent_session_context_active_status_idx')
      .on(t.status)
      .where(sql`${t.status} IN ('pending', 'active')`),
    uniqueIndex('agent_session_context_child_uniq').on(t.parentContextId, t.nativeThreadId),
    uniqueIndex('agent_session_context_durable_native_uniq')
      .on(t.sessionId, t.durableStoreId, t.nativeThreadId)
      .where(sql`${t.durableStoreId} IS NOT NULL`),
    uniqueIndex('agent_session_context_local_native_uniq')
      .on(t.sessionId, t.localProviderId, t.nativeThreadId)
      .where(sql`${t.localProviderId} IS NOT NULL`),
    uniqueIndex('agent_session_context_kind_native_uniq')
      .on(t.sessionId, t.runtimeKind, t.nativeThreadId)
      .where(sql`${t.durableStoreId} IS NULL AND ${t.localProviderId} IS NULL`),
    check('agent_session_context_runtime_kind_check', sql`${t.runtimeKind} IN ('pi-durable', 'claude-code', 'local')`),
    check('agent_session_context_status_check', sql`${t.status} IN ('pending', 'active', 'reclaimable')`),
    check(
      'agent_session_context_active_identity_check',
      sql`${t.status} != 'active' OR ${t.nativeThreadId} IS NOT NULL`
    ),
    check('agent_session_context_handoff_status_check', sql`${t.handoffStatus} IN ('none', 'pending', 'delivered')`),
    check(
      'agent_session_context_handoff_cutoff_check',
      sql`${t.handoffStatus} != 'pending' OR ${t.handoffCutoffMessageId} IS NOT NULL`
    ),
    check(
      'agent_session_context_durable_store_check',
      sql`(${t.runtimeKind} = 'pi-durable') = (${t.durableStoreId} IS NOT NULL)`
    ),
    check(
      'agent_session_context_local_provider_check',
      sql`(${t.runtimeKind} = 'local') = (${t.localProviderId} IS NOT NULL)`
    )
  ]
)

export type AgentSessionContextRow = typeof agentSessionContextTable.$inferSelect
export type InsertAgentSessionContextRow = typeof agentSessionContextTable.$inferInsert
