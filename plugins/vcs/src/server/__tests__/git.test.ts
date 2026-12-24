import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createGit, GitCommandError } from '../git'

// oxlint-disable-next-line native-platform/explicit-tags -- POSIX supports executable shell-script stand-ins for git.
describe.skipIf(process.platform === 'win32')('createGit timeout classification', () => {
  let root: string | undefined

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true })
    root = undefined
  })

  async function createSleepingGit() {
    root = await mkdtemp(path.join(tmpdir(), 'vcs-git-timeout-'))
    const executable = path.join(root, 'fake-git')
    await writeFile(executable, '#!/bin/sh\nexec sleep 30\n')
    await chmod(executable, 0o755)
    return createGit({
      shellEnv: async () => ({}),
      findExecutable: async (name) => (name === 'git' ? executable : null)
    })
  }

  it('marks GitCommandError as timedOut when run exceeds timeoutMs', async () => {
    const git = await createSleepingGit()
    const failure = await git.run(['status'], { cwd: root!, timeoutMs: 100 }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(GitCommandError)
    expect(failure).toMatchObject({ timedOut: true })
    expect((failure as GitCommandError).message).toBe('git status failed: timed out')
  })

  it('marks GitCommandError as timedOut when forEachNulRecord exceeds timeoutMs', async () => {
    const git = await createSleepingGit()
    const failure = await git.forEachNulRecord!(
      ['ls-files', '--stage', '-z'],
      { cwd: root!, timeoutMs: 100 },
      () => {}
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(GitCommandError)
    expect(failure).toMatchObject({ timedOut: true })
  })
})
