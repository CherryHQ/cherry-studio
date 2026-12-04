import { asc, eq } from 'drizzle-orm'

import { application } from '@application'
import {
  type InsertPluginInstallationRow,
  type PluginInstallationRow,
  pluginInstallationTable
} from '@data/db/schemas/pluginInstallation'
import type { DbOrTx } from '@data/db/types'

/**
 * Pure synchronous SQLite CRUD for `plugin_installation`.
 *
 * Owns no filesystem or network work — `PluginManagerService` coordinates
 * staging, atomic package publishing, and component projections around it.
 */
export class PluginInstallationService {
  private get db() {
    return application.get('DbService').getDb()
  }

  getById(id: string): PluginInstallationRow | null {
    return this.getByIdTx(this.db, id)
  }

  getByIdTx(tx: DbOrTx, id: string): PluginInstallationRow | null {
    const [row] = tx.select().from(pluginInstallationTable).where(eq(pluginInstallationTable.id, id)).limit(1).all()
    return row ?? null
  }

  listAll(): PluginInstallationRow[] {
    return this.db
      .select()
      .from(pluginInstallationTable)
      .orderBy(asc(pluginInstallationTable.createdAt), asc(pluginInstallationTable.id))
      .all()
  }

  upsertTx(tx: DbOrTx, row: InsertPluginInstallationRow): PluginInstallationRow {
    const [saved] = tx
      .insert(pluginInstallationTable)
      .values(row)
      .onConflictDoUpdate({
        target: pluginInstallationTable.id,
        set: {
          source: row.source,
          sourceUrl: row.sourceUrl ?? null,
          commitSha: row.commitSha ?? null,
          version: row.version ?? null,
          digest: row.digest,
          packagePath: row.packagePath,
          installState: row.installState ?? 'installed-enabled',
          metadataJson: row.metadataJson,
          updatedAt: Date.now()
        }
      })
      .returning()
      .all()
    if (!saved) throw new Error(`Failed to upsert plugin_installation row: ${row.id}`)
    return saved
  }

  setInstallStateTx(tx: DbOrTx, id: string, installState: 'installed-enabled' | 'installed-disabled'): void {
    tx.update(pluginInstallationTable)
      .set({ installState, updatedAt: Date.now() })
      .where(eq(pluginInstallationTable.id, id))
      .run()
  }

  deleteByIdTx(tx: DbOrTx, id: string): void {
    tx.delete(pluginInstallationTable).where(eq(pluginInstallationTable.id, id)).run()
  }
}

export const pluginInstallationService = new PluginInstallationService()
