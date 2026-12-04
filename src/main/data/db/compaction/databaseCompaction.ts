import { spawn } from 'node:child_process'
import fs from 'node:fs'

import type Database from 'better-sqlite3'
import { autoUpdater } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'

import { hasPendingRestore } from '../restore/restoreJournal'
import { reserveCompactionJob, settleCompactionJobs } from './compactionJob'
import { shouldScheduleCompaction } from './prepareCompaction'

const logger = loggerService.withContext('DatabaseCompaction')
let quittingForUpdate = false

function canMaintainDatabase(): boolean {
  return !hasPendingRestore() && !fs.existsSync(application.getPath('feature.data_reset.marker_file'))
}

export function applyStagedDatabaseCompaction(): void {
  try {
    autoUpdater.once('before-quit-for-update', () => {
      quittingForUpdate = true
    })
    const installed = settleCompactionJobs(
      application.getPath('app.database.compaction'),
      application.getPath('app.database.file'),
      canMaintainDatabase(),
      (error) => logger.warn('Could not settle database compaction', { error })
    )
    if (installed) logger.info('Compacted database installed')
  } catch (error) {
    logger.warn('Could not inspect staged database compaction', { error })
  }
}

export function scheduleDatabaseCompaction(db: Database.Database): void {
  try {
    // An installer needs the application executable as soon as this process exits.
    if (quittingForUpdate || !db.open || !canMaintainDatabase() || !shouldScheduleCompaction(db)) return

    const job = reserveCompactionJob(application.getPath('app.database.compaction'))
    const child = spawn(
      application.getPath('app.exe_file'),
      [
        application.getPath('app.database.compaction_worker_file'),
        application.getPath('app.database.file'),
        job,
        String(process.pid)
      ],
      {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      }
    )
    child.once('error', (error) => {
      logger.warn('Could not launch database compaction', { error })
    })
    child.unref()
    logger.info('Database compaction scheduled after exit')
  } catch (error) {
    logger.warn('Could not schedule database compaction', { error })
  }
}
