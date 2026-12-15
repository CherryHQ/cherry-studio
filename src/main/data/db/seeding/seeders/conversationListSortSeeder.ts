import { and, asc, eq, isNull, notInArray } from 'drizzle-orm'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { pinTable } from '@data/db/schemas/pin'
import { preferenceTable } from '@data/db/schemas/preference'
import type { ConversationListSort } from '@shared/data/types/conversationList'

import type { DbType, ISeeder } from '../../types'

export class ConversationListSortSeeder implements ISeeder {
  readonly name = 'conversationListSort'
  readonly description = 'Preserve existing conversation order when initializing independent sorting'
  readonly version = '1'

  run(db: DbType): void {
    db.transaction(
      (tx) => {
        const key = 'agent.session.sort'
        const existing = tx
          .select({ key: preferenceTable.key })
          .from(preferenceTable)
          .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, key)))
          .get()
        if (existing) return

        const pins = tx.select({ id: pinTable.entityId }).from(pinTable).where(eq(pinTable.entityType, 'session'))
        const rows = tx
          .select({ createdAt: agentSessionTable.createdAt })
          .from(agentSessionTable)
          .where(
            and(
              isNull(agentSessionTable.deletedAt),
              notInArray(agentSessionTable.id, pins),
              eq(agentSessionTable.type, 'conversation'),
              isNull(agentSessionTable.taskId)
            )
          )
          .orderBy(asc(agentSessionTable.orderKey), asc(agentSessionTable.id))
          .all()
        const customOrder = rows.some((row, index) => index > 0 && row.createdAt > rows[index - 1].createdAt)
        const value: ConversationListSort = customOrder
          ? { by: 'orderKey' }
          : { by: 'lastActivityAt', direction: 'desc' }
        tx.insert(preferenceTable).values({ scope: 'default', key, value }).run()
      },
      { behavior: 'immediate' }
    )
  }
}
