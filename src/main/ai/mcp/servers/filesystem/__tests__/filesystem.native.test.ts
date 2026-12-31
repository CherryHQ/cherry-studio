import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { callBuiltinTool, toolText } from '../../__tests__/builtinMcpClient'
import { createFileSystemServer } from '../server'

const roots: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const tempRoot = path.join(process.cwd(), '.context', 'vitest-temp')
  await fs.mkdir(tempRoot, { recursive: true })
  const root = await fs.mkdtemp(path.join(tempRoot, prefix))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

describe.runIf(process.platform === 'darwin')('Filesystem MCP Finder tags', { tags: ['native/macos'] }, () => {
  it.each([false, true])('keeps Finder tags when editing a file (symlink=%s)', async (symlink) => {
    const root = await createTempDir('edit-finder-tags-')
    const target = path.join(root, 'tagged.md')
    await fs.writeFile(target, 'status=before\n', { mode: 0o640 })
    const attribute = 'com.apple.metadata:_kMDItemUserTags'
    const tags =
      '62706c6973743030a1015a51412d33313237300a36080a0000000000000101000000000000000200000000000000000000000000000015'
    execFileSync('/usr/bin/xattr', ['-wx', attribute, tags, target])
    const locator = symlink ? path.join(root, 'linked.md') : target
    if (symlink) await fs.symlink(target, locator)
    const originalMode = (await fs.stat(target)).mode & 0o777

    const result = await callBuiltinTool(() => createFileSystemServer(root), 'edit', {
      file_path: locator,
      old_string: 'before',
      new_string: 'after'
    })
    expect(result.isError).not.toBe(true)
    expect(toolText(result)).toContain('Edited:')

    expect(await fs.readFile(target, 'utf8')).toBe('status=after\n')
    expect(execFileSync('/usr/bin/xattr', ['-px', attribute, target]).toString().replace(/\s/g, '').toLowerCase()).toBe(
      tags
    )
    expect((await fs.stat(target)).mode & 0o777).toBe(originalMode)
    if (symlink) expect((await fs.lstat(locator)).isSymbolicLink()).toBe(true)
    expect((await fs.readdir(root)).sort()).toEqual(symlink ? ['linked.md', 'tagged.md'] : ['tagged.md'])
  })

  it('keeps the original tagged file if its metadata cannot be copied', async () => {
    const root = await createTempDir('edit-finder-tags-readonly-')
    const target = path.join(root, 'readonly.md')
    const attribute = 'com.apple.metadata:_kMDItemUserTags'
    await fs.writeFile(target, 'status=before\n')
    execFileSync('/usr/bin/xattr', ['-w', attribute, 'QA-31270', target])
    await fs.chmod(target, 0o400)
    expect(await fs.readFile(target, 'utf8')).toBe('status=before\n')

    const result = await callBuiltinTool(() => createFileSystemServer(root), 'edit', {
      file_path: target,
      old_string: 'before',
      new_string: 'after'
    })

    expect(result.isError).toBe(true)
    expect(toolText(result)).toContain('Permission denied')
    expect(await fs.readFile(target, 'utf8')).toBe('status=before\n')
    expect(execFileSync('/usr/bin/xattr', ['-px', attribute, target]).toString().replace(/\s/g, '').toLowerCase()).toBe(
      Buffer.from('QA-31270').toString('hex')
    )
    expect((await fs.stat(target)).mode & 0o777).toBe(0o400)
    expect(await fs.readdir(root)).toEqual(['readonly.md'])
  })
})
