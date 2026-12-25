import { and, eq, exists, not, notExists, type SQL, sql } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { assistantProjectTable, personalAssistantTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

function globalBinding(tx: DbOrTx) {
  return tx
    .select({ agentId: personalAssistantTable.agentId })
    .from(personalAssistantTable)
    .where(and(eq(personalAssistantTable.scope, 'global'), eq(personalAssistantTable.agentId, agentTable.id)))
}

function projectBinding(tx: DbOrTx) {
  return tx
    .select({ agentId: assistantProjectTable.agentId })
    .from(assistantProjectTable)
    .where(eq(assistantProjectTable.agentId, agentTable.id))
}

/** Correlated predicate for a role lookup over agentTable. The scope service validates the session. */
export function globalCoordinatorAgent(tx: DbOrTx): SQL {
  return and(eq(agentTable.type, 'pi-durable'), exists(globalBinding(tx)), notExists(projectBinding(tx)))!
}

/** Correlated predicate for public Agent queries. Either binding survives role damage. */
export function notCoordinatorAgent(tx: DbOrTx): SQL {
  const differentRole = sql`json_extract(${agentTable.configuration}, '$.builtin_role') IS NOT ${BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT}`
  return and(differentRole, notExists(globalBinding(tx)), notExists(projectBinding(tx)))!
}

export function isCoordinatorAgentTx(tx: DbOrTx, agentId: string): boolean {
  return !!tx
    .select({ id: agentTable.id })
    .from(agentTable)
    .where(and(eq(agentTable.id, agentId), not(notCoordinatorAgent(tx))))
    .get()
}
