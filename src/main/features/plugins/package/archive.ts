import * as fs from 'node:fs'
import * as path from 'node:path'

import StreamZip from 'node-stream-zip'

import { assertNoFoldedPathCollisions, assertZipEntriesWithin } from '@main/utils/zipSafety'

export const MAX_PLUGIN_PACKAGE_SIZE = 200 * 1024 * 1024 // 200 MB
export const MAX_PLUGIN_PACKAGE_FILES = 20_000
export const MAX_PLUGIN_ARCHIVE_SIZE = 500 * 1024 * 1024 // 500 MB
export const MAX_PLUGIN_ARCHIVE_ENTRIES = 50_000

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

  const zip = new StreamZip.async({ file: zipFilePath })
  try {
    const entries = Object.values(await zip.entries())
    const entryNames = entries.map((entry) => entry.name)
    assertZipEntriesWithin(entryNames, destDir)
    assertNoFoldedPathCollisions(entryNames, 'Plugin package')

    const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0)
    if (totalSize > MAX_PLUGIN_ARCHIVE_SIZE) {
      throw new Error(
        `Plugin archive expands to ${totalSize} bytes, exceeding the ${MAX_PLUGIN_ARCHIVE_SIZE}-byte limit`
      )
    }
    if (entries.length > MAX_PLUGIN_ARCHIVE_ENTRIES) {
      throw new Error(
        `Plugin archive contains ${entries.length} entries, exceeding the ${MAX_PLUGIN_ARCHIVE_ENTRIES}-entry limit`
      )
    }

    await fs.promises.mkdir(destDir, { recursive: true })
    await zip.extract(null, destDir)
  } finally {
    await zip.close()
  }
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
  const maxBytes = limits?.maxBytes ?? MAX_PLUGIN_PACKAGE_SIZE
  const maxFiles = limits?.maxFiles ?? MAX_PLUGIN_PACKAGE_FILES
  let fileCount = 0
  let totalSize = 0

  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const fullPath = path.join(dir, entry.name)
      const stat = await fs.promises.lstat(fullPath)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        await walk(fullPath)
      } else if (stat.isFile()) {
        fileCount += 1
        totalSize += stat.size
      }
    }
  }

  await walk(packageDir)

  if (totalSize > maxBytes) {
    throw new Error(`Plugin package size (${totalSize} bytes) exceeds the ${maxBytes}-byte limit`)
  }
  if (fileCount > maxFiles) {
    throw new Error(`Plugin package contains ${fileCount} files, exceeding the ${maxFiles}-file limit`)
  }
}
