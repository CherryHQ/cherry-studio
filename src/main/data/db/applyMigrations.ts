import { loggerService } from '@logger'

import { runMigrations } from './runMigrations'
import type { DbType } from './types'

const logger = loggerService.withContext('applyMigrations')

export function reportMigrationResult({
  repairedEdges,
  taskOwnershipRepair,
  violations
}: ReturnType<typeof runMigrations>): void {
  if (repairedEdges > 0)
    logger.info('Reattached legacy Agent Session messages before migration', { recovered: repairedEdges })
  if (taskOwnershipRepair.action === 'restored-column')
    logger.info('Restored agent_session.task_schedule_id before task-ownership migration', {})
  else if (taskOwnershipRepair.action === 'marked-applied')
    logger.info('Marked task-ownership migration applied to preserve task reuse flags', {})
  else if (taskOwnershipRepair.action === 'skipped')
    logger.warn('Agent session task-ownership repair skipped', { error: taskOwnershipRepair.reason })
  if (violations.length > 0) logger.error('Migration left dangling foreign key references', { violations })
}

export function applyMigrations(db: DbType, migrationsFolder: string): void {
  reportMigrationResult(runMigrations(db, migrationsFolder))
}
