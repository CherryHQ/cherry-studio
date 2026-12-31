import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { LocalAgentAccount, LocalAgentConfiguration, LocalAgentModelSelection } from '@shared/ai/localAgent'

import { createUpdateDeleteTimestamps, createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'
import { agentTable } from './agent'

export const agentProviderTable = sqliteTable(
  'agent_provider',
  {
    id: uuidPrimaryKey(),
    presetId: text().$type<LocalAgentConfiguration['presetId']>(),
    executable: text(),
    args: text({ mode: 'json' }).$type<LocalAgentConfiguration['args']>(),
    env: text({ mode: 'json' }).$type<LocalAgentConfiguration['env']>(),
    encryptedEnv: text(),
    account: text({ mode: 'json' }).$type<LocalAgentAccount>(),
    ...createUpdateTimestamps
  },
  (table) => [
    check('agent_provider_launch_target_check', sql`${table.presetId} IS NOT NULL OR ${table.executable} IS NOT NULL`)
  ]
)

export const localRuntimeTable = sqliteTable(
  'local_runtime',
  {
    id: uuidPrimaryKey(),
    name: text().notNull(),
    presetId: text().$type<LocalAgentConfiguration['presetId']>(),
    currentProviderId: text()
      .notNull()
      .references(() => agentProviderTable.id, { onDelete: 'restrict' }),
    enabled: integer({ mode: 'boolean' }).notNull(),
    defaultBrowserControl: text().$type<LocalAgentConfiguration['browserControl']>(),
    defaultModel: text({ mode: 'json' }).$type<LocalAgentModelSelection>().notNull(),
    ...createUpdateDeleteTimestamps
  },
  (table) => [
    index('local_runtime_provider_idx').on(table.currentProviderId),
    index('local_runtime_preset_idx').on(table.presetId)
  ]
)

export const agentProviderBindingTable = sqliteTable(
  'agent_provider_binding',
  {
    agentId: text()
      .primaryKey()
      .references(() => agentTable.id, { onDelete: 'cascade' }),
    runtimeId: text()
      .notNull()
      .references(() => localRuntimeTable.id, { onDelete: 'restrict' }),
    enabled: integer({ mode: 'boolean' }).notNull(),
    browserControl: text().$type<LocalAgentConfiguration['browserControl']>(),
    model: text({ mode: 'json' }).$type<LocalAgentModelSelection>()
  },
  (table) => [index('agent_provider_binding_runtime_idx').on(table.runtimeId)]
)

export type AgentProviderRow = typeof agentProviderTable.$inferSelect
export type InsertAgentProviderRow = typeof agentProviderTable.$inferInsert
export type LocalRuntimeRow = typeof localRuntimeTable.$inferSelect
export type InsertLocalRuntimeRow = typeof localRuntimeTable.$inferInsert
export type AgentProviderBindingRow = typeof agentProviderBindingTable.$inferSelect
export type InsertAgentProviderBindingRow = typeof agentProviderBindingTable.$inferInsert
