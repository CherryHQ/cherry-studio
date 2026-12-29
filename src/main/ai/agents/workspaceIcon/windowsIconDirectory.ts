import type { BigIntStats } from 'node:fs'
import { promisify } from 'node:util'

import { AsyncInitializer } from '@shared/utils/async'
import { KB } from '@shared/utils/constants'

import { DirectoryScanLimit, ICON_LIMITS, type IconEntry, IncompleteDiscovery } from './types'
import { isOnlineWindowsEntry } from './WorkspaceIconVolumeService'

const DIRECTORY = 0x10
const DEVICE = 0x40
const NO_MORE_FILES = 0x80000006
const FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n
const MIN_RECORD = 72 // 64-byte header plus one UTF-16 code unit, aligned to 8.
const MAX_RECORD = 576 // 255 UTF-16 code units.

const windowsApi = new AsyncInitializer(async () => {
  const { default: koffi } = await import('koffi')
  const nt = koffi.load('ntdll.dll')
  const kernel = koffi.load('kernel32.dll')
  const ptr = 'void *'
  const unicode = koffi.struct({ Length: 'ushort', MaximumLength: 'ushort', Buffer: 'str16' })
  const attributes = koffi.struct({
    Length: 'uint',
    RootDirectory: ptr,
    ObjectName: koffi.pointer(unicode),
    Attributes: 'uint',
    SecurityDescriptor: ptr,
    SecurityQualityOfService: ptr
  })
  const status = koffi.out(koffi.pointer(koffi.struct({ Status: 'uintptr_t', Information: 'uintptr_t' })))
  const openArgs = [koffi.out('void **'), 'uint', koffi.pointer(attributes), status, 'uint', 'uint']
  const queryArgs = [ptr, ptr, ptr, ptr, status, ptr, 'uint', 'uint', 'uchar', ptr, 'uchar']
  return {
    size: koffi.sizeof(attributes),
    open: promisify(nt.func('__stdcall', 'NtOpenFile', 'uint', openArgs).async),
    info: promisify(kernel.func('__stdcall', 'GetFileInformationByHandleEx', 'int', [ptr, 'uint', ptr, 'uint']).async),
    query: promisify(nt.func('__stdcall', 'NtQueryDirectoryFile', 'uint', queryArgs).async),
    close: promisify(kernel.func('__stdcall', 'CloseHandle', 'int', [ptr]).async)
  }
})

function appendBatch(batch: Buffer, entries: IconEntry[], limit: number) {
  // FILE_DIRECTORY_INFORMATION has a 64-byte header. Names are counted UTF-16, records aligned to 8 bytes.
  for (let offset = 0; ;) {
    if (offset + 64 > batch.length) throw new IncompleteDiscovery()
    const next = batch.readUInt32LE(offset)
    const flags = batch.readUInt32LE(offset + 56)
    const length = batch.readUInt32LE(offset + 60)
    const end = offset + 64 + length
    if (!length || length % 2 || end > batch.length) throw new IncompleteDiscovery()
    const name = batch.toString('utf16le', offset + 64, end)
    if (name !== '.' && name !== '..') {
      if (entries.length >= limit) throw new DirectoryScanLimit()
      const supported = flags !== 0 && !(flags & DEVICE) && isOnlineWindowsEntry(flags)
      entries.push(supported ? { name, isDirectory: Boolean(flags & DIRECTORY) } : { name: '', isDirectory: false })
    }
    if (!next) {
      if (batch.length - end >= 8) throw new IncompleteDiscovery()
      return
    }
    if (next % 8 || offset + next < end) throw new IncompleteDiscovery()
    offset += next
  }
}

export async function readWindowsDirectory(
  target: string,
  expected: BigIntStats,
  limit: number,
  signal: AbortSignal
): Promise<IconEntry[]> {
  const name = '\\??\\' + target
  const length = name.length * 2
  if (
    !/^[a-z]:\\/i.test(target) ||
    target.includes('\0') ||
    length > 0xffff ||
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > ICON_LIMITS.entriesPerDirectory
  )
    throw new IncompleteDiscovery()

  signal.throwIfAborted()
  const api = await windowsApi.get()
  const attrs = {
    Length: api.size,
    ObjectName: { Length: length, MaximumLength: length, Buffer: name },
    Attributes: 0x1040 // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE also rejects junctions in ancestor components.
  }
  const output: (bigint | null)[] = [null]
  signal.throwIfAborted()
  // Request LIST_DIRECTORY, READ_ATTRIBUTES and SYNCHRONIZE. Synchronous directory I/O runs on Koffi workers.
  const result = await api.open(output, 0x100081, attrs, {}, 7, 0x21)
  const handle = output[0]
  if (result !== 0 || !handle) throw new IncompleteDiscovery()
  const entries: IconEntry[] = []
  let closed: unknown
  try {
    const id = Buffer.alloc(24)
    const basic = Buffer.alloc(40)
    signal.throwIfAborted()
    // FileIdInfo. libuv exposes only the low DWORD of the volume serial and a 64-bit file ID.
    if (
      !(await api.info(handle, 18, id, id.length)) ||
      BigInt(id.readUInt32LE(0)) !== expected.dev ||
      id.readBigUInt64LE(8) !== expected.ino ||
      id.readBigUInt64LE(16) !== 0n
    )
      throw new IncompleteDiscovery()
    signal.throwIfAborted()
    if (!(await api.info(handle, 0, basic, basic.length))) throw new IncompleteDiscovery()
    const flags = basic.readUInt32LE(32)
    const birthtimeNs = (basic.readBigInt64LE(0) - FILETIME_UNIX_EPOCH) * 100n
    if (!(flags & DIRECTORY) || !isOnlineWindowsEntry(flags) || birthtimeNs !== expected.birthtimeNs)
      throw new IncompleteDiscovery()

    const batch = Buffer.alloc(8 * KB)
    for (let reads = 0; ; reads++) {
      // Each successful query must advance by at least one entry, including at most two dot entries.
      if (reads > limit + 2) throw new IncompleteDiscovery()
      signal.throwIfAborted()
      const io = { Information: 0 }
      // At most one overflow entry. A single-entry request leaves room for a long name near the limit.
      const bytes = Math.min(batch.length, (limit - entries.length + 1) * MIN_RECORD)
      const single = bytes < MAX_RECORD
      const size = single ? MAX_RECORD : bytes
      const status = await api.query(handle, null, null, null, io, batch, size, 1, Number(single), null, 0)
      if (status === NO_MORE_FILES && io.Information === 0) break
      if (status !== 0 || io.Information <= 0 || io.Information > size) throw new IncompleteDiscovery()
      appendBatch(batch.subarray(0, io.Information), entries, limit)
    }
  } finally {
    closed = await api.close(handle)
  }
  if (!closed) throw new IncompleteDiscovery()
  signal.throwIfAborted()
  return entries
}
