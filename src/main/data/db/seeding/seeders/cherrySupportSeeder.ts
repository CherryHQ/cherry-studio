import { agentService } from '@data/services/AgentService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

import type { DbType, ISeeder } from '../../types'
import { loadBuiltinAgentSeedDefaults } from '../builtinAgentSeedDefaults'

export class CherrySupportSeeder implements ISeeder {
  readonly name = 'cherrySupport'
  readonly description = 'Maintain the builtin Cherry Support agent identity on existing profiles'
  readonly executionPolicy = 'run-on-change' as const
  readonly version = '3'

  run(db: DbType): void {
    db.transaction((tx) => {
      const builtinRole = BUILTIN_AGENT_ROLE.SUPPORT
      agentService.clearUntrustedBuiltinSupportRolesTx(tx)
      agentService.claimBuiltinSupportIdentityTx(tx)
      const existing = agentService.findBuiltinAgentByRoleTx(tx, builtinRole, {
        includeDeleted: true
      })
      if (existing?.name === 'Cherry 支持') {
        agentService.updateAgentTx(tx, existing.id, { name: loadBuiltinAgentSeedDefaults(builtinRole, 'zh-CN').name })
      }
    })
  }
}
