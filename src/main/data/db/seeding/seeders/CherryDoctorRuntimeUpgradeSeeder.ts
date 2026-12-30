import { and, eq, isNull, sql } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

import doctorDefinition from '../../../../../../resources/builtin-agents/cherry-doctor/agent.json'
import type { DbType, ISeeder } from '../../types'
import { hashObject } from '../hashObject'

const { type, disabled_tools: disabledTools } = doctorDefinition

export class CherryDoctorRuntimeUpgradeSeeder implements ISeeder {
  readonly name = 'cherryDoctorRuntimeUpgrade'
  readonly description = 'Upgrade existing Cherry Doctor Agents to the bundled runtime'
  readonly version = hashObject({ type, disabledTools })

  run(db: DbType): void {
    db.transaction(
      (tx) => {
        const doctors = tx
          .select({ id: agentTable.id, disabledTools: agentTable.disabledTools, updatedAt: agentTable.updatedAt })
          .from(agentTable)
          .where(
            and(
              eq(agentTable.type, 'claude-code'),
              isNull(agentTable.deletedAt),
              sql`json_extract(${agentTable.configuration}, '$.builtin_role') = ${BUILTIN_AGENT_ROLE.DOCTOR}`
            )
          )
          .all()

        for (const doctor of doctors) {
          tx.update(agentTable)
            .set({
              type,
              disabledTools: [...new Set([...doctor.disabledTools, ...disabledTools])],
              updatedAt: Math.max(Date.now(), doctor.updatedAt + 1)
            })
            .where(eq(agentTable.id, doctor.id))
            .run()
        }
      },
      { behavior: 'immediate' }
    )
  }
}
