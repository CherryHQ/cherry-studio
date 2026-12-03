import { describe, expect, it } from 'vitest'

import { createGitExecutableResolver } from '../index'

describe('createGitExecutableResolver', () => {
  it('blocks macOS /usr/bin/git when xcode-select -p reports CLT missing', async () => {
    const resolver = createGitExecutableResolver({
      platform: 'darwin',
      getShellEnv: async () => ({ PATH: '/usr/bin' }),
      findCommandInShellEnv: async () => '/usr/bin/git',
      realpath: async (filePath) => filePath,
      checkMacOsClt: async () => false
    })

    expect(await resolver.resolve()).toEqual({
      available: false,
      reason: 'macos_clt_missing'
    })
  })

  it('blocks symlinked git pointing to macOS /usr/bin/git when CLT is missing', async () => {
    const resolver = createGitExecutableResolver({
      platform: 'darwin',
      getShellEnv: async () => ({ PATH: '/custom/bin' }),
      findCommandInShellEnv: async () => '/custom/bin/git',
      realpath: async () => '/usr/bin/git',
      checkMacOsClt: async () => false
    })

    expect(await resolver.resolve()).toEqual({
      available: false,
      reason: 'macos_clt_missing'
    })
  })

  it('allows macOS /usr/bin/git once xcode-select -p succeeds without caching negative failures', async () => {
    let cltInstalled = false
    const resolver = createGitExecutableResolver({
      platform: 'darwin',
      getShellEnv: async () => ({ PATH: '/usr/bin' }),
      findCommandInShellEnv: async () => '/usr/bin/git',
      realpath: async (filePath) => filePath,
      checkMacOsClt: async () => cltInstalled
    })

    expect(await resolver.resolve()).toEqual({ available: false, reason: 'macos_clt_missing' })

    cltInstalled = true
    expect(await resolver.resolve()).toEqual({
      available: true,
      executablePath: '/usr/bin/git',
      source: 'shell'
    })
  })

  it('accepts Homebrew git on macOS without requiring xcode-select', async () => {
    let cltChecked = false
    const resolver = createGitExecutableResolver({
      platform: 'darwin',
      getShellEnv: async () => ({ PATH: '/opt/homebrew/bin' }),
      findCommandInShellEnv: async () => '/opt/homebrew/bin/git',
      realpath: async (filePath) => filePath,
      checkMacOsClt: async () => {
        cltChecked = true
        return false
      }
    })

    expect(await resolver.resolve()).toEqual({
      available: true,
      executablePath: '/opt/homebrew/bin/git',
      source: 'shell'
    })
    expect(cltChecked).toBe(false)
  })

  it('falls back through shell -> common Windows root -> bundled MinGit on win32', async () => {
    let shellCandidate: string | null = null
    let commonCandidate: string | null = 'C:\\Program Files\\Git\\cmd\\git.exe'
    let bundledCandidate: string | null = 'C:\\App\\resources\\binaries\\win32-x64\\git\\cmd\\git.exe'

    const resolver = createGitExecutableResolver({
      platform: 'win32',
      getShellEnv: async () => ({ PATH: '' }),
      findCommandInShellEnv: async () => shellCandidate,
      findExecutable: () => commonCandidate,
      getBundledGitPath: () => bundledCandidate
    })

    expect(await resolver.resolve()).toEqual({
      available: true,
      executablePath: 'C:\\Program Files\\Git\\cmd\\git.exe',
      source: 'windows_common'
    })

    resolver.reset()
    commonCandidate = null
    expect(await resolver.resolve()).toEqual({
      available: true,
      executablePath: 'C:\\App\\resources\\binaries\\win32-x64\\git\\cmd\\git.exe',
      source: 'bundled'
    })

    resolver.reset()
    bundledCandidate = null
    expect(await resolver.resolve()).toEqual({
      available: false,
      reason: 'not_found'
    })

    shellCandidate = 'C:\\Scoop\\shims\\git.exe'
    expect(await resolver.resolve()).toEqual({
      available: true,
      executablePath: 'C:\\Scoop\\shims\\git.exe',
      source: 'shell'
    })
  })
})
