import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { expect, it, vi } from 'vitest'

import { createGit } from '../git'

const { execFileAsync } = vi.hoisted(() => ({ execFileAsync: vi.fn() }))

vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [promisify.custom]: execFileAsync }),
  spawn: vi.fn()
}))

it('reports missing macOS Command Line Tools on the first status query after cached Git disappears', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'vcs-git-status-'))
  const externalGit = path.join(directory, 'external-git')
  const findExecutable = vi.fn().mockResolvedValueOnce(externalGit).mockResolvedValue('/usr/bin/git')
  const runner = createGit({ shellEnv: async () => ({}), findExecutable }, 'darwin')

  try {
    await writeFile(externalGit, '')
    execFileAsync.mockResolvedValueOnce({ stdout: 'true\n' })
    await runner.run(['rev-parse', '--is-inside-work-tree'], { cwd: directory })

    await unlink(externalGit)
    execFileAsync
      .mockRejectedValueOnce(
        Object.assign(new Error('Git executable is missing'), {
          code: 'ENOENT',
          syscall: `spawn ${externalGit}`
        })
      )
      .mockRejectedValueOnce(new Error('Command Line Tools are missing'))

    await expect(runner.getEnvironmentStatus()).resolves.toEqual({
      installed: false,
      reason: 'macos_clt_missing',
      binaryPath: null,
      version: null
    })
    expect(execFileAsync.mock.calls.map(([file, args]) => [file, args])).toEqual([
      [externalGit, ['rev-parse', '--is-inside-work-tree']],
      [externalGit, ['--version']],
      ['/usr/bin/xcode-select', ['-p']]
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
