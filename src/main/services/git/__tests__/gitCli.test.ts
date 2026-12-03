import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createGitCli, createGitExecutableResolver, GitCommandError, gitCli, type GitExecFileOptions } from '../index'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cherry-git-cli-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('gitCli', () => {
  it('throws unavailable without spawning when macOS CLT is missing', async () => {
    let spawned = false
    const cli = createGitCli({
      platform: 'darwin',
      resolver: createGitExecutableResolver({
        platform: 'darwin',
        getShellEnv: async () => ({ PATH: '/usr/bin' }),
        findCommandInShellEnv: async () => '/usr/bin/git',
        realpath: async (p) => p,
        checkMacOsClt: async () => false
      }),
      execFile: async () => {
        spawned = true
        return { stdout: '', stderr: '' }
      }
    })

    await expect(cli.exec(['status'], { cwd: '/tmp' })).rejects.toMatchObject({
      name: 'GitCommandError',
      code: 'unavailable',
      unavailableReason: 'macos_clt_missing'
    })
    expect(spawned).toBe(false)
  })

  it('injects non-interactive env defaults and Windows core.longpaths=true', async () => {
    let capturedArgs: readonly string[] = []
    let capturedOptions: GitExecFileOptions | undefined

    const cli = createGitCli({
      platform: 'win32',
      resolver: createGitExecutableResolver({
        platform: 'win32',
        getShellEnv: async () => ({ PATH: 'C:\\Git\\cmd', CUSTOM_VAR: 'keep' }),
        findCommandInShellEnv: async () => 'C:\\Git\\cmd\\git.exe'
      }),
      getShellEnv: async () => ({ PATH: 'C:\\Git\\cmd', CUSTOM_VAR: 'keep' }),
      execFile: async (_file, args, options) => {
        capturedArgs = args
        capturedOptions = options
        return { stdout: 'ok\n', stderr: '' }
      }
    })

    const result = await cli.exec(['status', '--porcelain=v2'], { cwd: 'C:\\repo' })
    expect(result).toEqual({ stdout: 'ok\n', stderr: '', exitCode: 0 })
    expect(capturedArgs).toEqual(['-c', 'core.longpaths=true', 'status', '--porcelain=v2'])
    expect(capturedOptions?.env.GIT_TERMINAL_PROMPT).toBe('0')
    expect(capturedOptions?.env.GIT_OPTIONAL_LOCKS).toBe('0')
    expect(capturedOptions?.env.LC_ALL).toBe('C')
    expect(capturedOptions?.env.CUSTOM_VAR).toBe('keep')
    expect(capturedOptions?.windowsHide).toBe(true)

    await cli.exec(['commit', '-m', 'test'], { cwd: 'C:\\repo', optionalLocksDisabled: false })
    expect(capturedOptions?.env.GIT_OPTIONAL_LOCKS).toBeUndefined()
  })

  it('classifies timeouts and spawn failures into GitCommandError', async () => {
    const timeoutCli = createGitCli({
      platform: 'linux',
      resolver: createGitExecutableResolver({
        platform: 'linux',
        getShellEnv: async () => ({ PATH: '/usr/bin' }),
        findCommandInShellEnv: async () => '/usr/bin/git'
      }),
      getShellEnv: async () => ({ PATH: '/usr/bin' }),
      execFile: async () => {
        const err = Object.assign(new Error('Command timed out'), { killed: true, signal: 'SIGTERM' })
        throw err
      }
    })

    await expect(timeoutCli.exec(['fetch'], { cwd: '/tmp' })).rejects.toMatchObject({
      code: 'timeout'
    })

    const spawnErrorCli = createGitCli({
      platform: 'linux',
      resolver: createGitExecutableResolver({
        platform: 'linux',
        getShellEnv: async () => ({ PATH: '/usr/bin' }),
        findCommandInShellEnv: async () => '/usr/bin/git'
      }),
      getShellEnv: async () => ({ PATH: '/usr/bin' }),
      execFile: async () => {
        const err = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
        throw err
      }
    })

    await expect(spawnErrorCli.exec(['status'], { cwd: '/tmp' })).rejects.toMatchObject({
      code: 'spawn_error'
    })
  })

  it('runs real git commands, surfaces non-zero exits, and honors AbortSignal', async () => {
    const availability = await gitCli.isAvailable()
    if (!availability.available) {
      return
    }

    const repoDir = await createTempDir()
    await gitCli.exec(['init'], { cwd: repoDir })
    const top = await gitCli.exec(['rev-parse', '--show-toplevel'], { cwd: repoDir })
    expect(await realpath(top.stdout.trim())).toBe(await realpath(repoDir))

    let caught: unknown
    try {
      await gitCli.exec(['rev-parse', '--verify', 'refs/heads/does-not-exist'], { cwd: repoDir })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(GitCommandError)
    const gitErr = caught as GitCommandError
    expect(gitErr.code).toBe('non_zero_exit')
    expect(typeof gitErr.exitCode).toBe('number')
    expect(gitErr.exitCode).toBeGreaterThan(0)

    const controller = new AbortController()
    controller.abort()
    await expect(gitCli.exec(['status'], { cwd: repoDir, signal: controller.signal })).rejects.toMatchObject({
      code: 'aborted'
    })
  })
})
