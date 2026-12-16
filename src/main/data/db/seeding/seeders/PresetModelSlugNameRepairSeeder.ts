import { and, eq, isNotNull, ne } from 'drizzle-orm'

import { userModelTable } from '@data/db/schemas/userModel'
import { isLeakedInternalPresetSlugName } from '@data/services/utils/presetModelName'

import type { DbType, ISeeder } from '../../types'
import { hashObject } from '../hashObject'

export class PresetModelSlugNameRepairSeeder implements ISeeder {
  readonly name = 'presetModelSlugNameRepair'
  readonly description = 'Clear historical leaked internal preset slug names so models inherit catalog display names'
  readonly version = hashObject({ scope: 'preset_model_slug_name_repair', version: 1 })

  run(db: DbType): void {
    db.transaction((tx) => {
      const { id, name, modelId, presetModelId } = userModelTable
      const candidates = tx
        .select({ id, name, modelId, presetModelId })
        .from(userModelTable)
        .where(and(isNotNull(presetModelId), eq(name, presetModelId), ne(modelId, presetModelId)))
        .all()

      for (const row of candidates) {
        if (!isLeakedInternalPresetSlugName(row.name, row.modelId, row.presetModelId)) continue
        tx.update(userModelTable).set({ name: null }).where(eq(id, row.id)).run()
      }
    })
  }
}
