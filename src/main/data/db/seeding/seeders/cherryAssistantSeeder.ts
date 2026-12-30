import { v4 as uuidv4 } from 'uuid'

import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import type { DbType, ISeeder } from '../../types'
import { loadBuiltinAgentSeedDefaults } from '../builtinAgentSeedDefaults'

/** The first version that gave the Assistant to every library, whatever Agents it already had. */
const FULL_ROLLOUT_VERSION = 2

export class CherryAssistantSeeder implements ISeeder {
  readonly name = 'cherryAssistant'
  readonly description = 'Insert the builtin Cherry Assistant in every agent library'
  readonly executionPolicy = 'run-on-change' as const
  // Version 1 journaled the old "empty library only" eligibility decision, so it does not
  // prove that the library ever received the assistant. Version 2 rolls it out to all.
  readonly version = '2'

  run(db: DbType, appliedVersion?: string): void {
    // The row may be gone for good after a purge; the journal outlives it.
    if (Number(appliedVersion) >= FULL_ROLLOUT_VERSION) return

    db.transaction((tx) => {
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
}
