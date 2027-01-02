import type { BigIntStats } from 'node:fs'

import { expect, it, vi } from 'vitest'

import { darwinDirectoryEntries, readPosixDirectory } from '../posixIconDirectory'
import { DirectoryScanLimit, IncompleteDiscovery } from '../types'

const { opened, readBatch, errno } = vi.hoisted(() => ({ opened: vi.fn(), readBatch: vi.fn(), errno: vi.fn() }))
vi.mock('node:fs/promises', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  open: opened
}))
vi.mock('@main/core/platform', () => ({ isLinux: false, isMac: true }))
vi.mock('koffi', () => ({
  default: { errno, os: { errno: { ERANGE: 34 } }, load: () => ({ func: () => ({ async: readBatch }) }) }
}))

const stats = { dev: 1n, ino: 2n, birthtimeNs: 3n, isDirectory: () => true } as BigIntStats

const record = (type: number, name: string) => {
  const bytes = Buffer.alloc(Math.ceil((36 + Buffer.byteLength(name) + 1) / 8) * 8)
  bytes.writeUInt32LE(bytes.length)
  bytes.writeUInt32LE(0x80000009, 4)
  bytes.writeInt32LE(12, 24)
  bytes.writeUInt32LE(Buffer.byteLength(name) + 1, 28)
  bytes.writeUInt32LE(type, 32)
  bytes.write(name, 36)
  return bytes
}

it('keeps the checked descriptor open until the last Darwin directory batch', async () => {
  const closed = vi.fn()
  const handle = { fd: 7, stat: async () => stats, [Symbol.asyncDispose]: closed }
  const signal = new AbortController().signal
  opened.mockResolvedValue(handle)
  await expect(readPosixDirectory('/project', { ...stats, ino: 9n }, 2, signal)).rejects.toThrow(IncompleteDiscovery)
  expect(closed).toHaveBeenCalledOnce()
  expect(readBatch).not.toHaveBeenCalled()
  closed.mockClear()
  const names = ['icon.png', 'logo.png']
  readBatch.mockImplementation((fd, _attrs, bytes, _size, _flags, done) => {
    setImmediate(() => {
      if (fd !== 7 || closed.mock.calls.length) return done(new Error('descriptor already closed'))
      const name = names.shift()
      if (name) record(1, name).copy(bytes)
      done(null, Number(Boolean(name)))
    })
  })
  expect(await readPosixDirectory('/project', stats, 2, signal)).toEqual([
    { name: 'icon.png', isDirectory: false },
    { name: 'logo.png', isDirectory: false }
  ])
  expect(closed).toHaveBeenCalledOnce()
  expect(readBatch).toHaveBeenCalledTimes(3)
})

it.each([2, 128])('bounds each Darwin batch by the remaining %i entries and one overflow probe', async (limit) => {
  opened.mockResolvedValue({ fd: 7, stat: async () => stats, [Symbol.asyncDispose]: vi.fn() })
  let consumed = 0
  readBatch.mockImplementation((_fd, _attrs, bytes, size, _flags, done) => {
    const batch = Math.min(80, Math.floor(size / 40))
    for (let i = 0; i < batch; i++) {
      record(1, 'x').copy(bytes, i * 40)
    }
    consumed += batch
    done(null, batch)
  })
  await expect(readPosixDirectory('/project', stats, limit, new AbortController().signal)).rejects.toBeInstanceOf(
    DirectoryScanLimit
  )
  expect(consumed).toBe(limit + 1)
})

it('reads a long final name and still stops at the first extra record', async () => {
  opened.mockResolvedValue({ fd: 7, stat: async () => stats, [Symbol.asyncDispose]: vi.fn() })
  errno.mockReturnValue(34)
  const name = 'x'.repeat(120)
  const records = [record(1, name)]
  readBatch.mockImplementation((_fd, _attrs, bytes, size, _flags, done) => {
    if (!records.length) return done(null, 0)
    if (records[0].length > size) return done(null, -1)
    let count = 0
    for (let offset = 0; records.length && offset + records[0].length <= size; count++) {
      offset += records.shift()!.copy(bytes, offset)
    }
    done(null, count)
  })
  const read = () => readPosixDirectory('/project', stats, 1, new AbortController().signal)
  expect(await read()).toEqual([{ name, isDirectory: false }])
  records.push(record(1, 'a'), record(1, name), record(1, 'b'))
  await expect(read()).rejects.toBeInstanceOf(DirectoryScanLimit)
  expect(records).toHaveLength(1)
})

it('does not retry a Darwin I/O error as a short buffer', async () => {
  opened.mockResolvedValue({ fd: 7, stat: async () => stats, [Symbol.asyncDispose]: vi.fn() })
  errno.mockReturnValue(5) // EIO
  readBatch.mockReset().mockImplementation((_fd, _attrs, _bytes, _size, _flags, done) => done(null, -1))
  await expect(readPosixDirectory('/project', stats, 1, new AbortController().signal)).rejects.toThrow(
    IncompleteDiscovery
  )
  expect(readBatch).toHaveBeenCalledOnce()
})

it('reads Darwin attribute groups and counts links without accepting their names', () => {
  const data = Buffer.concat([record(1, '图标.png'), record(2, 'src'), record(5, 'link')])
  expect(darwinDirectoryEntries(data, 3)).toEqual([
    { name: '图标.png', isDirectory: false },
    { name: 'src', isDirectory: true },
    { name: '', isDirectory: false }
  ])
  expect(() => darwinDirectoryEntries(data, 4)).toThrow(IncompleteDiscovery)
  for (const [offset, value] of [
    [0, 0],
    [4, 1],
    [24, 100],
    [28, 0]
  ]) {
    const corrupt = Buffer.from(data)
    corrupt.writeUInt32LE(value, offset)
    expect(() => darwinDirectoryEntries(corrupt, 3)).toThrow(IncompleteDiscovery)
  }
})
