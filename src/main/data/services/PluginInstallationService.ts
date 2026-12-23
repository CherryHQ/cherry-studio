import { and, asc, eq, getTableColumns, ne, sql } from 'drizzle-orm'

import { application } from '@application'
import { pluginTable } from '@data/db/schemas/plugin'
import {
  type InsertPluginInstallationRow,
  type PluginInstallationRow,
  pluginInstallationTable
} from '@data/db/schemas/pluginInstallation'
import type { DbOrTx } from '@data/db/types'

type InstallationState = 'installed-enabled' | 'installed-disabled'
export type InstalledPlugin = PluginInstallationRow & { source: string; installState: InstallationState }
type PackageInput = InsertPluginInstallationRow & { source: string; installState?: InstallationState }

// Package consumers still use installState. Only the parent plugin owns enablement.
export class PluginInstallationService {
  private get db() {
    return application.get('DbService').getDb()
  }

  private packages(tx: DbOrTx) {
    return tx
      .select({
        ...getTableColumns(pluginInstallationTable),
        source: pluginTable.source,
        installState: sql<InstallationState>`case when ${pluginTable.enabled} then 'installed-enabled' else 'installed-disabled' end`
      })
      .from(pluginInstallationTable)
      .innerJoin(pluginTable, eq(pluginTable.id, pluginInstallationTable.id))
  }

  getById(id: string): InstalledPlugin | null {
    return this.getByIdTx(this.db, id)
  }

  getByIdTx(tx: DbOrTx, id: string): InstalledPlugin | null {
    return this.packages(tx).where(eq(pluginTable.id, id)).get() ?? null
  }

  listAll(): InstalledPlugin[] {
    return this.packages(this.db).orderBy(asc(pluginInstallationTable.createdAt), asc(pluginInstallationTable.id)).all()
  }

  upsertTx(tx: DbOrTx, row: PackageInput): InstalledPlugin {
    const { id, source, installState, ...metadata } = row
    const enabled = installState !== 'installed-disabled'
    if (source === 'builtin') throw new Error('Built-in plugins cannot be installed')
    const parent = tx
      .insert(pluginTable)
      .values({ id, source, enabled })
      .onConflictDoUpdate({
        target: pluginTable.id,
        set: { source, enabled },
        setWhere: ne(pluginTable.source, 'builtin')
      })
      .returning({ id: pluginTable.id })
      .get()
    if (!parent) throw new Error('Reserved built-in plugin ID: ' + id)
    const saved = tx
      .insert(pluginInstallationTable)
      .values({ id, ...metadata })
      .onConflictDoUpdate({
        target: pluginInstallationTable.id,
        set: {
          sourceUrl: row.sourceUrl ?? null,
          commitSha: row.commitSha ?? null,
          version: row.version ?? null,
          digest: row.digest
        }
      })
      .returning()
      .get()
    return { ...saved, source, installState: installState ?? 'installed-enabled' }
  }

  setInstallStateTx(tx: DbOrTx, id: string, installState: InstallationState): void {
    tx.update(pluginTable)
      .set({ enabled: installState === 'installed-enabled' })
      .where(and(eq(pluginTable.id, id), ne(pluginTable.source, 'builtin')))
      .run()
  }

  deleteByIdTx(tx: DbOrTx, id: string): void {
    tx.delete(pluginTable)
      .where(and(eq(pluginTable.id, id), ne(pluginTable.source, 'builtin')))
      .run()
  }
}

export const pluginInstallationService = new PluginInstallationService()
