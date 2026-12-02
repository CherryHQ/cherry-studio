import { migrateRetiredAgentRuntimes } from '@data/services/retiredAgentRuntimeMigration'

import type { DbType, ISeeder } from '../../types'

export class RetiredAgentRuntimeSeeder implements ISeeder {
  readonly name = 'retiredAgentRuntime'
  readonly version = '2'
  readonly description = 'Migrate retired DSH and legacy Pi agents to Pi Durable and detach legacy Pi branch anchors'
  readonly executionPolicy = 'run-on-change' as const

  run(db: DbType): void {
    migrateRetiredAgentRuntimes(db)
  }
}
