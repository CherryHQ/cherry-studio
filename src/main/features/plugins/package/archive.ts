import * as fs from 'node:fs'
import * as path from 'node:path'

import { assertDirectoryWithinLimits, extractSafeZip } from '@main/utils/zipSafety'
import { MCP_PACKAGE_UPLOAD_MAX_BYTES, toMiB } from '@shared/ipc/limits'

export const MAX_PLUGIN_PACKAGE_SIZE = 200 * 1024 * 1024 // 200 MB
export const MAX_PLUGIN_PACKAGE_FILES = 20_000
export const MAX_PLUGIN_ARCHIVE_SIZE = 500 * 1024 * 1024 // 500 MB
export const MAX_PLUGIN_ARCHIVE_ENTRIES = 50_000

/** Validate an IPC-uploaded plugin/package archive name, extension, and byte buffer. */
export function validateArchiveUploadPayload(
  fileBuffer: ArrayBuffer | NodeJS.ArrayBufferView,
  fileName: string,
  allowedExtensions: readonly string[]
): Buffer {
  if (typeof fileName !== 'string') {
    throw new Error('Invalid package upload: file name must be a string')
  }

  const trimmedFileName = fileName.trim()
  if (!trimmedFileName) {
    throw new Error('Invalid package upload: file name cannot be empty')
  }
  if (trimmedFileName !== fileName) {
    throw new Error('Invalid package upload: file name cannot contain leading or trailing whitespace')
  }
  if (trimmedFileName.includes('\0') || /[/\\]/.test(trimmedFileName)) {
    throw new Error('Invalid package upload: file name cannot contain path separators')
  }
  if (!/^[A-Za-z0-9._ ()@+-]+$/.test(trimmedFileName)) {
    throw new Error('Invalid package upload: file name contains unsupported characters')
  }

  const normalizedExts = allowedExtensions.map((ext) => `.${ext.toLowerCase().replace(/^\./, '')}`)
  const actualExt = path.extname(trimmedFileName).toLowerCase()
  if (!normalizedExts.includes(actualExt)) {
    throw new Error(`Invalid package upload: expected a ${normalizedExts.join(' / ')} file`)
  }

  let buffer: Buffer
  if (fileBuffer instanceof ArrayBuffer) {
    buffer = Buffer.from(fileBuffer)
  } else if (ArrayBuffer.isView(fileBuffer)) {
    buffer = Buffer.from(fileBuffer.buffer, fileBuffer.byteOffset, fileBuffer.byteLength)
  } else {
    throw new Error('Invalid package upload: file buffer must be an ArrayBuffer')
  }

  if (buffer.byteLength === 0) {
    throw new Error('Invalid package upload: file buffer cannot be empty')
  }
  if (buffer.byteLength > MCP_PACKAGE_UPLOAD_MAX_BYTES) {
    throw new Error(`Invalid package upload: file exceeds the ${toMiB(MCP_PACKAGE_UPLOAD_MAX_BYTES)} MiB size limit`)
  }

  return buffer
}

export interface PluginDirectoryLimits {
  readonly maxBytes?: number
  readonly maxFiles?: number
}

const IGNORED_TOP_LEVEL_ENTRIES = new Set(['__MACOSX', '.DS_Store'])

/**
 * Safely extract a ZIP archive to `destDir` with zip-slip, case/Unicode collision,
 * entry-count, and uncompressed-size guards.
 */
export async function extractPluginZip(zipFilePath: string, destDir: string): Promise<void> {
  const stats = await fs.promises.stat(zipFilePath)
  if (!stats.isFile()) {
    throw new Error(`Archive path is not a file: ${zipFilePath}`)
  }

  await extractSafeZip(zipFilePath, destDir, {
    maxArchiveBytes: MAX_PLUGIN_ARCHIVE_SIZE,
    maxEntries: MAX_PLUGIN_ARCHIVE_ENTRIES,
    subject: 'Plugin package'
  })
}

/**
 * If an extracted archive wraps all files inside a single top-level directory
 * (standard for GitHub zipballs / release archives), unwrap and return that directory.
 */
export async function unwrapSingleTopLevelDir(extractedDir: string): Promise<string> {
  const entries = (await fs.promises.readdir(extractedDir, { withFileTypes: true })).filter(
    (entry) => !IGNORED_TOP_LEVEL_ENTRIES.has(entry.name)
  )
  if (entries.length === 1 && entries[0].isDirectory()) {
    return path.join(extractedDir, entries[0].name)
  }
  return extractedDir
}

/**
 * Verify that an unpacked package directory stays within file-count and total-byte ceilings.
 */
export async function assertPluginDirectoryWithinLimits(
  packageDir: string,
  limits?: PluginDirectoryLimits
): Promise<void> {
  await assertDirectoryWithinLimits(packageDir, {
    maxBytes: limits?.maxBytes ?? MAX_PLUGIN_PACKAGE_SIZE,
    maxFiles: limits?.maxFiles ?? MAX_PLUGIN_PACKAGE_FILES,
    subject: 'Plugin package',
    ignoreNames: new Set(['.git'])
  })
}
