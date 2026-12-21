import { loggerService } from '@logger'

import { runMigrations } from './runMigrations'
import type { DbType } from './types'

const logger = loggerService.withContext('applyMigrations')

export function reportMigrationResult({
  repairedEdges,
  violations,
  counts,
  vacuumWarning
}: ReturnType<typeof runMigrations>): void {
  if (repairedEdges > 0)
    logger.info('Reattached legacy Agent Session messages before migration', { recovered: repairedEdges })
  if (vacuumWarning) logger.warn('Skipped Agent history database compaction', { reason: vacuumWarning })
  if (violations.length > 0)
    logger.error('Migration left dangling foreign key references', { counts, samples: violations })
}

export function applyMigrations(db: DbType, migrationsFolder: string): void {
  reportMigrationResult(runMigrations(db, migrationsFolder))
}
