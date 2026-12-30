import { and, eq, isNotNull } from 'drizzle-orm'

import { type InsertMiniAppRow, miniAppTable } from '@data/db/schemas/miniApp'
import { generateOrderKeySequence, generateOrderKeySequenceBetween } from '@data/services/utils/orderKey'
import { PRESETS_MINI_APPS } from '@shared/data/presets/miniApps'

import type { DbOrTx, DbType, ISeeder } from '../../types'
import { hashObject } from '../hashObject'

/**
 * Seed preset miniapp rows from {@link PRESETS_MINI_APPS}.
 *
 * Re-runs whenever the preset data changes (auto-detected via {@link hashObject}).
 * On re-run, refreshes preset display fields unconditionally — no UI lets users
 * edit them, so there is no per-user state to preserve. `status` and `orderKey`
 * are kept on existing rows; only newly-seeded rows receive defaults.
 */
export class MiniAppSeeder implements ISeeder {
  readonly name = 'miniApp'
  readonly description = 'Insert/refresh preset miniapp rows from PRESETS_MINI_APPS'
  readonly version: string

  /** Pre-generated fractional-indexing keys, one per preset in declared order. */
  private readonly presetDefaultOrderKeys: ReadonlyMap<string, string>

  constructor() {
    this.version = hashObject(PRESETS_MINI_APPS)
    const keys = generateOrderKeySequence(PRESETS_MINI_APPS.length)
    this.presetDefaultOrderKeys = new Map(PRESETS_MINI_APPS.map((p, i) => [p.id, keys[i]]))
  }

  run(db: DbType): void {
    db.transaction((tx) => {
      // Retire only the bundled entry; custom sites with the same appId remain user-owned.
      tx.delete(miniAppTable)
        .where(and(eq(miniAppTable.presetMiniAppId, 'baidu-ai-search'), eq(miniAppTable.kind, 'site')))
        .run()

      const insertOrderKeys = this.buildInsertOrderKeys(tx)

      for (const preset of PRESETS_MINI_APPS) {
        const insertRow: InsertMiniAppRow = {
          appId: preset.id,
          presetMiniAppId: preset.id,
          name: preset.name,
          url: preset.url,
          logoKey: preset.logo ?? null,
          bordered: preset.bordered ?? true,
          background: preset.background ?? null,
          supportedRegions: preset.supportedRegions ?? null,
          nameKey: preset.nameKey ?? null,
          status: 'enabled',
          orderKey: insertOrderKeys.get(preset.id) ?? this.presetDefaultOrderKeys.get(preset.id) ?? ''
        }

        // On conflict: refresh preset display fields, but only for rows that
        // were themselves seeded from a preset (`presetMiniAppId IS NOT NULL`).
        // A custom row whose appId happens to collide with a preset id (e.g. a
        // migrated v1 custom app) keeps its own name/url/logo. status, orderKey,
        // and presetMiniAppId stay untouched on every existing row.
        // oxlint-disable-next-line syntax/no-restricted-syntax -- the onConflictDoUpdate here only refreshes preset display fields, scoped by setWhere to preset-seeded rows; custom rows untouched
        tx.insert(miniAppTable)
          .values(insertRow)
          .onConflictDoUpdate({
            target: miniAppTable.appId,
            set: {
              name: insertRow.name,
              url: insertRow.url,
              logoKey: insertRow.logoKey,
              bordered: insertRow.bordered,
              background: insertRow.background,
              supportedRegions: insertRow.supportedRegions,
              nameKey: insertRow.nameKey
            },
            setWhere: isNotNull(miniAppTable.presetMiniAppId)
          })
          .run()
      }
    })
  }

  private buildInsertOrderKeys(db: DbOrTx): ReadonlyMap<string, string> {
    const existingRows = db
      .select({ appId: miniAppTable.appId, status: miniAppTable.status, orderKey: miniAppTable.orderKey })
      .from(miniAppTable)
      .all()
    if (existingRows.length === 0) return this.presetDefaultOrderKeys

    const existingIds = new Set(existingRows.map(({ appId }) => appId))
    const missingPresets = PRESETS_MINI_APPS.filter(({ id }) => !existingIds.has(id))
    const lastVisibleOrderKey = existingRows
      .filter(({ status }) => status === 'enabled' || status === 'pinned')
      .reduce<string | null>((last, { orderKey }) => (last === null || orderKey > last ? orderKey : last), null)
    const keys = generateOrderKeySequenceBetween(lastVisibleOrderKey, null, missingPresets.length)

    return new Map(missingPresets.map(({ id }, index) => [id, keys[index]]))
  }
}
