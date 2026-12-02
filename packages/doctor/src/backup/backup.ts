import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { openReadonly, quickCheck } from '../db/sqlite'
import type { BackupMode, BackupResult } from '../types'
import { extractArchive, writeArchive, type ArchiveSource } from './archive'

export interface CreateBackupOptions {
  userData: string
  dbPath: string
  logsDir: string
  bootConfigPath: string
  mode: BackupMode
  backupDir: string
}

const FULL_DIRECTORIES = ['Data', 'Runtime', 'Local Storage']
const SKIPPED_NAMES = new Set(['restore-staging', 'restore-session', 'backup', 'logs'])

export async function createBackup(options: CreateBackupOptions): Promise<BackupResult> {
  if (!existsSync(options.dbPath)) throw new Error(`Database not found: ${options.dbPath}`)
  mkdirSync(options.backupDir, { recursive: true, mode: 0o700 })

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const archivePath = join(options.backupDir, `cherry-studio-backup-${stamp}.tar.gz`)

  const sources: ArchiveSource[] = []
  const snapshotPath = join(options.backupDir, `snapshot-${stamp}.sqlite`)
  const db = new Database(options.dbPath)
  try {
    // VACUUM INTO writes one consistent image, including committed WAL content.
    db.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`)
  } finally {
    db.close()
  }
  sources.push({ name: 'db/cherrystudio.sqlite', filePath: snapshotPath })

  if (options.mode !== 'minimal') {
    if (existsSync(options.bootConfigPath)) {
      sources.push({ name: 'boot-config/boot-config.json', filePath: options.bootConfigPath })
    }
    if (existsSync(options.logsDir)) {
      const logs = readdirSync(options.logsDir)
        .filter((name) => name.endsWith('.log'))
        .slice(-3)
      for (const name of logs) sources.push({ name: `logs/${name}`, filePath: join(options.logsDir, name) })
    }
  }

  if (options.mode === 'full') {
    for (const directory of FULL_DIRECTORIES) {
      const root = join(options.userData, directory)
      if (!existsSync(root)) continue
      collect(root, `user-data/${directory}`, sources)
    }
  }

  let digests: Awaited<ReturnType<typeof writeArchive>>
  try {
    digests = await writeArchive(sources, archivePath)
  } finally {
    rmSync(snapshotPath, { force: true })
  }
  const dbDigest = digests.entries['db/cherrystudio.sqlite']?.sha256
  if (!dbDigest) throw new Error('Backup archive is missing the database entry')

  const verifyDir = join(options.backupDir, `verify-${stamp}`)
  try {
    const extracted = await extractArchive(archivePath, verifyDir, (name) => name === 'db/cherrystudio.sqlite')
    if (extracted.entries['db/cherrystudio.sqlite']?.sha256 !== dbDigest) {
      throw new Error('Backup verification failed: database digest mismatch')
    }
    const verifyDb = openReadonly(join(verifyDir, 'db', 'cherrystudio.sqlite'))
    try {
      quickCheck(verifyDb)
    } finally {
      verifyDb.close()
    }
  } finally {
    rmSync(verifyDir, { recursive: true, force: true })
  }

  return { path: archivePath, sha256: digests.sha256, mode: options.mode, createdAt: new Date().toISOString() }
}

function collect(root: string, prefix: string, sources: ArchiveSource[]): void {
  for (const name of readdirSync(root)) {
    if (SKIPPED_NAMES.has(name)) continue
    const path = join(root, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      collect(path, `${prefix}/${name}`, sources)
    } else if (stat.isFile()) {
      if (name.startsWith('cherrystudio.sqlite')) continue
      sources.push({ name: `${prefix}/${name}`, filePath: path })
    }
  }
}
