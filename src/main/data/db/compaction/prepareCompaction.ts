import fs from 'node:fs'

import Database from 'better-sqlite3'

import { readAppliedChain } from '../restore/appliedChain'
import { snapshotTo } from '../restore/snapshot'
import { compactionCandidate, databaseStamp, isCompactionPending, markCompactionReady } from './compactionJob'

const HISTORY_MIGRATION = 1795662594367
const HISTORY_MIGRATION_HASH = '9d6f8519588650f63310279138a9733d2ad03c4361c323fc50168f6d199bc9c6'
const MIN_FREE_BYTES = 512 * 1024 * 1024
const MIN_FREE_RATIO = 0.2
const STAGING_HEADROOM_BYTES = 64 * 1024 * 1024

function readSpace(db: Database.Database) {
  const pageSize = db.pragma('page_size', { simple: true }) as number
  const pages = db.pragma('page_count', { simple: true }) as number
  const freePages = db.pragma('freelist_count', { simple: true }) as number
  return { freeBytes: freePages * pageSize, liveBytes: (pages - freePages) * pageSize, freeRatio: freePages / pages }
}

export function shouldScheduleCompaction(db: Database.Database): boolean {
  const { freeBytes, freeRatio } = readSpace(db)
  if (freeBytes < MIN_FREE_BYTES || freeRatio < MIN_FREE_RATIO) return false
  return Boolean(
    db
      .prepare('SELECT 1 FROM __drizzle_migrations WHERE created_at = ? AND hash = ?')
      .get(HISTORY_MIGRATION, HISTORY_MIGRATION_HASH)
  )
}

/** Runs in the detached process, outside startup and the migration transaction. */
export function prepareCompaction(live: string, job: string): boolean {
  if (!isCompactionPending(job) || fs.statSync(live, { bigint: true }).dev !== fs.statSync(job, { bigint: true }).dev) {
    return false
  }

  const candidate = compactionCandidate(job)
  const db = new Database(live, { fileMustExist: true, timeout: 0 })
  let stamp: string
  let chain: string
  try {
    const { freeBytes, liveBytes } = readSpace(db)
    const { bavail, bsize } = fs.statfsSync(job, { bigint: true })
    if (freeBytes === 0 || bavail * bsize < BigInt(liveBytes + STAGING_HEADROOM_BYTES)) return false

    // PASSIVE avoids waiting on readers or writers if the application reopens.
    const [checkpoint] = db.pragma('wal_checkpoint(PASSIVE)') as { log: number; checkpointed: number; busy: number }[]
    if (!checkpoint || checkpoint.busy || checkpoint.log !== checkpoint.checkpointed || !isCompactionPending(job)) {
      return false
    }
    db.pragma('synchronous = NORMAL')
    stamp = databaseStamp(live)
    const version = db.pragma('data_version', { simple: true })
    chain = JSON.stringify(readAppliedChain(db))
    snapshotTo(db, candidate)
    if (db.pragma('data_version', { simple: true }) !== version || !isCompactionPending(job)) return false
  } finally {
    db.close()
  }

  const compact = new Database(candidate, { readonly: true, fileMustExist: true })
  try {
    if (
      compact.pragma('quick_check', { simple: true }) !== 'ok' ||
      compact.prepare('SELECT 1 FROM pragma_foreign_key_check LIMIT 1').get() ||
      JSON.stringify(readAppliedChain(compact)) !== chain
    ) {
      throw new Error('Database compaction candidate failed validation')
    }
  } finally {
    compact.close()
  }

  if (fs.statSync(candidate).size >= fs.statSync(live).size) return false
  fs.chmodSync(candidate, fs.statSync(live).mode & 0o777)
  return markCompactionReady(job, live, stamp)
}
