import fs from 'node:fs/promises'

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
