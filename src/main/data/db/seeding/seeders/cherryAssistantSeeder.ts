import { eq } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'

import { appStateTable } from '@data/db/schemas/appState'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import type { DbOrTx, DbType, ISeeder } from '../../types'
import { loadBuiltinAgentSeedDefaults } from '../builtinAgentSeedDefaults'
import { SEED_KEY_PREFIX } from '../SeedRunner'

/** The first version that gave the Assistant to every library, whatever Agents it already had. */
const FULL_ROLLOUT_VERSION = 2

export class CherryAssistantSeeder implements ISeeder {
  readonly name = 'cherryAssistant'
  readonly description = 'Insert the builtin Cherry Assistant in every agent library'
  readonly executionPolicy = 'run-on-change' as const
  // Version 1 journaled the old "empty library only" eligibility decision, so it does not
  // prove that the library ever received the assistant. Version 2 rolls it out to all.
  readonly version = '2'

  run(db: DbType): void {
    db.transaction((tx) => {
      // The row may be gone for good after a purge; the journal outlives it.
      if (this.wasRolledOut(tx)) return

      const builtinRole = BUILTIN_AGENT_ROLE.ASSISTANT
      const existing = agentService.findBuiltinAgentByRoleTx(tx, builtinRole, { includeDeleted: true })
      if (existing) return

      // Onboarding assigns a compatible model after the user chooses one.
      const { agent } = agentService.createBuiltinAgentTx(
        tx,
        { ...loadBuiltinAgentSeedDefaults(builtinRole), builtinRole },
        null
      )

      // One seeded session makes the agent visible in the Agents sidebar. This does
      // not self-heal after user deletion: draft-session creation in the renderer is
      // the intentional path back from an agent-picker-only state.
      agentSessionService.createTx(tx, uuidv4(), {
        agentId: agent.id,
        name: '',
        workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
      })
    })
  }

  private wasRolledOut(tx: DbOrTx): boolean {
    const journal = tx
      .select({ value: appStateTable.value })
      .from(appStateTable)
      .where(eq(appStateTable.key, SEED_KEY_PREFIX + this.name))
      .get()?.value as { version?: unknown } | undefined
    return Number(journal?.version) >= FULL_ROLLOUT_VERSION
  }
}
