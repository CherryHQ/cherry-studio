import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export interface CleanupOptions {
  sessionDir: string
  keepBackup: boolean
  backupPath?: string
}

export function cleanupSession(options: CleanupOptions): string[] {
  const removed: string[] = []
  for (const name of ['sandbox', 'crush-config', 'downloads']) {
    const path = join(options.sessionDir, name)
    if (existsSync(path)) {
      rmSync(path, { recursive: true, force: true })
      removed.push(path)
    }
  }
  if (!options.keepBackup && options.backupPath && existsSync(options.backupPath)) {
    rmSync(options.backupPath, { force: true })
    removed.push(options.backupPath)
  }
  return removed
}
