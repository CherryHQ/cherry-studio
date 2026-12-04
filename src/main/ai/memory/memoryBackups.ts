import {
  createMemoryBackup as createBackup,
  findLegacyMemoryBackup as findLegacy,
  latestMemoryBackup as latestBackup,
  saveMemoryBackup as saveBackup,
  type MemoryBatch,
  type MemoryFileChange,
  type MemoryMutationSource
} from '@cherrystudio/memory'

import { desktopMemoryBackups } from './desktopMemoryStorage'

export { MEMORY_BACKUP_BYTES } from '@cherrystudio/memory'
export type { MemoryLegacyOriginal, MemoryFileChange, MemoryMutationSource } from '@cherrystudio/memory'

export function createMemoryBackup(
  root: string,
  changes: readonly MemoryFileChange[],
  source: MemoryMutationSource,
  options?: Omit<NonNullable<Parameters<typeof createBackup>[3]>, 'activeRoot'>
) {
  return createBackup(desktopMemoryBackups(root), changes, source, options)
}
export function saveMemoryBackup(root: string, batch: MemoryBatch) {
  return saveBackup(desktopMemoryBackups(root), batch)
}
export function latestMemoryBackup(root: string, id?: string) {
  return latestBackup(desktopMemoryBackups(root), id)
}
export function findLegacyMemoryBackup(root: string, hash: string) {
  return findLegacy(desktopMemoryBackups(root), hash)
}
