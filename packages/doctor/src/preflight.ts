import { createHash } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statfsSync,
  statSync
} from 'node:fs'
import { basename, join } from 'node:path'

import { openReadonly, quickCheck, integrityCheck } from './db/sqlite'
import type { DbFingerprint, Finding } from './types'

const HEAD_BYTES = 64 * 1024

export function fingerprintDatabase(dbPath: string): DbFingerprint | null {
  if (!existsSync(dbPath)) return null
  const stat = statSync(dbPath)
  const buffer = Buffer.alloc(Math.min(HEAD_BYTES, stat.size))
  if (buffer.length > 0) {
    const fd = openSync(dbPath, 'r')
    try {
      readSync(fd, buffer, 0, buffer.length, 0)
    } finally {
      closeSync(fd)
    }
  }
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    headSha256: createHash('sha256').update(buffer).digest('hex')
  }
}

export function diagnoseDatabase(dbPath: string): Finding[] {
  const findings: Finding[] = []
  if (!existsSync(dbPath)) {
    findings.push({
      category: 'database-missing',
      severity: 'error',
      summary: `No database found at ${dbPath}`,
      evidence: dbPath
    })
    return findings
  }

  const stat = statSync(dbPath)
  if (stat.size === 0) {
    findings.push({
      category: 'database-empty',
      severity: 'error',
      summary: 'The database file is zero bytes, so migrations cannot run.',
      evidence: dbPath
    })
  }

  const wal = `${dbPath}-wal`
  if (existsSync(wal) && !existsSync(dbPath)) {
    findings.push({
      category: 'wal-orphan',
      severity: 'warning',
      summary: 'A write-ahead log exists without its database file.',
      evidence: wal
    })
  }

  if (stat.size > 0) {
    try {
      const db = openReadonly(dbPath)
      try {
        const quick = quickCheck(db)
        if (quick !== 'ok') {
          const detail = integrityCheck(db)
          findings.push({
            category: 'database-corrupt',
            severity: 'error',
            summary: `SQLite quick_check failed: ${quick}`,
            evidence: detail.slice(0, 2000)
          })
        } else {
          findings.push({
            category: 'database-integrity',
            severity: 'info',
            summary: 'SQLite quick_check passed.',
            evidence: dbPath
          })
        }
        try {
          const row = db.query('SELECT COUNT(*) AS count FROM __drizzle_migrations').get()
          const count = Number(row?.count ?? 0)
          findings.push({
            category: 'migrations',
            severity: 'info',
            summary: `${count} migration record(s) present.`,
            evidence: '__drizzle_migrations'
          })
        } catch {
          findings.push({
            category: 'migration-drift',
            severity: 'warning',
            summary: 'The migration table is missing, so the schema may be from an unsupported state.',
            evidence: '__drizzle_migrations'
          })
        }
      } finally {
        db.close()
      }
    } catch (error) {
      findings.push({
        category: 'database-unopenable',
        severity: 'error',
        summary: 'The database file cannot be opened by SQLite.',
        evidence: error instanceof Error ? error.message : String(error)
      })
    }
  }

  return findings
}

export function diagnoseJournal(userData: string): Finding[] {
  const journal = join(userData, 'Data', 'restore-journal.json')
  if (!existsSync(journal)) return []
  try {
    const parsed = JSON.parse(readFileSync(journal, 'utf8')) as Record<string, unknown>
    const status = String(parsed.status ?? parsed.state ?? parsed.phase ?? 'unknown')
    if (['idle', 'complete', 'completed', 'done'].includes(status.toLowerCase())) return []
    return [
      {
        category: 'restore-journal',
        severity: 'warning',
        summary: `A restore journal is present in state "${status}".`,
        evidence: journal
      }
    ]
  } catch (error) {
    return [
      {
        category: 'restore-journal',
        severity: 'warning',
        summary: 'A restore journal exists but cannot be parsed.',
        evidence: `${journal}: ${error instanceof Error ? error.message : String(error)}`
      }
    ]
  }
}

export function scanLogs(logsDir: string): Finding[] {
  if (!existsSync(logsDir)) return []
  const findings: Finding[] = []
  const files = readdirSync(logsDir)
    .filter((name) => name.endsWith('.log') && name.includes('error'))
    .slice(-3)
  for (const name of files) {
    const file = join(logsDir, name)
    try {
      const content = readFileSync(file)
        .subarray(-256 * 1024)
        .toString('utf8')
      const line = content
        .split('\n')
        .reverse()
        .find((entry) => /fatal|uncaught exception|database initialization failed/i.test(entry))
      if (line) {
        findings.push({
          category: 'logs-fatal',
          severity: 'warning',
          summary: `Fatal entry in ${basename(file)}.`,
          evidence: line.trim().slice(0, 500)
        })
      }
    } catch {
      continue
    }
  }
  return findings
}

export function checkDataDirectory(userData: string): Finding[] {
  const findings: Finding[] = []
  const dataDir = join(userData, 'Data')
  try {
    accessSync(dataDir, constants.W_OK)
  } catch {
    findings.push({
      category: 'data-unwritable',
      severity: 'error',
      summary: 'The data directory is missing or not writable by this user.',
      evidence: dataDir
    })
  }
  try {
    const stats = statfsSync(userData)
    const freeBytes = Number(stats.bavail) * Number(stats.bsize)
    if (freeBytes < 1024 * 1024 * 1024) {
      findings.push({
        category: 'disk-space',
        severity: 'warning',
        summary: `Less than 1 GB free next to the user data directory (${(freeBytes / 1024 / 1024).toFixed(0)} MB).`,
        evidence: userData
      })
    }
  } catch {
    // statfs is unavailable on some filesystems; skip the check.
  }
  return findings
}
