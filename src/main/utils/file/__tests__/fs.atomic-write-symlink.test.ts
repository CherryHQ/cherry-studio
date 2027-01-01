import type * as FsPromises from 'node:fs/promises'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AbsoluteFilePath } from '@shared/types/file'

import { atomicWriteFile, atomicWriteIfUnchanged, PathStaleVersionError, prepareAtomicWrite, stat } from '../fs'

// Creating symlinks needs a privilege or Developer Mode on Windows.
const cannotCreateSymlinks = process.platform === 'win32'

const faults = vi.hoisted(() => ({
  beforeNextStat: undefined as (() => Promise<void>) | undefined,
  realpathError: undefined as NodeJS.ErrnoException | undefined
}))

// Every `node:fs/promises` export passes through to the real filesystem. A test arms a
// fault to act between two steps of a write that the real filesystem cannot pause.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const hook = faults.beforeNextStat
      faults.beforeNextStat = undefined
      await hook?.()
      return actual.stat(...args)
    },
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      if (faults.realpathError) throw faults.realpathError
      return actual.realpath(...args)
    }
  }
})

describe('atomic write through a final symlink', () => {
  let dir: string
  let link: AbsoluteFilePath
  let target: AbsoluteFilePath

  beforeEach(async () => {
    faults.beforeNextStat = undefined
    faults.realpathError = undefined
    dir = await mkdtemp(path.join(tmpdir(), 'cherry-atomic-symlink-'))
    link = path.join(dir, 'config.json') as AbsoluteFilePath
    target = path.join(dir, 'dotfiles', 'config.json') as AbsoluteFilePath
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function linkToExistingFile(content: string, mode?: number): Promise<void> {
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
    if (mode !== undefined) await chmod(target, mode)
    await symlink(target, link)
  }

  it('leaves a plain path untouched: a missing file is created and an existing one replaced', async () => {
    await atomicWriteFile(link, 'first')
    await atomicWriteFile(link, 'second')
    expect(await readFile(link, 'utf8')).toBe('second')
    expect(await readdir(dir)).toEqual(['config.json'])
  })

  it.skipIf(cannotCreateSymlinks)('replaces the linked file and keeps the link', async () => {
    await linkToExistingFile('dotfile content')
    await atomicWriteFile(link, 'cherry content')
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await readlink(link)).toBe(target)
    expect(await readFile(target, 'utf8')).toBe('cherry content')
    expect(await readFile(link, 'utf8')).toBe('cherry content')
    expect((await readdir(dir)).sort()).toEqual(['config.json', 'dotfiles'])
    expect(await readdir(path.dirname(target))).toEqual(['config.json'])
  })

  it.skipIf(cannotCreateSymlinks)("stages the tmp file in the linked file's directory", async () => {
    await linkToExistingFile('dotfile content')
    const prepared = await prepareAtomicWrite(link, 'cherry content')
    expect((await readdir(dir)).sort()).toEqual(['config.json', 'dotfiles'])
    const staged = (await readdir(path.dirname(target))).filter((name) => name !== 'config.json')
    expect(staged).toHaveLength(1)
    expect(staged[0]).toMatch(/^config\.json\.tmp-/)
    await prepared.abort()
    expect(await readdir(path.dirname(target))).toEqual(['config.json'])
  })

  it.skipIf(cannotCreateSymlinks)("inherits the linked file's mode, not the link's", async () => {
    await linkToExistingFile('dotfile content', 0o600)
    await atomicWriteFile(link, 'cherry content')
    expect((await lstat(target)).mode & 0o777).toBe(0o600)
    expect(await readFile(target, 'utf8')).toBe('cherry content')
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
  })

  it.skipIf(cannotCreateSymlinks)('atomicWriteIfUnchanged commits onto the file it validated', async () => {
    await linkToExistingFile('dotfile content')
    const expected = await stat(link)
    const version = await atomicWriteIfUnchanged(link, 'cherry content', {
      mtime: expected.modifiedAt,
      size: expected.size
    })
    expect(await stat(target)).toMatchObject({ modifiedAt: version.mtime, size: version.size })
    expect(await readFile(target, 'utf8')).toBe('cherry content')
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
  })

  it.skipIf(cannotCreateSymlinks)(
    'atomicWriteIfUnchanged rejects an external rewrite of the linked file and replaces nothing',
    async () => {
      await linkToExistingFile('dotfile content')
      const expected = await stat(link)
      await writeFile(target, 'external edit')
      const later = new Date(expected.modifiedAt * 1000 + 5000)
      await utimes(target, later, later)

      await expect(
        atomicWriteIfUnchanged(link, 'cherry content', { mtime: expected.modifiedAt, size: expected.size })
      ).rejects.toBeInstanceOf(PathStaleVersionError)

      expect(await readFile(target, 'utf8')).toBe('external edit')
      expect((await lstat(link)).isSymbolicLink()).toBe(true)
      expect(await readdir(path.dirname(target))).toEqual(['config.json'])
      expect((await readdir(dir)).sort()).toEqual(['config.json', 'dotfiles'])
    }
  )

  it.skipIf(cannotCreateSymlinks)(
    'atomicWriteIfUnchanged validates the resolved target, not the link, when the link is re-pointed before the check',
    async () => {
      await linkToExistingFile('dotfile content')
      const other = path.join(dir, 'other', 'config.json') as AbsoluteFilePath
      await mkdir(path.dirname(other), { recursive: true })
      await writeFile(other, 'dotfile content')
      const stamp = new Date('2026-12-19T12:00:00.500Z')
      await utimes(target, stamp, stamp)
      await utimes(other, stamp, stamp)
      const expected = await stat(link)
      const later = new Date('2026-12-19T12:05:00.500Z')
      faults.beforeNextStat = async () => {
        await rm(link)
        await symlink(other, link)
        await writeFile(target, 'external edit')
        await utimes(target, later, later)
      }

      await expect(
        atomicWriteIfUnchanged(link, 'cherry content', { mtime: expected.modifiedAt, size: expected.size })
      ).rejects.toBeInstanceOf(PathStaleVersionError)

      expect(await readFile(target, 'utf8')).toBe('external edit')
      expect(await readlink(link)).toBe(other)
      expect(await readFile(other, 'utf8')).toBe('dotfile content')
      expect(await readdir(path.dirname(target))).toEqual(['config.json'])
    }
  )

  it.skipIf(cannotCreateSymlinks)('creates the missing file a dangling link points to and keeps the link', async () => {
    await mkdir(path.dirname(target), { recursive: true })
    await symlink(target, link)
    await atomicWriteFile(link, 'cherry content')
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await readFile(target, 'utf8')).toBe('cherry content')
  })

  it('replaces a valid long filename without extending its basename past the limit', async () => {
    const file = path.join(dir, 'a'.repeat(216) + '.txt') as AbsoluteFilePath
    await writeFile(file, 'original')
    await atomicWriteFile(file, 'updated')
    expect(await readFile(file, 'utf8')).toBe('updated')
  })

  it.skipIf(cannotCreateSymlinks)('resolves a dangling link relative to its physical parent', async () => {
    const source = path.join(dir, 'dotfiles', 'src')
    await mkdir(source, { recursive: true })
    await writeFile(link, 'unrelated')
    await symlink(source, path.join(dir, 'src'))
    await symlink('../config.json', path.join(source, 'config.json'))
    await atomicWriteFile(path.join(dir, 'src', 'config.json') as AbsoluteFilePath, 'updated')
    expect(await readFile(target, 'utf8')).toBe('updated')
    expect(await readFile(link, 'utf8')).toBe('unrelated')
  })

  it.skipIf(cannotCreateSymlinks)('follows a relative dangling chain to its end', async () => {
    const second = path.join(dir, 'second.json') as AbsoluteFilePath
    await symlink('dotfiles/config.json', second)
    await symlink('second.json', link)
    await mkdir(path.dirname(target), { recursive: true })
    await atomicWriteFile(link, 'cherry content')
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect((await lstat(second)).isSymbolicLink()).toBe(true)
    expect(await readFile(target, 'utf8')).toBe('cherry content')
    expect(await readdir(path.dirname(target))).toEqual(['config.json'])
  })

  it.skipIf(cannotCreateSymlinks)(
    'rejects with ENOENT when a dangling link points into a missing directory',
    async () => {
      await symlink(target, link)
      await expect(atomicWriteFile(link, 'cherry content')).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await lstat(link)).isSymbolicLink()).toBe(true)
      expect(await readdir(dir)).toEqual(['config.json'])
    }
  )

  it.skipIf(cannotCreateSymlinks)('rejects with ELOOP on a self-referential link and keeps it', async () => {
    await symlink(link, link)
    await expect(atomicWriteFile(link, 'cherry content')).rejects.toMatchObject({ code: 'ELOOP' })
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await readdir(dir)).toEqual(['config.json'])
  })

  it.skipIf(cannotCreateSymlinks)(
    'rejects with ELOOP when a dangling chain turns into a loop while walked',
    async () => {
      const second = path.join(dir, 'second.json') as AbsoluteFilePath
      await symlink(second, link)
      await symlink(link, second)
      // The kernel already reports ELOOP for this chain; only a chain that becomes a loop
      // after realpath saw a missing file reaches the by-hand walk, so replay that answer.
      faults.realpathError = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })

      await expect(atomicWriteFile(link, 'cherry content')).rejects.toMatchObject({ code: 'ELOOP' })

      expect((await lstat(link)).isSymbolicLink()).toBe(true)
      expect((await lstat(second)).isSymbolicLink()).toBe(true)
      expect((await readdir(dir)).sort()).toEqual(['config.json', 'second.json'])
    }
  )
})
