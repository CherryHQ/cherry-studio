import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { moveWorkspacePath } from '../agentWorkspaceStorage'

test.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'workspace storage preserves files when a move destination crosses a directory link',
  { tags: ['native/windows', 'native/macos'] },
  async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), 'cherry-workspace-links-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const root = join(directory, 'managed')
    const from = join(root, 'workspace')
    const outside = join(directory, 'outside')
    const redirect = join(root, 'redirect')
    await mkdir(from, { recursive: true })
    await mkdir(outside)
    await writeFile(join(from, 'work.txt'), 'workspace contents')
    await symlink(outside, redirect, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(moveWorkspacePath(root, from, join(redirect, 'workspace'))).rejects.toThrow('symbolic link')
    expect(await readFile(join(from, 'work.txt'), 'utf8')).toBe('workspace contents')
    expect(await readdir(outside)).toEqual([])

    const safeDestination = join(root, 'relocated')
    await moveWorkspacePath(root, from, safeDestination)
    expect(await readFile(join(safeDestination, 'work.txt'), 'utf8')).toBe('workspace contents')
  }
)
