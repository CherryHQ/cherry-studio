import fs from 'node:fs'
import path from 'node:path'

import StreamZip from 'node-stream-zip'

import { foldPathSegment } from '@main/utils/file'

/**
 * Defense-in-depth zip-slip guard: node-stream-zip rejects malicious names at parse
 * time (`validateName`), but nothing at the extract() call boundary enforces
 * containment — this keeps the guarantee independent of lib internals or config
 * (`skipEntryNameValidation`). Nested subdirectories are allowed (archives
 * legitimately contain them).
 *
 * @throws Error if any entry name escapes `baseDir`
 */
export function assertZipEntriesWithin(entryNames: string[], baseDir: string): void {
  const root = path.resolve(baseDir)
  for (const name of entryNames) {
    const dest = path.resolve(baseDir, name)
    if (dest !== root && !dest.startsWith(root + path.sep)) {
      throw new Error(`Unsafe zip entry path (zip-slip): ${name}`)
    }
  }
}

/**
 * Reject archives whose entries collide once case and Unicode composition are folded.
 *
 * Such paths land on one file on Windows and default macOS volumes, so the extracted content would
 * depend on the platform and on which entry was written last. Colliding archives are rejected
 * rather than resolved: there is no correct entry to keep.
 *
 * @param subject - What holds the paths, named in the error (e.g. `Skill`, `MCP package`)
 * @throws Error naming the two colliding paths
 */
export function assertNoFoldedPathCollisions(paths: readonly string[], subject = 'Archive'): void {
  type PathNode = { part: string; children: Map<string, PathNode>; entryPath?: string }
  const root = new Map<string, PathNode>()

  // One node per directory level: an entry name can nest tens of thousands of levels deep, so
  // re-joining every prefix would block the main process for minutes.
  for (const entryPath of paths) {
    const parts = entryPath.split('/').filter(Boolean)
    let level = root
    let leaf: PathNode | undefined
    for (const [index, part] of parts.entries()) {
      const key = foldPathSegment(part)
      let node = level.get(key)
      if (!node) {
        node = { part, children: new Map() }
        level.set(key, node)
      } else if (node.part !== part) {
        const parent = parts.slice(0, index).join('/')
        const [previous, current] = [node.part, part].map((name) => (parent ? `${parent}/${name}` : name))
        throw new Error(
          `${subject} contains paths that collide once case and Unicode are normalized (${previous}, ${current}).`
        )
      }
      leaf = node
      level = node.children
    }
    if (leaf?.entryPath !== undefined) {
      throw new Error(
        `${subject} contains paths that collide once case and Unicode are normalized (${leaf.entryPath}, ${entryPath}).`
      )
    }
    if (leaf) leaf.entryPath = entryPath
  }
}

export interface SafeZipExtractOptions {
  readonly maxArchiveBytes: number
  readonly maxEntries: number
  readonly subject?: string
}

export interface DirectoryLimitOptions {
  readonly maxBytes: number
  readonly maxFiles: number
  readonly subject?: string
  readonly ignoreNames?: ReadonlySet<string>
}

/**
 * Safely extract a ZIP archive after enforcing zip-slip, case/Unicode collision,
 * total uncompressed byte, and entry-count bounds on the central directory.
 */
export async function extractSafeZip(
  zipFilePath: string,
  destDir: string,
  options: SafeZipExtractOptions
): Promise<void> {
  const label = options.subject ?? 'Archive'
  const zip = new StreamZip.async({ file: zipFilePath })

  try {
    const storedEntries = await zip.entries()
    const entries = Object.values(storedEntries)
    // node-stream-zip keys entries on a plain object, so a root `__proto__` entry replaces the
    // object's prototype instead of becoming an own key.
    const prototypeEntry: unknown = Object.getPrototypeOf(storedEntries)
    if (
      prototypeEntry !== null &&
      prototypeEntry !== Object.prototype &&
      typeof (prototypeEntry as StreamZip.ZipEntry).name === 'string'
    ) {
      entries.push(prototypeEntry as StreamZip.ZipEntry)
    }
    if (entries.length !== (await zip.entriesCount)) {
      throw new Error(`${label} archive contains duplicate entry names`)
    }
    const entryNames = entries.map((entry) => entry.name)
    assertZipEntriesWithin(entryNames, destDir)
    assertNoFoldedPathCollisions(entryNames, label)

    const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0)
    if (totalSize > options.maxArchiveBytes) {
      throw new Error(
        `${label} archive expands to ${totalSize} bytes when extracted, over the ${options.maxArchiveBytes}-byte limit`
      )
    }
    if (entries.length > options.maxEntries) {
      throw new Error(`${label} archive contains ${entries.length} entries, over the ${options.maxEntries}-entry limit`)
    }

    await fs.promises.mkdir(destDir, { recursive: true })
    await zip.extract(null, destDir)
  } finally {
    await zip.close()
  }
}

/**
 * Enforce byte and regular-file ceilings on a directory tree while skipping symlinks
 * and optional ignored directory/file names (e.g. `.git`).
 */
export async function assertDirectoryWithinLimits(dirPath: string, options: DirectoryLimitOptions): Promise<void> {
  const label = options.subject ?? 'Directory'
  let fileCount = 0
  let totalSize = 0

  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (options.ignoreNames?.has(entry.name)) continue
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

  await walk(dirPath)

  if (totalSize > options.maxBytes) {
    throw new Error(`${label} holds ${totalSize} bytes, over the ${options.maxBytes}-byte limit`)
  }
  if (fileCount > options.maxFiles) {
    throw new Error(`${label} holds ${fileCount} files, over the ${options.maxFiles}-file limit`)
  }
}
