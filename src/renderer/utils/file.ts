import mime from 'mime'

import { ipcApi } from '@renderer/ipc'
import { type FileMetadata } from '@renderer/types/file'
import { isWin } from '@renderer/utils/platform'
import { uuid } from '@renderer/utils/uuid'
import { AbsoluteFilePathSchema, FILE_TYPE, type FileType } from '@shared/types/file'
import { audioExts, createFilePathHandle, documentExts, imageExts, textExts, videoExts } from '@shared/utils/file'

/** Wildcard entry accepting every extension, matching the file dialog's all-files filter. */
export const anyFileExt = '*'

const NON_BROWSER_IMAGE_EXTS = new Set(['.heic', '.heif', '.tif', '.tiff'])
const NON_BROWSER_IMAGE_MIME_TYPES = new Set(['image/heic', 'image/heif', 'image/tif', 'image/tiff'])

/** True unless the image extension is a format Chromium cannot decode in `<img>`. */
export function isBrowserPreviewableImageExt(ext: string | null | undefined): boolean {
  if (!ext) return false
  const normalized = ext.trim().toLowerCase()
  if (!normalized) return false
  return !NON_BROWSER_IMAGE_EXTS.has(normalized.startsWith('.') ? normalized : `.${normalized}`)
}

/** True unless the image MIME type is a format Chromium cannot decode in `<img>`. */
export function isBrowserPreviewableImageMediaType(mediaType: string | null | undefined): boolean {
  if (!mediaType) return false
  const normalized = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return normalized.startsWith('image/') && !NON_BROWSER_IMAGE_MIME_TYPES.has(normalized)
}

/**
 * 从文件路径中提取目录路径。
 * @param {string} filePath 文件路径
 * @returns {string} 目录路径
 */
export function getFileDirectory(filePath: string): string {
  const parts = filePath.split('/')
  return parts.slice(0, -1).join('/')
}

/**
 * 从文件路径中提取文件扩展名。
 * @param {string} filePath 文件路径
 * @returns {string} 文件扩展名（小写），如果没有则返回 '.'
 */
export function getFileExtension(filePath: string): string {
  const separatorIndex = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  const dotIndex = filePath.lastIndexOf('.')
  return dotIndex > separatorIndex ? filePath.slice(dotIndex).toLowerCase() : '.'
}

/**
 * 从文件路径中移除文件扩展名。前导点是隐藏文件名（`.env`）而非扩展名，
 * 目录名里也可能带点（`/srv/app.d/file`），故只按基名的最后一个点判断。
 *
 * @param {string} filePath 文件路径
 * @returns {string} 移除扩展名后的文件路径
 */
export function removeFileExtension(filePath: string): string {
  const separatorIndex = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  const baseName = separatorIndex === -1 ? filePath : filePath.slice(separatorIndex + 1)
  const dotIndex = baseName.lastIndexOf('.')
  if (dotIndex <= 0) return filePath
  return filePath.slice(0, filePath.length - (baseName.length - dotIndex))
}

export function formatFileSize(bytes: number | null | undefined): string {
  return formatBinarySize(bytes, ['KB', 'MB', 'GB', 'TB'])
}

export function formatAttachmentFileSize(bytes: number | null | undefined, locale = 'en-US'): string {
  const label = formatBinarySize(bytes, ['KiB', 'MiB', 'GiB', 'TiB'], locale)
  if (bytes == null || !Number.isFinite(bytes) || bytes < 1024) return label

  return `${label} (${bytes.toLocaleString(locale)} B)`
}

