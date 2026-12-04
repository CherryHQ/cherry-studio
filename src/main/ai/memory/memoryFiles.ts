import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  assertMemoryTarget,
  MEMORY_ENTRY,
  MEMORY_MAX_BYTES,
  MEMORY_TOPICS,
  MemoryError,
  memoryEntryPreview
} from '@cherrystudio/memory'
import { fsyncDirectoryOf, prepareAtomicWrite } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

export {
  assertMemoryContent,
  assertMemoryTarget,
  MEMORY_ENTRY,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_LINES,
  MEMORY_TOPICS,
  MEMORY_WARNING_BYTES,
  MEMORY_WARNING_LINES,
  MemoryError,
  memoryEntryPreview,
  memoryLineCount
} from '@cherrystudio/memory'
const COMPLETE_READ_BYTES = 20 * 1024 * 1024

export async function initializeMemoryFiles(root: string, options: { createEntry?: boolean } = {}): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  await assertMemoryPath(root, '')
  await ensureMemoryDirectory(root, MEMORY_TOPICS)
  if (process.platform === 'win32')
    await promisify(execFile)('attrib.exe', ['+H', path.join(root, MEMORY_TOPICS)], { windowsHide: true })
  if (options.createEntry !== false) {
    const entry = await assertMemoryPath(root, MEMORY_ENTRY)
    try {
      const handle = await open(entry, 'wx', 0o600)
      await handle.close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  await readMemoryEntry(root)
}

export function memoryHash(bytes: Uint8Array): string
export function memoryHash(bytes: null): null
export function memoryHash(bytes: Uint8Array | null): string | null
export function memoryHash(bytes: Uint8Array | null): string | null {
  return bytes === null ? null : createHash('sha256').update(bytes).digest('hex')
}

export async function statIfPresent(target: string) {
  try {
    return await lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Validate each component without following links, including absent creation targets. */
export async function assertMemoryPath(root: string, relative: string): Promise<string> {
  const resolvedRoot = path.resolve(root)
  const target = path.resolve(resolvedRoot, relative)
  const fromRoot = path.relative(resolvedRoot, target)
  if (path.isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`)) {
    throw new MemoryError('invalid-path', 'Memory path escapes its scope')
  }
  let current = resolvedRoot
  const rootStat = await statIfPresent(current)
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new MemoryError('invalid-path', 'Memory root must be a real directory')
  }
  const canonicalRoot = await realpath(resolvedRoot)
  for (const segment of fromRoot ? fromRoot.split(path.sep) : []) {
    current = path.join(current, segment)
    const stat = await statIfPresent(current)
    if (!stat) break
    if (stat.isSymbolicLink() || (current !== target && !stat.isDirectory())) {
      throw new MemoryError('invalid-path', 'Memory paths must not contain links or non-directory parents')
    }
    const actual = path.relative(canonicalRoot, await realpath(current))
    if (path.isAbsolute(actual) || actual === '..' || actual.startsWith(`..${path.sep}`)) {
      throw new MemoryError('invalid-path', 'Memory path resolves outside its scope')
    }
  }
  return target
}

export async function readMemoryBytes(
  root: string,
  relative: string,
  maxBytes = COMPLETE_READ_BYTES
): Promise<Buffer | null> {
  const target = await assertMemoryPath(root, relative)
  const stat = await statIfPresent(target)
  if (!stat) return null
  if (!stat.isFile()) throw new MemoryError('invalid-path', 'Memory target must be a regular file')
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
  const handle = await open(target, flags)
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw new MemoryError('invalid-path', 'Memory target must be a regular file')
    if (before.size > Math.min(maxBytes, COMPLETE_READ_BYTES)) {
      throw new MemoryError(
        'limit',
        'Memory file exceeds the complete-read budget; preserve and reorganize the original'
      )
    }
    const buffer = Buffer.alloc(before.size + 1)
    let length = 0
    while (length < buffer.length) {
      const result = await handle.read(buffer, length, buffer.length - length, length)
      if (result.bytesRead === 0) break
      length += result.bytesRead
    }
    const bytes = buffer.subarray(0, length)
    const after = await handle.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes.length !== after.size) {
      throw new MemoryError('conflict', 'Memory changed during the read')
    }
    await assertMemoryPath(root, relative)
    return bytes
  } finally {
    await handle.close()
  }
}

/** Entry injection has a bounded read and never produces an editing receipt. */
export async function readMemoryEntry(
  root: string,
  relative = MEMORY_ENTRY
): Promise<{ content: string; truncated: boolean }> {
  const target = await assertMemoryPath(root, relative)
  const stat = await statIfPresent(target)
  if (!stat) return { content: '', truncated: false }
  if (!stat.isFile()) throw new MemoryError('invalid-path', 'Memory entry must be a regular file')
  const handle = await open(target, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
  try {
    const buffer = Buffer.alloc(MEMORY_MAX_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const result = await handle.read(buffer, length, buffer.length - length, length)
      if (result.bytesRead === 0) break
      length += result.bytesRead
    }
    const incomplete = length > MEMORY_MAX_BYTES
    let content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length), {
      stream: incomplete
    })
    if (incomplete) content = content.slice(0, content.lastIndexOf('\n') + 1)
    await assertMemoryPath(root, relative)
    const preview = memoryEntryPreview(content)
    return { content: preview.content, truncated: incomplete || preview.truncated }
  } finally {
    await handle.close()
  }
}

export async function writeMemoryBytes(
  root: string,
  relative: string,
  bytes: Buffer | null,
  assertCurrent: () => void = () => undefined,
  publication?: {
    before(stagedPath: string): Promise<void>
    deletedFile: string
  }
): Promise<void> {
  const target = await assertMemoryPath(root, relative)
  if (bytes === null) {
    if (publication) await publication.before(target)
    assertCurrent()
    if (publication) {
      await rename(target, publication.deletedFile)
      await fsyncDirectoryOf(publication.deletedFile)
      await fsyncDirectoryOf(target)
    } else await unlink(target)
    return
  }
  const prepared = await prepareAtomicWrite(AbsoluteFilePathSchema.parse(target), bytes, { mode: 0o600 })
  await prepared.commit(async (staged) => {
    if (publication) await publication.before(staged)
    await assertMemoryPath(root, relative)
    return assertCurrent
  })
}

export async function ensureMemoryDirectory(root: string, relative: string): Promise<void> {
  const target = await assertMemoryPath(root, relative)
  await mkdir(target, { recursive: true, mode: 0o700 })
  const stat = await statIfPresent(await assertMemoryPath(root, relative))
  if (!stat?.isDirectory()) throw new MemoryError('invalid-path', 'Memory directory is not a directory')
}

export async function listMemoryFiles(root: string): Promise<string[]> {
  const files: string[] = []
  const entry = await statIfPresent(await assertMemoryPath(root, MEMORY_ENTRY))
  if (entry?.isFile()) files.push(MEMORY_ENTRY)
  const topics = await assertMemoryPath(root, MEMORY_TOPICS)
  const topicStat = await statIfPresent(topics)
  if (!topicStat) return files
  if (!topicStat.isDirectory()) throw new MemoryError('invalid-path', 'Memory topics must be a directory')
  for (const entry of await readdir(topics, { withFileTypes: true })) {
    const relative = `${MEMORY_TOPICS}/${entry.name}`
    try {
      assertMemoryTarget(relative)
    } catch {
      continue
    }
    await assertMemoryPath(root, relative)
    if (entry.isFile()) files.push(relative)
  }
  return files.sort()
}
