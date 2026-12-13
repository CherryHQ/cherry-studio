import { createHash } from 'node:crypto'

import { foldPathSegment } from '@main/utils/file'

const MAX_FOLDER_NAME_LENGTH = 80
const HASH_SUFFIX_LENGTH = 8
const WINDOWS_RESERVED_FOLDER_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

const shortHash = (input: string): string =>
  createHash('sha256').update(input).digest('hex').slice(0, HASH_SUFFIX_LENGTH)

export function sanitizeFolderName(folderName: string): string {
  const normalized = folderName.normalize('NFC').trim()
  let sanitized = normalized
    .replace(/\0/g, '')
    .replace(/[^\p{L}\p{M}\p{N}_-]/gu, '_')
    .replace(/^\p{M}+/u, '')

  if (!/[\p{L}\p{N}]/u.test(sanitized)) {
    if (!normalized) return ''
    return `skill-${shortHash(normalized)}`
  }

  const codePoints = Array.from(sanitized)
  if (codePoints.length > MAX_FOLDER_NAME_LENGTH) {
    const prefixLength = MAX_FOLDER_NAME_LENGTH - HASH_SUFFIX_LENGTH - 1
    sanitized = `${codePoints.slice(0, prefixLength).join('')}-${shortHash(normalized)}`
  }

  if (WINDOWS_RESERVED_FOLDER_NAME.test(sanitized)) {
    sanitized = `${sanitized}-skill`
  }

  return sanitized
}

/** Case- and Unicode-folding key for folder names so platform-equivalent names match. */
export function normalizeFolderKey(folderName: string): string {
  return foldPathSegment(folderName)
}

export function resolvePluginSkillFolderName(pluginId: string, skillFolderName: string): string {
  const baseName = skillFolderName === pluginId ? pluginId : `${pluginId}--${skillFolderName}`
  return sanitizeFolderName(baseName)
}
