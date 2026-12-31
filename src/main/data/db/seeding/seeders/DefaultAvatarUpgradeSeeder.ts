import { and, eq, notInArray } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { agentAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { agentService } from '@data/services/AgentService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

import type { DbType, ISeeder } from '../../types'
import { loadBuiltinAgentSeedDefaults } from '../builtinAgentSeedDefaults'

export class DefaultAvatarUpgradeSeeder implements ISeeder {
  readonly name = 'defaultAvatarUpgrade'
  readonly version = '1'
  readonly description = 'Upgrade legacy built-in agent avatars to Cherry IP'
  readonly executionPolicy = 'run-on-change' as const

  run(db: DbType): void {
    db.transaction(
      (tx) => {
        for (const [role, legacyAvatar] of [
          [BUILTIN_AGENT_ROLE.ASSISTANT, '🍒'],
          [BUILTIN_AGENT_ROLE.SUPPORT, '🧰']
        ] as const) {
          const agent = agentService.findBuiltinAgentByRoleTx(tx, role)
          if (!agent || agent.configuration.avatar !== legacyAvatar) continue
          const { avatar } = loadBuiltinAgentSeedDefaults(role).configuration
          if (!avatar) continue

          tx.update(agentTable)
            .set({ configuration: { ...agent.configuration, avatar } })
            .where(
              and(
                eq(agentTable.id, agent.id),
                notInArray(
                  agentTable.id,
                  tx.select({ id: agentAvatarFileRefTable.sourceId }).from(agentAvatarFileRefTable)
                )
              )
            )
            .run()
        }
      },
      { behavior: 'immediate' }
    )
  }
}
