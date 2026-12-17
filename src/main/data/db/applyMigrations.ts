import { loggerService } from '@logger'

import { runMigrations } from './runMigrations'
import type { DbType } from './types'

const logger = loggerService.withContext('applyMigrations')

export function reportMigrationResult({
  reconciled,
  repairedEdges,
  violations
}: ReturnType<typeof runMigrations>): void {
  if (reconciled) {
    const { applied, bundled, divergence } = reconciled
    logger.warn('Rewrote the forked migration ledger after verifying the database schema', {
      divergenceAt: divergence,
      appliedMigrations: applied.length,
      bundledMigrations: bundled.length,
      appliedTip: applied.at(-1)?.folderMillis,
      bundledTip: bundled.at(-1)?.folderMillis
    })
  }
  if (repairedEdges > 0)
    logger.info('Reattached legacy Agent Session messages before migration', { recovered: repairedEdges })
  if (violations.length > 0) logger.error('Migration left dangling foreign key references', { violations })
}

export function applyMigrations(db: DbType, migrationsFolder: string): void {
  reportMigrationResult(runMigrations(db, migrationsFolder))
}
