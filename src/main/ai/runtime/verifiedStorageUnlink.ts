import fs from 'node:fs/promises'

import type { VerifiedStorageReclaim } from '@data/services/agentThreadOwnership'
import { loggerService } from '@logger'

const logger = loggerService.withContext('VerifiedStorageUnlink')

/** Remove a runtime storage file or directory only when authorized by a verified reclaim proof. */
export async function unlinkVerifiedStorage(proof: VerifiedStorageReclaim): Promise<boolean> {
  const stats = await fs.lstat(proof.filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!stats) return false
  try {
    await fs.rm(proof.filePath, { recursive: true, force: true })
    return true
  } catch (error) {
    logger.warn('Failed to unlink verified reclaimable storage — left for orphan sweep', {
      backendId: proof.backendId,
      kind: proof.kind,
      filePath: proof.filePath,
      error
    })
    return false
  }
}
