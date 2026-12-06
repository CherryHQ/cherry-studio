import fs from 'fs/promises'
import path from 'path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { handleDeleteTool, handleReadTool } from '../tools'
import { MAX_READ_FILE_BYTES } from '../types'

let fixture: string
let firstRoot: string
let secondRoot: string
let roots: string[]

beforeEach(async () => {
  const tempRoot = path.join(process.cwd(), '.context', 'vitest-temp')
  await fs.mkdir(tempRoot, { recursive: true })
  fixture = await fs.mkdtemp(path.join(tempRoot, 'read-delete-roots-'))
  firstRoot = path.join(fixture, 'first')
  secondRoot = path.join(fixture, 'second')
  roots = [firstRoot, secondRoot]
  await Promise.all(roots.map((root) => fs.mkdir(root)))
})

afterEach(async () => {
  await fs.rm(fixture, { recursive: true, force: true })
})

describe('filesystem read and delete configured roots', () => {
  it('reads relative paths from the first root and absolute paths from the second root', async () => {
    await fs.writeFile(path.join(firstRoot, 'note.txt'), 'first\nsecond\nthird')
    await fs.writeFile(path.join(secondRoot, 'note.txt'), 'secondary')

    expect(await handleReadTool({ file_path: 'note.txt', offset: 2, limit: 1 }, roots)).toEqual({
      content: [
        { type: 'text', text: 'File: note.txt\nLines 2 to 2 of 3\n\n     2\tsecond\n\n(1 more lines not shown)' }
      ]
    })
    expect(await handleReadTool({ file_path: path.join(secondRoot, 'note.txt') }, roots)).toEqual({
      content: [{ type: 'text', text: 'File: note.txt\n\n     1\tsecondary' }]
    })
  })

  it('retains the read size cap for absolute requests in the second root', async () => {
    const target = path.join(secondRoot, 'large.txt')
    await fs.writeFile(target, 'first line\n')
    await fs.truncate(target, MAX_READ_FILE_BYTES + 1)

    await expect(handleReadTool({ file_path: target, limit: 1 }, roots)).rejects.toThrow('read limit')
  })

  it('rejects absolute reads and deletes in an unconfigured directory without changing its file', async () => {
    const outside = path.join(fixture, 'unconfigured')
    await fs.mkdir(outside)
    const target = path.join(outside, 'note.txt')
    await fs.writeFile(target, 'preserved')

    await expect(handleReadTool({ file_path: target }, roots)).rejects.toThrow('outside the configured workspace root')
    await expect(handleDeleteTool({ path: target }, roots)).rejects.toThrow('outside the configured workspace root')
    await expect(fs.readFile(target, 'utf-8')).resolves.toBe('preserved')
  })

  it('deletes relative files from the first root and absolute files from the second root', async () => {
    await fs.writeFile(path.join(firstRoot, 'note.txt'), 'first')
    const secondary = path.join(secondRoot, 'note.txt')
    await fs.writeFile(secondary, 'second')

    expect(await handleDeleteTool({ path: 'note.txt' }, roots)).toEqual({
      content: [{ type: 'text', text: 'File deleted: note.txt' }]
    })
    await expect(fs.stat(path.join(firstRoot, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(secondary, 'utf-8')).resolves.toBe('second')
    expect(await handleDeleteTool({ path: secondary }, roots)).toEqual({
      content: [{ type: 'text', text: 'File deleted: note.txt' }]
    })
    await expect(fs.stat(secondary)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('requires explicit recursive deletion for a non-empty directory in the second root', async () => {
    const directory = path.join(secondRoot, 'notes')
    await fs.mkdir(directory)
    await fs.writeFile(path.join(directory, 'keep.txt'), 'keep')

    await expect(handleDeleteTool({ path: directory }, roots)).rejects.toThrow('Use recursive=true')
    await expect(fs.readFile(path.join(directory, 'keep.txt'), 'utf-8')).resolves.toBe('keep')
    expect(await handleDeleteTool({ path: directory, recursive: true }, roots)).toEqual({
      content: [{ type: 'text', text: 'Directory deleted (recursive): notes' }]
    })
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['single', 'relative', 'secondary'] as const)(
    'removes only an ordinary in-root directory link for a %s root request',
    async (request) => {
      const root = request === 'secondary' ? secondRoot : firstRoot
      const directory = path.join(root, 'notes')
      const link = path.join(root, 'alias')
      await fs.mkdir(directory)
      await fs.writeFile(path.join(directory, 'keep.txt'), 'keep')
      await fs.symlink(directory, link, process.platform === 'win32' ? 'junction' : 'dir')

      expect(
        await handleDeleteTool(
          { path: request === 'secondary' ? link : 'alias', recursive: true },
          request === 'single' ? root : roots
        )
      ).toEqual({ content: [{ type: 'text', text: 'Symlink deleted: alias' }] })
      await expect(fs.lstat(link)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(path.join(directory, 'keep.txt'), 'utf-8')).resolves.toBe('keep')
    }
  )
})
