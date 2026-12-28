import { type BigIntStats, constants } from 'node:fs'
import { open, opendir } from 'node:fs/promises'

import { isLinux, isMac } from '@main/core/platform'
import { AsyncInitializer } from '@shared/utils/async'

import { workspaceFileIdentity } from '../workspaceFileIdentity'
import { DirectoryScanLimit, type IconEntry, IncompleteDiscovery } from './types'

// macOS sys/attr.h. Request only ATTR_CMN_RETURNED_ATTRS, NAME and OBJTYPE.
// The 36-byte header plus a name and its terminator are aligned to 8 bytes.
const MIN_RECORD = 40
const MAX_RECORD = 36 + 1024 + 4 // Darwin MAXPATHLEN, including the terminator, rounded up to 8 bytes.
const NAME_AND_TYPE = 0x09
const attributes = Buffer.alloc(24)
attributes.writeUInt16LE(5)
attributes.writeUInt32LE(0x80000000 + NAME_AND_TYPE, 4)
const bulk = new AsyncInitializer(async () => {
  const { default: koffi } = await import('koffi')
  const libc = koffi.load('/usr/lib/libSystem.B.dylib')
  const read = libc.func('getattrlistbulk', 'int', ['int', 'void *', 'void *', 'size_t', 'uint64_t'])
  return (fd: number, bytes: Buffer, size: number) =>
    new Promise<number>((resolve, reject) => {
      read.async(fd, attributes, bytes, size, 0, (error: unknown, count: number) => {
        // Koffi restores the worker's errno only for the duration of this callback.
        if (error || (count === -1 && koffi.errno() !== koffi.os.errno.ERANGE)) reject(new IncompleteDiscovery())
        else resolve(count)
      })
    })
})

export function darwinDirectoryEntries(bytes: Buffer, count: number): IconEntry[] {
  const entries: IconEntry[] = []
  // The length and attribute_set_t precede an attrreference_t and a vnode type.
  let offset = 0
  for (let i = 0; i < count; i++) {
    if (offset + 36 > bytes.length) throw new IncompleteDiscovery()
    const end = offset + bytes.readUInt32LE(offset)
    const flags = bytes.readUInt32LE(offset + 4)
    const reference = offset + 24
    const start = reference + bytes.readInt32LE(reference)
    const size = bytes.readUInt32LE(reference + 4)
    const type = bytes.readUInt32LE(reference + 8)
    if (
      (flags & NAME_AND_TYPE) !== NAME_AND_TYPE ||
      end > bytes.length ||
      start < offset + 36 ||
      size < 2 ||
      start + size > end ||
      bytes[start + size - 1] !== 0
    )
      throw new IncompleteDiscovery()
    const name = type === 1 || type === 2 ? bytes.toString('utf8', start, start + size - 1) : ''
    entries.push({ name, isDirectory: type === 2 })
    offset = end
  }
  return entries
}

async function readDarwin(fd: number, limit: number, signal: AbortSignal) {
  const read = await bulk.get()
  const bytes = Buffer.alloc(Math.max(MAX_RECORD, (limit + 1) * MIN_RECORD))
  const entries: IconEntry[] = []
  for (;;) {
    signal.throwIfAborted()
    // getattrlistbulk has a byte limit only. Leave space for at most one overflow record.
    let size = (limit - entries.length + 1) * MIN_RECORD
    let count = await read(fd, bytes, size)
    // A long name can exceed the last short batch. ERANGE leaves the directory offset unchanged.
    // Grow by at most one minimum record so only that next entry can fit.
    while (count === -1 && size < MAX_RECORD) {
      signal.throwIfAborted()
      const previous = size
      size = Math.min(size + MIN_RECORD, MAX_RECORD)
      count = await read(fd, bytes, size)
      if (count !== -1 && (count !== 1 || bytes.readUInt32LE(0) <= previous)) throw new IncompleteDiscovery()
    }
    if (count === 0) return entries
    if (count < 0) throw new IncompleteDiscovery()
    if (count + entries.length > limit) throw new DirectoryScanLimit()
    entries.push(...darwinDirectoryEntries(bytes.subarray(0, size), count))
  }
}

export async function readPosixDirectory(target: string, expected: BigIntStats, limit: number, signal: AbortSignal) {
  await using handle = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  signal.throwIfAborted()
  const actual = await handle.stat({ bigint: true })
  if (!actual.isDirectory() || workspaceFileIdentity(actual) !== workspaceFileIdentity(expected)) {
    throw new IncompleteDiscovery()
  }
  signal.throwIfAborted()
  if (isMac) return await readDarwin(handle.fd, limit, signal)
  if (!isLinux) throw new IncompleteDiscovery()
  // Node's Dir does not expose a descriptor. Enumerate the pinned inode via procfs, never reopen the original path.
  await using directory = await opendir(`/proc/${process.pid}/fd/${handle.fd}`, { bufferSize: limit + 1 })
  const entries: IconEntry[] = []
  for (;;) {
    signal.throwIfAborted()
    const entry = await directory.read()
    if (!entry) return entries
    if (entries.length >= limit) throw new DirectoryScanLimit()
    const name = entry.isFile() || entry.isDirectory() ? entry.name : ''
    entries.push({ name, isDirectory: entry.isDirectory() })
  }
}
