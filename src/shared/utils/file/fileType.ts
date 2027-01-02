import { FILE_TYPE, type FileType } from '@shared/types/file'

import { audioExts, documentExts, imageExts, textExts, videoExts } from './fileExtensions'

const buildFileTypeMap = (): Readonly<Record<string, FileType>> => {
  const entries: Array<[string, FileType]> = []
  const add = (exts: readonly string[], type: FileType) => {
    for (const ext of exts) {
      entries.push([ext.replace(/^\./, '').toLowerCase(), type])
    }
  }
  add(imageExts, FILE_TYPE.IMAGE)
  add(videoExts, FILE_TYPE.VIDEO)
  add(audioExts, FILE_TYPE.AUDIO)
  add(textExts, FILE_TYPE.TEXT)
  add(documentExts, FILE_TYPE.DOCUMENT)
  return Object.freeze(Object.fromEntries(entries))
}

export const fileTypeMap: Readonly<Record<string, FileType>> = buildFileTypeMap()

export function getFileTypeByExt(ext: string): FileType {
  const normalized = ext.replace(/^\./, '').toLowerCase()
  if (!normalized) return FILE_TYPE.OTHER
  return Object.hasOwn(fileTypeMap, normalized) ? fileTypeMap[normalized] : FILE_TYPE.OTHER
}

const NON_EMPTY_BINARY_ATTACHMENT_TYPES = new Set<FileType>([
  FILE_TYPE.DOCUMENT,
  FILE_TYPE.IMAGE,
  FILE_TYPE.AUDIO,
  FILE_TYPE.VIDEO
])

export function requiresNonEmptyBinaryAttachment(file: { ext?: string; type?: FileType }): boolean {
  return NON_EMPTY_BINARY_ATTACHMENT_TYPES.has(file.type ?? getFileTypeByExt(file.ext ?? ''))
}
