import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as fileUtils from '@main/utils/file'

import { copyDirectoryRecursive, deleteDirectoryRecursive, getDirectorySize } from '../fileOperations'

const DIR_SYMLINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

describe('fileOperations', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cherry-file-ops-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.promises.rm(tempRoot, { recursive: true, force: true })
  })

  it('copies directories, calculates size, and deletes directories recursively', async () => {
    const src = path.join(tempRoot, 'src')
    const nested = path.join(src, 'nested')
    const dest = path.join(tempRoot, 'dest')
    await fs.promises.mkdir(nested, { recursive: true })
    await fs.promises.writeFile(path.join(src, 'a.txt'), 'hello', 'utf-8')
    await fs.promises.writeFile(path.join(nested, 'b.txt'), 'world!', 'utf-8')

    await copyDirectoryRecursive(src, dest, { allowedBasePath: tempRoot })

    expect(await fs.promises.readFile(path.join(dest, 'a.txt'), 'utf-8')).toBe('hello')
    expect(await fs.promises.readFile(path.join(dest, 'nested', 'b.txt'), 'utf-8')).toBe('world!')
    expect(await getDirectorySize(dest, { allowedBasePath: tempRoot })).toBe(11)

    await deleteDirectoryRecursive(dest, { allowedBasePath: tempRoot })
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('rejects copying a directory into itself or into a descendant of itself', async () => {
    const src = path.join(tempRoot, 'src')
    await fs.promises.mkdir(src, { recursive: true })
    await fs.promises.writeFile(path.join(src, 'file.txt'), 'keep-me', 'utf-8')

    await expect(copyDirectoryRecursive(src, src)).rejects.toThrow(/itself|inside|descendant|same/i)
    expect(await fs.promises.readFile(path.join(src, 'file.txt'), 'utf-8')).toBe('keep-me')

    const nestedDest = path.join(src, 'nested-copy')
    await expect(copyDirectoryRecursive(src, nestedDest)).rejects.toThrow(/itself|inside|descendant|same/i)
    expect(fs.existsSync(nestedDest)).toBe(false)
  })

  it('blocks symlink escapes past allowedBasePath for copy, delete, and size', async () => {
    const allowedBase = path.join(tempRoot, 'allowed')
    const outside = path.join(tempRoot, 'outside')
    const src = path.join(allowedBase, 'src')
    const outsideVictim = path.join(outside, 'victim')
    const escapeLink = path.join(allowedBase, 'escape')

    await fs.promises.mkdir(src, { recursive: true })
    await fs.promises.writeFile(path.join(src, 'a.txt'), 'payload', 'utf-8')
    await fs.promises.mkdir(outsideVictim, { recursive: true })
    await fs.promises.writeFile(path.join(outsideVictim, 'secret.txt'), 'secret', 'utf-8')
    await fs.promises.symlink(outside, escapeLink, DIR_SYMLINK_TYPE)

    await expect(
      copyDirectoryRecursive(src, path.join(escapeLink, 'copied'), { allowedBasePath: allowedBase })
    ).rejects.toThrow(/outside allowed directory/i)
    expect(fs.existsSync(path.join(outside, 'copied'))).toBe(false)

    await expect(
      deleteDirectoryRecursive(path.join(escapeLink, 'victim'), { allowedBasePath: allowedBase })
    ).rejects.toThrow(/outside allowed directory/i)
    expect(fs.existsSync(path.join(outsideVictim, 'secret.txt'))).toBe(true)

    await expect(getDirectorySize(path.join(escapeLink, 'victim'), { allowedBasePath: allowedBase })).rejects.toThrow(
      /outside allowed directory/i
    )
    await expect(getDirectorySize(escapeLink)).rejects.toThrow(/not a directory/i)
  })

  it('keeps canonical siblings that differ only by case outside the allowed base', async () => {
    const allowedBasePath = path.join(tempRoot, 'Allowed')
    const sibling = path.join(tempRoot, 'allowed')
    await fs.promises.mkdir(sibling)
    // Simulate distinct real paths even when the test volume is case-insensitive.
    vi.spyOn(fileUtils, 'canonicalizePathForContainment').mockImplementation(async (target) => target)

    await expect(getDirectorySize(sibling, { allowedBasePath })).rejects.toThrow(/outside allowed directory/i)
  })

  it('refuses to follow a symlink at the destination path during copyDirectoryRecursive', async () => {
    const src = path.join(tempRoot, 'src')
    const outside = path.join(tempRoot, 'outside')
    const symlinkDest = path.join(tempRoot, 'dest-link')

    await fs.promises.mkdir(src, { recursive: true })
    await fs.promises.writeFile(path.join(src, 'a.txt'), 'payload', 'utf-8')
    await fs.promises.mkdir(outside, { recursive: true })
    await fs.promises.symlink(outside, symlinkDest, DIR_SYMLINK_TYPE)

    await expect(copyDirectoryRecursive(src, symlinkDest)).rejects.toThrow(/symlink|symbolic link|not a directory/i)
    expect(fs.existsSync(path.join(outside, 'a.txt'))).toBe(false)
  })

  it('skips vanished entries when measuring size but rejects incomplete copies', async () => {
    const dir = path.join(tempRoot, 'dir')
    const kept = path.join(dir, 'kept.txt')
    const vanished = path.join(dir, 'vanished.txt')
    await fs.promises.mkdir(dir, { recursive: true })
    await fs.promises.writeFile(kept, '12345', 'utf-8')
    await fs.promises.writeFile(vanished, '67890', 'utf-8')

    const originalLstat = fs.promises.lstat.bind(fs.promises)
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (targetPath, options) => {
      if (String(targetPath) === vanished) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      return originalLstat(targetPath, options)
    })

    await expect(getDirectorySize(dir)).resolves.toBe(5)
    await expect(copyDirectoryRecursive(dir, path.join(tempRoot, 'dest'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['copyFile', 'chmod'] as const)('rejects a copy when %s reports ENOENT', async (operation) => {
    const src = path.join(tempRoot, 'src')
    await fs.promises.mkdir(src)
    await fs.promises.writeFile(path.join(src, 'asset.txt'), 'payload')
    vi.spyOn(fs.promises, operation).mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    await expect(copyDirectoryRecursive(src, path.join(tempRoot, 'dest'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
