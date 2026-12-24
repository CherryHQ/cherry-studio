import { and, between, eq, isNull, notInArray } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import { agentAvatarFileRefTable, assistantAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { agentService } from '@data/services/AgentService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DEFAULT_ASSISTANT_EMOJI } from '@shared/data/presets/defaultAssistant'

import type { DbType, ISeeder } from '../../types'
import { loadBuiltinAgentSeedDefaults } from '../builtinAgentSeedDefaults'
import { SEED_KEY_PREFIX } from '../SeedRunner'

export class DefaultAvatarUpgradeSeeder implements ISeeder {
  readonly name = 'defaultAvatarUpgrade'
  readonly version = '1'
  readonly description = 'Upgrade legacy default chat and built-in agent avatars to Cherry IP'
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

        // Chat defaults have random IDs. Only the bootstrap insert falls between these two seed journals.
        const seededAt = (name: string) =>
          tx
            .select({ createdAt: appStateTable.createdAt })
            .from(appStateTable)
            .where(eq(appStateTable.key, SEED_KEY_PREFIX + name))
            .get()?.createdAt
        const start = seededAt('cherryaiDefaultModel')
        const end = seededAt('defaultAssistant')
        if (start === undefined || end === undefined) return

        tx.update(assistantTable)
          .set({ emoji: DEFAULT_ASSISTANT_EMOJI })
          .where(
            and(
              between(assistantTable.createdAt, start, end),
              isNull(assistantTable.deletedAt),
              eq(assistantTable.emoji, '😀'),
              notInArray(
                assistantTable.id,
                tx.select({ id: assistantAvatarFileRefTable.sourceId }).from(assistantAvatarFileRefTable)
              )
            )
          )
          .run()
      },
      { behavior: 'immediate' }
    )
  }
}
