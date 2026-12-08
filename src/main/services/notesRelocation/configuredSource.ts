import fs from 'node:fs'
import path from 'node:path'

import { application } from '@application'

import { isAllowedNotesDirectory, NotesRelocationValidationError, realPath } from './validation'

export function resolveConfiguredNotesDirectoryPath(): string {
  const preference = application.get('PreferenceService').get('feature.notes.path')?.trim()
  const defaultPath = application.getPath('feature.notes.data')
  if (!preference) {
    return defaultPath
  }

  const normalized = path.resolve(preference)
  try {
    if (!isAllowedNotesDirectory(normalized)) {
      return defaultPath
    }
    return normalized
  } catch {
    // Missing or invalid — match renderer resolveNotesPath fallback to default.
  }
  return defaultPath
}

export function assertNotesRelocationSourceStillCurrent(sourceRealPath: string): void {
  if (sourceRealPath === realPath(resolveConfiguredNotesDirectoryPath())) {
    return
  }

  const preference = application.get('PreferenceService').get('feature.notes.path')
  if (preference?.trim() && sourceRealPath === realPath(preference)) {
    try {
      fs.accessSync(sourceRealPath, fs.constants.W_OK)
    } catch {
      return
    }
  }

  throw new NotesRelocationValidationError('stale_source', 'notes relocation source is stale')
}
