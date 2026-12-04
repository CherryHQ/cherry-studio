import path from 'node:path'

import { MemoryStore as SharedMemoryStore, type MemoryFileChange } from '@cherrystudio/memory'

import { DesktopMemoryStorage } from './desktopMemoryStorage'
import { initializeMemoryFiles } from './memoryFiles'

export type {
  MemoryAccess,
  MemoryApproval,
  MemoryChangePreview,
  MemoryClearPreview,
  MemoryCommitResult,
  MemoryMutation,
  MemoryRead,
  MemoryRecoveryPreview
} from '@cherrystudio/memory'

export class MemoryStore extends SharedMemoryStore {
  private readonly files: DesktopMemoryStorage

  constructor(
    root: string,
    backupRoot: string,
    backupDataRoot = path.dirname(backupRoot),
    onInvalidate?: () => void,
    beforeHistoryWrite?: (batchId: string, changes: readonly MemoryFileChange[]) => void
  ) {
    const files = new DesktopMemoryStorage(root, backupRoot, backupDataRoot)
    super(files, files.backups, onInvalidate, beforeHistoryWrite)
    this.files = files
  }

  async initialize(): Promise<void> {
    await this.files.initialize()
    await initializeMemoryFiles(this.files.directory, { createEntry: await this.shouldInitializeEntry() })
  }
}
