import * as fs from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'
import { isOutsidePath, nearestExistingRealPathSync } from '@main/utils/file'

const logger = loggerService.withContext('NotesDirectory')

/** Include every child, even files and directories excluded by directory search. */
export async function listNoteImportEntries(parent: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(parent)
  } catch (error) {
    // Planning precedes mkdir. A missing or non-directory parent cannot have children.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    logger.warn('Failed to list a destination folder during note import', error as Error, { parent })
    throw error
  }
}

function isSameOrInsideResolved(candidate: string, container: string): boolean {
  if (candidate === container) return true
  const relative = path.relative(container, candidate)
  return relative.length > 0 && !isOutsidePath(relative)
}

export function validateNotesDirectory(dirPath: string): boolean {
  try {
    if (!dirPath || typeof dirPath !== 'string') return false

    const normalizedPath = path.resolve(dirPath)
    if (!fs.existsSync(normalizedPath) || !fs.statSync(normalizedPath).isDirectory()) return false

    const resolvedPath = nearestExistingRealPathSync(normalizedPath)
    const appDataPath = nearestExistingRealPathSync(application.getPath('sys.appdata'))
    const filesDir = nearestExistingRealPathSync(application.getPath('feature.files.data'))
    const currentNotesDir = nearestExistingRealPathSync(application.getPath('feature.notes.data'))
    if (
      isSameOrInsideResolved(resolvedPath, filesDir) ||
      isSameOrInsideResolved(resolvedPath, appDataPath) ||
      resolvedPath === currentNotesDir
    ) {
      logger.warn(`Invalid directory selection: ${normalizedPath} (app data directory)`)
      return false
    }

    const isSystemRoot =
      (isWin && /^[a-zA-Z]:[\\/]?$/.test(normalizedPath)) ||
      (!isWin &&
        (normalizedPath === '/' ||
          normalizedPath === '/usr' ||
          normalizedPath === '/etc' ||
          normalizedPath === '/System'))
    if (isSystemRoot) {
      logger.warn(`Invalid directory selection: ${normalizedPath} (system root directory)`)
      return false
    }

    try {
      fs.accessSync(normalizedPath, fs.constants.W_OK)
    } catch {
      logger.warn(`Directory not writable: ${normalizedPath}`)
      return false
    }

    return true
  } catch (error) {
    logger.error('Failed to validate notes directory:', error as Error)
    return false
  }
}
