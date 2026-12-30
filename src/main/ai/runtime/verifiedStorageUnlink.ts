import fs from 'node:fs/promises'

import { loggerService } from '@logger'
import type { DurableStoreId, HarnessContextId } from '@main/ai/agentSession/threadOwnership'

const logger = loggerService.withContext('VerifiedStorageUnlink')

const reclaimProof: unique symbol = Symbol('storage-reclaim')

export interface VerifiedStorageReclaim {
  readonly [reclaimProof]: true
  readonly ownerId: DurableStoreId | HarnessContextId
  readonly kind: 'pi-durable' | 'claude-code'
  readonly filePath: string
}

/** Mint a storage unlink proof only after shared-claim, live-connection, recovery, and sidecar gates pass. */
export function mintVerifiedStorageReclaim(
  ownerId: DurableStoreId | HarnessContextId,
  kind: 'pi-durable' | 'claude-code',
  filePath: string
): VerifiedStorageReclaim {
  if (!filePath.trim()) throw new TypeError('Reclaim filePath must not be empty')
  return { [reclaimProof]: true, ownerId, kind, filePath }
}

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
      ownerId: proof.ownerId,
      kind: proof.kind,
      filePath: proof.filePath,
      error
    })
    return false
  }
}
