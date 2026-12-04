import { randomUUID } from 'node:crypto'

import { reviseMemory as reviseSharedMemory, type MemoryRevision } from '@cherrystudio/memory'

export {
  type MemoryEntry,
  type MemoryPart,
  type MemoryRevision,
  type MemoryUse,
  entriesIn,
  forgottenEntry,
  invalidEntries,
  isMemoryRevision,
  matchesMemoryQuote,
  memoryFactText,
  memoryModelView,
  memorySourceKey,
  parseMemoryEntries,
  retiredMemoryFacts,
  serializeMemoryEntries
} from '@cherrystudio/memory'

export function reviseMemory(content: string, revisions: readonly MemoryRevision[], additions: readonly string[] = []) {
  return reviseSharedMemory(content, revisions, randomUUID, additions)
}
