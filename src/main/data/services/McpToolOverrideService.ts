import { and, eq, isNull, sql } from 'drizzle-orm'

import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { mcpToolOverrideTable as rules } from '@data/db/schemas/mcpToolOverride'
import type { DbOrTx } from '@data/db/types'
import type { McpServer } from '@shared/data/types/mcpServer'

type Field = 'enabled' | 'autoApprove'

// Project the existing server DTO without multiplying rows in the plugin joins.
export function disabledToolNames(field: Field) {
  return sql<string[]>`(select json_group_array(${rules.toolName}) from ${rules}
    where ${rules.serverId} = ${mcpServerTable.id} and ${rules[field]} = 0)`.mapWith(
    (value: string) => JSON.parse(value) as string[]
  )
}

export function setToolOverrideTx(tx: DbOrTx, serverId: string, toolName: string, field: Field, value: boolean | null) {
  const key = and(eq(rules.serverId, serverId), eq(rules.toolName, toolName))
  if (value === null) {
    tx.update(rules)
      .set({ [field]: null })
      .where(key)
      .run()
    tx.delete(rules)
      .where(and(key, isNull(rules.enabled), isNull(rules.autoApprove)))
      .run()
    return
  }
  tx.insert(rules)
    .values({ serverId, toolName, [field]: value })
    .onConflictDoUpdate({
      target: [rules.serverId, rules.toolName],
      set: { [field]: value }
    })
    .run()
}

// Bulk edits replace only supplied fields. Names may include legacy wire aliases or wildcards.
export function replaceToolOverridesTx(
  tx: DbOrTx,
  serverId: string,
  changes: Pick<McpServer, 'disabledTools' | 'disabledAutoApproveTools'>
) {
  for (const [field, names] of [
    ['enabled', changes.disabledTools],
    ['autoApprove', changes.disabledAutoApproveTools]
  ] as const) {
    if (names === undefined) continue
    tx.update(rules)
      .set({ [field]: null })
      .where(eq(rules.serverId, serverId))
      .run()
    for (const name of new Set(names)) setToolOverrideTx(tx, serverId, name, field, false)
  }
  tx.delete(rules)
    .where(and(eq(rules.serverId, serverId), isNull(rules.enabled), isNull(rules.autoApprove)))
    .run()
}
