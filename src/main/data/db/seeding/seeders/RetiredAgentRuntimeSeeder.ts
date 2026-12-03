import { queueRetiredAgentRuntimeMigration } from '@data/services/retiredAgentRuntimeMigration'

import type { DbType, ISeeder } from '../../types'

export class RetiredAgentRuntimeSeeder implements ISeeder {
  readonly name = 'retiredAgentRuntime'
  readonly version = '1'
  readonly description = 'Normalize retired DSH and legacy Pi agents to Pi Durable'

  run(db: DbType): void {
    queueRetiredAgentRuntimeMigration(db)
  }
}
