import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { extractArchive } from '../backup/archive'

export interface RestoreOptions {
  archivePath: string
  userData: string
  dbPath: string
  bootConfigPath: string
  workDir: string
  quarantined?: boolean
}

export interface RestoreResult {
  mode: 'restored' | 'quarantined'
  location: string
}

export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const staging = join(options.workDir, `restore-${stamp}`)
  try {
    await extractArchive(options.archivePath, staging)
    const backupDb = join(staging, 'db', 'cherrystudio.sqlite')
    if (!existsSync(backupDb)) throw new Error('Backup archive does not contain a database')

    if (options.quarantined) {
      const quarantine = join(options.workDir, `quarantine-${stamp}`)
      mkdirSync(quarantine, { recursive: true, mode: 0o700 })
      copyFileSync(backupDb, join(quarantine, 'cherrystudio.sqlite'))
      const bootConfig = join(staging, 'boot-config', 'boot-config.json')
      if (existsSync(bootConfig)) copyFileSync(bootConfig, join(quarantine, 'boot-config.json'))
      return { mode: 'quarantined', location: quarantine }
    }

    quarantineLiveDatabase(options.dbPath, options.workDir, stamp)
    mkdirSync(dirname(options.dbPath), { recursive: true })
    copyFileSync(backupDb, options.dbPath)

    const bootConfig = join(staging, 'boot-config', 'boot-config.json')
    if (existsSync(bootConfig)) {
      if (existsSync(options.bootConfigPath)) {
        copyFileSync(options.bootConfigPath, `${options.bootConfigPath}.doctor-pre-restore`)
      }
      mkdirSync(dirname(options.bootConfigPath), { recursive: true })
      copyFileSync(bootConfig, options.bootConfigPath)
    }

    return { mode: 'restored', location: options.dbPath }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function quarantineLiveDatabase(dbPath: string, workDir: string, stamp: string): void {
  const quarantine = join(workDir, `quarantine-${stamp}`)
  mkdirSync(quarantine, { recursive: true, mode: 0o700 })
  for (const suffix of ['', '-wal', '-shm']) {
    const path = `${dbPath}${suffix}`
    if (existsSync(path)) renameSync(path, join(quarantine, `cherrystudio.sqlite${suffix}`))
  }
}
