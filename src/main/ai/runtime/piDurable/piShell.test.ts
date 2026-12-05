import type { ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type * as NodePath from 'node:path'
import { PassThrough } from 'node:stream'

import { createPowerShellToolDefinition } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as CommandResolverModule from '@main/utils/commandResolver'
import { findWindowsPosixShell } from '@main/utils/commandResolver'
import * as windowsPowerShell from '@main/utils/windowsPowerShell'

import {
  buildPiLoginPathPrefix,
  createPiPowerShellOperations,
  mergePiShellExecutionEnv,
  resolvePiShellPath
} from './piShell'

vi.mock('@main/core/platform', () => ({ isWin: true, isMac: false, isLinux: false, isDev: false, isPortable: false }))
vi.mock('@main/utils/commandResolver', async () => {
  const actual = await vi.importActual<typeof CommandResolverModule>('@main/utils/commandResolver')
  return { ...actual, findWindowsPosixShell: vi.fn() }
})
vi.mock('path', async () => {
  const { win32 } = await vi.importActual<typeof NodePath>('node:path')
  return { ...win32, default: win32 }
})

describe('Pi Windows shell environment', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    const original = vi.mocked(application.getPath).getMockImplementation()
    if (!original) throw new Error('The unified application mock must provide paths')
    vi.spyOn(application, 'getPath').mockImplementation((key, ...args) => {
      if (key === 'feature.binary.data') return 'C:\\Cherry\\binary'
      if (key === 'cherry.bin') return 'C:\\Cherry\\bin'
      return original(key, ...args)
    })
  })

  it('preserves PowerShell environment variables and combines Windows PATH casings', () => {
    const base = {
      Path: 'C:\\Program Files\\PowerShell\\7;C:\\Windows\\System32',
      PATH: 'c:\\windows\\system32;C:\\Tools',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PSModulePath: 'C:\\Program Files\\PowerShell\\Modules;C:\\User\\Modules',
      UNUSED: undefined
    }
    const env = mergePiShellExecutionEnv(base)
    expect(env).toMatchObject({ SystemRoot: base.SystemRoot, ComSpec: base.ComSpec, PSModulePath: base.PSModulePath })
    expect(Object.keys(env).filter((key) => key.toLowerCase() === 'path')).toEqual(['Path'])
    expect(env.Path.split(';')).toEqual([
      'C:\\Cherry\\binary\\shims',
      'C:\\Cherry\\bin',
      'C:\\Program Files\\PowerShell\\7',
      'C:\\Windows\\System32',
      'C:\\Tools'
    ])
    expect(env).not.toHaveProperty('UNUSED')
    expect(buildPiLoginPathPrefix('C:\\Tools', 'win32')).toBeUndefined()
  })

  it('preserves a caller-owned mise environment for PowerShell', () => {
    const env = mergePiShellExecutionEnv({
      Path: 'C:\\User\\mise\\shims;C:\\Cherry\\binary\\shims;C:\\Windows',
      MISE_DATA_DIR: 'C:\\User\\mise',
      MISE_SHELL: 'pwsh',
      PSModulePath: 'C:\\User\\Modules'
    })
    expect(env.Path.split(';')).toEqual(['C:\\User\\mise\\shims', 'C:\\Windows', 'C:\\Cherry\\bin'])
    expect(env).toMatchObject({
      MISE_DATA_DIR: 'C:\\User\\mise',
      MISE_SHELL: 'pwsh',
      PSModulePath: 'C:\\User\\Modules'
    })
  })

  it('places managed PowerShell ahead of WindowsApps in both Cherry-managed and caller-owned mise envs', () => {
    const managedPwshDir = 'C:\\Cherry\\toolchain\\powershell\\7.5.13\\x64'
    const spy = vi.spyOn(windowsPowerShell, 'getManagedPowerShellDirs').mockReturnValue([managedPwshDir])
    try {
      const cherryOwned = mergePiShellExecutionEnv({
        Path: 'C:\\User\\Pwsh;C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools'
      })
      expect(cherryOwned.Path.split(';')).toEqual([
        'C:\\Cherry\\binary\\shims',
        'C:\\Cherry\\bin',
        'C:\\User\\Pwsh',
        managedPwshDir,
        'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps',
        'C:\\Tools'
      ])

      const callerOwned = mergePiShellExecutionEnv({
        Path: 'C:\\User\\mise\\shims;C:\\Cherry\\binary\\shims;C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps',
        MISE_DATA_DIR: 'C:\\User\\mise'
      })
      expect(callerOwned.Path.split(';')).toEqual([
        'C:\\User\\mise\\shims',
        managedPwshDir,
        'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps',
        'C:\\Cherry\\bin'
      ])
    } finally {
      spy.mockRestore()
    }
  })

  it.each([
    {
      name: 'user-installed pwsh.exe ahead of WindowsApps (including custom WindowsApps folder)',
      baseEnv: {
        Path: 'C:\\Tools\\WindowsApps;C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        SystemRoot: 'C:\\Windows'
      },
      managedDirs: ['C:\\Cherry\\toolchain\\powershell\\7.5.13\\x64'],
      files: [
        'C:\\Tools\\WindowsApps\\pwsh.exe',
        'C:\\Cherry\\toolchain\\powershell\\7.5.13\\x64\\pwsh.exe',
        'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      ],
      expectedShell: 'C:\\Tools\\WindowsApps\\pwsh.exe',
      expectLegacyExitSuffix: false
    },
    {
      name: 'managed pwsh.exe ahead of Store stub and legacy powershell.exe',
      baseEnv: {
        Path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        SystemRoot: 'C:\\Windows'
      },
      managedDirs: ['C:\\Cherry\\toolchain\\powershell\\7.5.13\\x64'],
      files: [
        'C:\\Cherry\\toolchain\\powershell\\7.5.13\\x64\\pwsh.exe',
        'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      ],
      expectedShell: 'C:\\Cherry\\toolchain\\powershell\\7.5.13\\x64\\pwsh.exe',
      expectLegacyExitSuffix: false
    },
    {
      name: 'ProgramFiles PowerShell 7 when PATH has only Store stub',
      baseEnv: {
        Path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        ProgramFiles: 'C:\\Program Files',
        SystemRoot: 'C:\\Windows'
      },
      managedDirs: [],
      files: [
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      ],
      expectedShell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      expectLegacyExitSuffix: false
    },
    {
      name: 'offline powershell.exe fallback when only Store stub exists',
      baseEnv: {
        Path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps',
        SystemRoot: 'C:\\Windows'
      },
      managedDirs: [],
      files: [
        'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      ],
      expectedShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      expectLegacyExitSuffix: true
    }
  ])(
    'launches $name in Pi powershell tool from effective child PATH regardless of host PATH',
    async ({ baseEnv, managedDirs, files, expectedShell, expectLegacyExitSuffix }) => {
      const normalized = new Set(files.map((file) => file.toLowerCase()))
      const spawnSpy = vi.fn((shell: string, args: readonly string[], opts: unknown) => {
        void shell
        void args
        void opts
        const child = new EventEmitter() as ChildProcess & {
          stdout: PassThrough
          stderr: PassThrough
        }
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        queueMicrotask(() => {
          child.stdout.end('ok\n')
          child.stderr.end()
          child.emit('exit', 0)
          child.emit('close', 0)
        })
        return child
      })

      vi.spyOn(windowsPowerShell, 'getManagedPowerShellDirs').mockReturnValue(managedDirs)
      const tool = createPowerShellToolDefinition('C:\\Workspace', {
        operations: createPiPowerShellOperations({
          resolveExecutable: (childEnv) =>
            windowsPowerShell.resolveWindowsPowerShellExecutable({
              env: childEnv,
              platform: 'win32',
              existsSync: (candidate) => normalized.has(candidate.toLowerCase()),
              isFile: (candidate) => normalized.has(candidate.toLowerCase())
            }),
          spawn: spawnSpy as unknown as typeof nodeSpawn,
          access: async () => undefined
        }),
        spawnHook: (context) => ({ ...context, env: mergePiShellExecutionEnv(baseEnv) })
      })

      await tool.execute('call-1', { command: 'Write-Output "ok"' }, undefined, undefined, undefined as never)

      expect(spawnSpy).toHaveBeenCalledTimes(1)
      const [launchedShell, launchedArgs, launchOptions] = spawnSpy.mock.calls[0]
      expect(launchedShell).toBe(expectedShell)
      expect(launchedArgs.slice(0, -1)).toEqual([
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command'
      ])
      if (expectLegacyExitSuffix) {
        expect(launchedArgs.at(-1)).toContain('NativeCommandError*')
      } else {
        expect(launchedArgs.at(-1)).not.toContain('NativeCommandError*')
      }
      expect((launchOptions as { env: Record<string, string> }).env).toEqual(mergePiShellExecutionEnv(baseEnv))
    }
  )

  it('resolves POSIX shell fallback (including MinGit sh.exe) on Windows when unconfigured', () => {
    const shPath = 'C:\\Cherry\\resources\\binaries\\win32-x64\\git\\usr\\bin\\sh.exe'
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    vi.mocked(findWindowsPosixShell).mockReturnValue(shPath)

    expect(resolvePiShellPath()).toBe(shPath)
  })
})