function formatBinarySize(bytes: number | null | undefined, units: string[], locale?: string): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`

  let value = bytes / 1024
  let unitIndex = 0
  while (Math.round(value) >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  const digits = value >= 10 ? 0 : 1
  const amount = locale
    ? value.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false })
    : value.toFixed(digits)
  return `${amount} ${units[unitIndex]}`
}

/**
 * 从文件名中移除特殊字符：
 * - 替换非法字符为下划线
 * - 替换换行符为空格。
 * @param {string} str 输入字符串
 * @returns {string} 处理后的文件名字符串
 */
export function removeSpecialCharactersForFileName(str: string): string {
  return str
    .replace(/[<>:"/\\|?*.]/g, '_')
    .replace(/[\r\n]+/g, ' ')
    .trim()
}

export const excludeFileExt = (ext: string): string => `!${ext.toLowerCase()}`

/**
 * 判断扩展名是否被允许列表接受，遵守 anyFileExt 通配符。
 *
 * 所有对能力列表的接受判断都必须走这里：直接用 `supportExts.includes(ext)` 会悄悄
 * 恢复通配符已经解除的格式过滤（剪贴板图片粘贴就是这样被拒的）。
 * @param {string} ext 待判断的扩展名（含点号）
 * @param {readonly string[]} supportExts 支持的文件扩展名列表
 * @returns {boolean} 被接受返回true，否则返回false
 */
export function isSupportedExtension(ext: string, supportExts: readonly string[]): boolean {
  const normalizedExt = (ext ?? '').toLowerCase()
  if (normalizedExt && normalizedExt !== '.' && supportExts.includes(excludeFileExt(normalizedExt))) {
    return false
  }
  return supportExts.includes(anyFileExt) || supportExts.includes(normalizedExt)
}

/**
 * 检查文件是否为支持的类型。
 * 支持的文件类型包括:
 * 1. supportExts 含有通配符 anyFileExt（不做任何过滤）
 * 2. 文件扩展名在supportExts集合中的文件
 * 3. 文本文件
 * @param {string} filePath 文件路径
 * @param {Set<string>} supportExts 支持的文件扩展名集合
 * @returns {Promise<boolean>} 如果文件类型受支持返回true，否则返回false
 */
export async function isSupportedFile(filePath: string, supportExts: Set<string>): Promise<boolean> {
  try {
    const ext = getFileExtension(filePath)
    if (ext !== '.' && supportExts.has(excludeFileExt(ext))) {
      return false
    }
    if (supportExts.has(anyFileExt) || supportExts.has(ext)) {
      return true
    }

    const meta = await ipcApi.request('file.get_metadata', createFilePathHandle(AbsoluteFilePathSchema.parse(filePath)))
    if (meta?.kind === 'file' && meta.type === 'text') {
      return true
    }

    return false
  } catch (error) {
    return false
  }
}

/**
 * Describe the file at `filePath` in the legacy `FileMetadata` shape under a fresh id.
 * Resolves `null` when the path is not absolute or nothing readable is there.
 */
export async function getFileMetadataByPath(filePath: string): Promise<FileMetadata | null> {
  const absolutePath = AbsoluteFilePathSchema.safeParse(filePath)
  if (!absolutePath.success) return null
  const metadata = await ipcApi.request('file.get_metadata', createFilePathHandle(absolutePath.data))
  if (!metadata) return null

  // A backslash is an ordinary file name character outside Windows.
  const separatorIndex = Math.max(filePath.lastIndexOf('/'), isWin ? filePath.lastIndexOf('\\') : -1)
  const name = filePath.slice(separatorIndex + 1)
  const dotIndex = name.lastIndexOf('.')
  return {
    id: uuid(),
    origin_name: name,
    name,
    path: filePath,
    created_at: new Date(metadata.createdAt).toISOString(),
    size: metadata.size,
    ext: dotIndex > 0 ? name.slice(dotIndex) : '',
    type: metadata.kind === 'file' ? metadata.type : FILE_TYPE.OTHER,
    count: 1
  }
}

/** Read a file as text. `detectEncoding` decodes files that are not UTF-8 (GBK, UTF-16, …). */
export async function readTextFile(filePath: string, options?: { detectEncoding?: boolean }): Promise<string> {
  return ipcApi.request('file.read_text', { path: AbsoluteFilePathSchema.parse(filePath), ...options })
}

export async function isTextFile(filePath: string): Promise<boolean> {
  const set = new Set(textExts)
  return isSupportedFile(filePath, set)
}

export async function filterSupportedFiles(files: FileMetadata[], supportExts: string[]): Promise<FileMetadata[]> {
  const extensionSet = new Set(supportExts)
  const validationResults = await Promise.all(
    files.map(async (file) => ({
      file,
      isValid: await isSupportedFile(file.path, extensionSet)
    }))
  )
  return validationResults.filter((result) => result.isValid).map((result) => result.file)
}

export const mime2type = (mimeStr: string): FileType => {
  const mimeType = mimeStr.toLowerCase()
  const ext = mime.getExtension(mimeType)
  if (ext) {
    if (textExts.includes(ext)) {
      return FILE_TYPE.TEXT
    } else if (imageExts.includes(ext)) {
      return FILE_TYPE.IMAGE
    } else if (documentExts.includes(ext)) {
      return FILE_TYPE.DOCUMENT
    } else if (audioExts.includes(ext)) {
      return FILE_TYPE.AUDIO
    } else if (videoExts.includes(ext)) {
      return FILE_TYPE.VIDEO
    }
  }
  return FILE_TYPE.OTHER
}

export function parseFileTypes(str: string): FileType | null {
  if (Object.values(FILE_TYPE).some((type) => type === str)) {
    return str as FileType
  }
  return null
}
