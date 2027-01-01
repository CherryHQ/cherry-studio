import { and, eq, notInArray, sql } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { agentAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

import type { DbType, ISeeder } from '../../types'
import { loadBuiltinAgentSeedDefaults } from '../builtinAgentSeedDefaults'

/** The default that shipped from v2.2.10 until this upgrade. */
const PREVIOUS_DEFAULT_AVATAR = 'cherry-ip:sprout'

export class CherryAssistantAvatarUpgradeSeeder implements ISeeder {
  readonly name = 'cherryAssistantAvatarUpgrade'
  readonly version = '1'
  readonly description = 'Give Cherry Assistants that still have the red sprout the new default avatar'
  readonly executionPolicy = 'run-on-change' as const

  run(db: DbType): void {
    const { avatar } = loadBuiltinAgentSeedDefaults(BUILTIN_AGENT_ROLE.ASSISTANT).configuration
    if (!avatar) return

    db.transaction(
      (tx) => {
        // Archived rows count too, so a restored Assistant looks current.
        const untouched = tx
          .select({ id: agentTable.id, configuration: agentTable.configuration })
          .from(agentTable)
          .where(
            and(
              sql`json_extract(${agentTable.configuration}, '$.builtin_role') = ${BUILTIN_AGENT_ROLE.ASSISTANT}`,
              sql`json_extract(${agentTable.configuration}, '$.avatar') = ${PREVIOUS_DEFAULT_AVATAR}`,
              notInArray(
                agentTable.id,
                tx.select({ id: agentAvatarFileRefTable.sourceId }).from(agentAvatarFileRefTable)
              )
            )
          )
          .all()

        for (const { id, configuration } of untouched) {
          tx.update(agentTable)
            .set({ configuration: { ...configuration, avatar } })
            .where(eq(agentTable.id, id))
            .run()
        }
      },
      { behavior: 'immediate' }
    )
  }
}
