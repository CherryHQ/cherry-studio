import { sql } from 'drizzle-orm'

import { userProviderTable } from '@data/db/schemas/userProvider'

import type { DbType, ISeeder } from '../../types'

export class QwenTokenPlanPresetUpgradeSeeder implements ISeeder {
  readonly name = 'qwenTokenPlanPresetUpgrade'
  readonly version = '1'
  readonly description = 'Restore the built-in Qwen Token Plan preset link'

  run(db: DbType): void {
    // Raw SQL bypasses the updatedAt hook. Existing copies cannot be distinguished from Qwen Cloud instances.
    db.run(sql`UPDATE ${userProviderTable} SET preset_provider_id = 'qwen-token-plan'
      WHERE provider_id = 'qwen-token-plan' AND preset_provider_id = 'qwencloud'`)
  }
}
