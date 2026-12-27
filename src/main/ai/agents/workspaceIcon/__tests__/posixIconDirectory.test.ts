import type { BigIntStats } from 'node:fs'

import { expect, it, vi } from 'vitest'

import { darwinDirectoryEntries, readPosixDirectory } from '../posixIconDirectory'
import { IncompleteDiscovery } from '../types'

const { opened, readBatch } = vi.hoisted(() => ({ opened: vi.fn(), readBatch: vi.fn() }))
vi.mock('node:fs/promises', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  open: opened
}))
vi.mock('@main/core/platform', () => ({ isLinux: false, isMac: true }))
vi.mock('koffi', () => ({ default: { load: () => ({ func: () => ({ async: readBatch }) }) } }))

const record = (type: number, name: string) => {
  const bytes = Buffer.alloc(56)
  bytes.writeUInt32LE(bytes.length)
  bytes.writeUInt32LE(0x80000009, 4)
  bytes.writeInt32LE(12, 24)
  bytes.writeUInt32LE(Buffer.byteLength(name) + 1, 28)
  bytes.writeUInt32LE(type, 32)
  bytes.write(name, 36)
  return bytes
}

it('keeps the checked descriptor open until the last Darwin directory batch', async () => {
  const stats = { dev: 1n, ino: 2n, birthtimeNs: 3n, isDirectory: () => true } as BigIntStats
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
