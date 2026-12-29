import fs from 'node:fs/promises'
import path from 'node:path'

import { isNodeError } from '@main/services/cacheCleanup'

export async function inspectEnvironmentPathStatus(targetPath: string): Promise<'exists' | 'missing' | 'inaccessible'> {
  try {
    const stats = await fs.lstat(targetPath)
    if (stats.isSymbolicLink() || !stats.isDirectory()) return 'inaccessible'
    return 'exists'
  } catch (error) {
    return isNodeError(error, 'ENOENT') ? 'missing' : 'inaccessible'
  }
}

export interface RetentionPolicy {
  readonly cutoffMs: number
  readonly isCurrent: () => boolean
}

/** Measure once, then recheck the same entries under reservation after the provider's risk inspection. */
export async function inspectIdleDirectory(root: string, { cutoffMs, isCurrent }: RetentionPolicy) {
  const pending = [root]
  const snapshot: Array<{ path: string; mtime: number; ctime: number; size: number }> = []
  let bytes = 0
  try {
    while (pending.length) {
      if (!isCurrent()) return null
      const current = pending.pop()!
      const stats = await fs.lstat(current)
      const { mtimeMs: mtime, ctimeMs: ctime, size } = stats
      if (!(mtime > 0 && ctime > 0 && Math.max(mtime, ctime) <= cutoffMs)) return null
      snapshot.push({ path: current, mtime, ctime, size })
      if (stats.isDirectory()) {
        for (const entry of await fs.readdir(current)) pending.push(path.join(current, entry))
      } else {
        if (current === root || (!stats.isSymbolicLink() && !stats.isFile())) return null
        bytes += size
      }
    }
  } catch {
    return null
  }

  const verifyActivity = async () => {
    try {
      for (const entry of snapshot) {
        if (!isCurrent()) return false
        const stats = await fs.lstat(entry.path)
        if (stats.mtimeMs !== entry.mtime || stats.ctimeMs !== entry.ctime || stats.size !== entry.size) return false
      }
      return true
    } catch {
      return false
    }
  }
  return { bytes, verifyActivity }
}
