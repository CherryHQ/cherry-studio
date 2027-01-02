import type { AbsoluteFilePath } from '@shared/types/file'
import { KB, MB } from '@shared/utils/constants'
import { WORKSPACE_ICON_MAX_IMAGE_BYTES } from '@shared/utils/workspaceIcon'

export interface IconRoot {
  path: AbsoluteFilePath
  identity: string
}

interface IconFile {
  bytes: Buffer
  fingerprint: string
}

export interface IconEntry {
  name: string
  isDirectory: boolean
}

// Paths are root-relative, slash-separated. The empty string denotes the root for list only.
export interface IconReader {
  list(directory: string): Promise<IconEntry[]>
  read(path: string, maxBytes: number): Promise<IconFile | null>
  fingerprint(path: string): Promise<string | null>
}

// Only the budget owner can reserve bytes before a file is read.
export interface IconFileSource extends Omit<IconReader, 'read'> {
  read(path: string, maxBytes: number, reserve: (size: number) => void): Promise<IconFile | null>
}

export interface IconCandidate {
  path: string
  /** Stable product identity, distinct across app roots. */
  product: string
}

export const ICON_LIMITS = {
  depth: 4,
  directories: 400,
  entriesPerDirectory: 128,
  entries: 8000,
  candidates: 32,
  probes: 1024,
  parallel: 6,
  declarationBytes: 128 * KB,
  imageBytes: WORKSPACE_ICON_MAX_IMAGE_BYTES,
  svgBytes: 512 * KB,
  totalBytes: 16 * MB,
  deadlineMs: 2000
} as const

export class IncompleteDiscovery extends Error {}

/** A bound on directory enumeration, distinct from an I/O or snapshot failure. */
export class DirectoryScanLimit extends IncompleteDiscovery {
  constructor(readonly scope: 'directory' | 'scan' = 'directory') {
    super()
  }
}
