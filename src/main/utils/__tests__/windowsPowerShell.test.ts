import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  findSystemPowerShell7,
  getManagedPowerShellDir,
  getManagedPowerShellInstallDir,
  isWindowsPowerShellExecutable,
  POWERSHELL_RUNTIME_MANIFEST,
  resolvePowerShellDownloadUrls,
  resolvePowerShellRuntimePackage,
  resolveWindowsPowerShellExecutable,
  sanitizeWindowsPowerShellEnv
} from '../windowsPowerShell'

function mockFiles(files: readonly string[]) {
  const normalized = new Set(files.map((file) => file.toLowerCase()))
  return {
    existsSync: (candidate: string) => normalized.has(candidate.toLowerCase()),
    isFile: (candidate: string) => normalized.has(candidate.toLowerCase())
  }
}

describe('findSystemPowerShell7', () => {
  it('returns null on non-Windows platforms', () => {
    const { existsSync, isFile } = mockFiles(['C:\\Program Files\\PowerShell\\7\\pwsh.exe'])
    expect(
      findSystemPowerShell7({
        platform: 'darwin',
        env: { PATH: 'C:\\Program Files\\PowerShell\\7' },
        existsSync,
        isFile
      })
    ).toBeNull()
  })

  it('ignores Microsoft Store WindowsApps alias directories and resolves real pwsh.exe on PATH', () => {
    const storeAlias = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'
    const realPwsh = 'D:\\Tools\\PowerShell\\7\\pwsh.exe'
    const { existsSync, isFile } = mockFiles([storeAlias, realPwsh])

    expect(
      findSystemPowerShell7({
        platform: 'win32',
        env: {
          Path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;D:\\Tools\\PowerShell\\7'
        },
        existsSync,
        isFile
      })
    ).toBe(realPwsh)
  })

  it('falls back to standard ProgramFiles PowerShell 7/7-preview/6 roots when absent from PATH', () => {
    const previewPwsh = 'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe'
    const { existsSync, isFile } = mockFiles([previewPwsh])

    expect(
      findSystemPowerShell7({
        platform: 'win32',
        env: {
          PATH: 'C:\\Windows\\System32',
          ProgramFiles: 'C:\\Program Files'
        },
        existsSync,
        isFile
      })
    ).toBe(previewPwsh)
  })

  it('returns null when only a Store WindowsApps stub is present', () => {
    const storeAlias = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'
    const { existsSync, isFile } = mockFiles([storeAlias])

    expect(
      findSystemPowerShell7({
        platform: 'win32',
        env: {
          PATH: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Windows\\System32',
          ProgramFiles: 'C:\\Program Files'
        },
        existsSync,
        isFile
      })
    ).toBeNull()
  })

  it('does not treat a custom directory named WindowsApps as a Microsoft Store alias', () => {
    const customPwsh = 'C:\\Tools\\WindowsApps\\PowerShell\\pwsh.exe'
    const storeAlias = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'
    const { existsSync, isFile } = mockFiles([customPwsh, storeAlias])

    expect(
      findSystemPowerShell7({
        platform: 'win32',
        env: {
          Path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools\\WindowsApps\\PowerShell'
        },
        existsSync,
        isFile
      })
    ).toBe(customPwsh)
  })
})

describe('resolveWindowsPowerShellExecutable', () => {
  it('prefers non-Store pwsh.exe in child PATH order ahead of managed pwsh and legacy powershell.exe', () => {
    const userPwsh = 'D:\\UserTools\\WindowsApps\\pwsh.exe'
    const managedPwsh = 'C:\\Cherry\\Toolchain\\powershell\\7.5.13\\x64\\pwsh.exe'
    const storeAlias = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'
    const legacyPs = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    const { existsSync, isFile } = mockFiles([userPwsh, managedPwsh, storeAlias, legacyPs])

    expect(
      resolveWindowsPowerShellExecutable({
        platform: 'win32',
        env: {
          Path: 'D:\\UserTools\\WindowsApps;C:\\Cherry\\Toolchain\\powershell\\7.5.13\\x64;C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
          SystemRoot: 'C:\\Windows'
        },
        existsSync,
        isFile
      })
    ).toBe(userPwsh)
  })

  it('falls back to legacy powershell.exe on SystemRoot when no non-Store pwsh.exe is available', () => {
    const storeAlias = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'
    const legacyPs = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    const { existsSync, isFile } = mockFiles([storeAlias, legacyPs])

    expect(
      resolveWindowsPowerShellExecutable({
        platform: 'win32',
        env: {
          Path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools',
          SystemRoot: 'C:\\Windows'
        },
        existsSync,
        isFile
      })
    ).toBe(legacyPs)
  })
})

describe('resolvePowerShellRuntimePackage', () => {
  it('selects v7.5.13 for Windows 10/11 x64 and arm64, v7.2.24 for Windows 7 x64, and null elsewhere', () => {
    expect(resolvePowerShellRuntimePackage('win32', 'x64', '10.0.22631')).toEqual(
      POWERSHELL_RUNTIME_MANIFEST['win32-x64']
    )
    expect(resolvePowerShellRuntimePackage('win32', 'arm64', '10.0.22631')).toEqual(
      POWERSHELL_RUNTIME_MANIFEST['win32-arm64']
    )
    expect(resolvePowerShellRuntimePackage('win32', 'x64', '6.1.7601')).toEqual(
      POWERSHELL_RUNTIME_MANIFEST['win32-x64-legacy']
    )
    expect(resolvePowerShellRuntimePackage('win32', 'arm64', '6.1.7601')).toBeNull()
    expect(resolvePowerShellRuntimePackage('darwin', 'arm64', '24.0.0')).toBeNull()
    expect(resolvePowerShellRuntimePackage('linux', 'x64', '6.8.0')).toBeNull()
  })
})

describe('resolvePowerShellDownloadUrls', () => {
  it('prefers valid githubMirror and optional chinaMirrorUrl before the official GitHub URL', () => {
    const pkg = {
      ...POWERSHELL_RUNTIME_MANIFEST['win32-x64'],
      chinaMirrorUrl: 'https://mirror.example.cn/powershell/PowerShell-7.5.13-win-x64.zip'
    }

    expect(
      resolvePowerShellDownloadUrls(pkg, {
        githubMirror: 'https://ghfast.top/',
        isInChina: true
      })
    ).toEqual([`https://ghfast.top/${pkg.url}`, pkg.chinaMirrorUrl, pkg.url])

    expect(
      resolvePowerShellDownloadUrls(pkg, {
        githubMirror: 'not-a-url',
        isInChina: false
      })
    ).toEqual([pkg.url])

    expect(
      resolvePowerShellDownloadUrls(pkg, {
        githubMirror: 'https://user:pass@mirror.example/',
        isInChina: false
      })
    ).toEqual([pkg.url])

    expect(
      resolvePowerShellDownloadUrls(pkg, {
        githubMirror: 'https://token@mirror.example/',
        isInChina: false
      })
    ).toEqual([pkg.url])
  })
})

describe('getManagedPowerShellDir', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('returns the install directory only when installed.json matches pkg and pwsh.exe size', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cherry-pwsh-dir-'))
    tempDirs.push(root)
    const pkg = POWERSHELL_RUNTIME_MANIFEST['win32-x64']
    const installDir = getManagedPowerShellInstallDir(root, pkg)
    mkdirSync(installDir, { recursive: true })
    const exePath = path.join(installDir, 'pwsh.exe')
    const content = 'pwsh-binary-placeholder'
    writeFileSync(exePath, content)
    writeFileSync(
      path.join(installDir, 'installed.json'),
      JSON.stringify({ version: pkg.version, sha256: pkg.sha256, executableSize: content.length })
    )

    expect(getManagedPowerShellDir({ pkg, root })).toBe(installDir)

    writeFileSync(exePath, `${content}-tampered`)
    expect(getManagedPowerShellDir({ pkg, root })).toBeNull()
  })
})

function createBaseWindowsEnv(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() !== 'psmodulepath') env[key] = value
  }
  return { ...env, ...overrides }
}

async function createFakePs7Fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cherry-win-ps-'))
  const fakeModulesDir = path.join(root, 'pwsh-modules')
  const utilityDir = path.join(fakeModulesDir, 'Microsoft.PowerShell.Utility', '7.0.0.0')
  const targetFile = path.join(root, 'payload.txt')
  const payload = 'cherry-studio-31741-portable-git-check'
  const expectedHash = createHash('sha256').update(payload).digest('hex').toUpperCase()

  await mkdir(utilityDir, { recursive: true })
  await writeFile(
    path.join(utilityDir, 'Microsoft.PowerShell.Utility.psd1'),
    [
      '@{',
      "  ModuleVersion = '7.0.0.0'",
      "  GUID = '1da87e53-152b-403e-98dc-74d7b4d63d59'",
      "  PowerShellVersion = '7.0'",
      "  CompatiblePSEditions = @('Core')",
      "  FunctionsToExport = @('Get-FileHash')",
      '  CmdletsToExport = @()',
      '}'
    ].join('\r\n')
  )
  await writeFile(targetFile, payload)

  return { root, fakeModulesDir, targetFile, expectedHash }
}

function runWindowsPowerShellProbe(env: NodeJS.ProcessEnv) {
  const command =
    "$ErrorActionPreference = 'Stop'; $h = (Get-FileHash -Algorithm SHA256 -LiteralPath $env:TARGET_FILE).Hash; $m = Get-Module Microsoft.PowerShell.Utility; [Console]::Out.WriteLine($m.Version.ToString() + '|' + $h)"
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    env,
    encoding: 'utf8',
    windowsHide: true
  })
}

describe('isWindowsPowerShellExecutable', () => {
  it.each([
    'powershell',
    'powershell.exe',
    'PowerShell.EXE',
    '  powershell.exe  ',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:/Windows/System32/WindowsPowerShell/v1.0/PowerShell.EXE'
  ])('matches Windows PowerShell executable %s', (command) => {
    expect(isWindowsPowerShellExecutable(command)).toBe(true)
  })

  it.each([
    'pwsh',
    'pwsh.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'bash',
    '/bin/bash',
    'npm',
    'powershell-preview.exe',
    ''
  ])('rejects non-Windows PowerShell executable %s', (command) => {
    expect(isWindowsPowerShellExecutable(command)).toBe(false)
  })
})

describe('sanitizeWindowsPowerShellEnv', () => {
  it.each(['powershell.exe', 'powershell', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.EXE'])(
    'strips polluted PSModulePath variants for %s without mutating input',
    (command) => {
      const input: NodeJS.ProcessEnv = {
        PATH: 'C:\\Windows\\System32',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost',
        SystemRoot: 'C:\\Windows',
        PSModulePath:
          'C:\\Program Files\\PowerShell\\7\\Modules;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
        PSMODULEPATH: 'C:\\Tools\\pwsh\\Modules',
        psmodulepath: 'C:\\Users\\demo\\pwsh\\Modules'
      }

      const sanitized = sanitizeWindowsPowerShellEnv(command, input)

      expect(sanitized).not.toBe(input)
      expect(sanitized).toEqual({
        PATH: 'C:\\Windows\\System32',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost',
        SystemRoot: 'C:\\Windows'
      })
      expect(input.PSModulePath).toBe(
        'C:\\Program Files\\PowerShell\\7\\Modules;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'
      )
      expect(input.PSMODULEPATH).toBe('C:\\Tools\\pwsh\\Modules')
      expect(input.psmodulepath).toBe('C:\\Users\\demo\\pwsh\\Modules')
    }
  )

  it('returns the original env reference when no PSModulePath key is present', () => {
    const input: NodeJS.ProcessEnv = {
      PATH: 'C:\\Windows\\System32',
      HTTPS_PROXY: 'http://127.0.0.1:7890'
    }

    expect(sanitizeWindowsPowerShellEnv('powershell.exe', input)).toBe(input)
  })

  it.each(['pwsh.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'bash', 'npm'])(
    'keeps PSModulePath intact for non-Windows PowerShell command %s',
    (command) => {
      const input: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        PSModulePath: '/custom/ps/modules'
      }

      expect(sanitizeWindowsPowerShellEnv(command, input)).toBe(input)
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- Windows CI covers real powershell.exe execution.
  it.runIf(process.platform === 'win32')(
    'recovers Windows PowerShell 5.1 Get-FileHash when inherited PSModulePath is polluted by PS7 modules',
    async () => {
      const { root, fakeModulesDir, targetFile, expectedHash } = await createFakePs7Fixture()
      try {
        const pollutedEnv = createBaseWindowsEnv({
          PSModulePath: `${fakeModulesDir};C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules`,
          TARGET_FILE: targetFile
        })

        const unsanitized = runWindowsPowerShellProbe(pollutedEnv)
        expect(unsanitized.status).not.toBe(0)
        expect(`${unsanitized.stdout}\n${unsanitized.stderr}`).toContain('Get-FileHash')

        const sanitized = runWindowsPowerShellProbe(sanitizeWindowsPowerShellEnv('powershell.exe', pollutedEnv))
        expect(sanitized.status).toBe(0)
        expect(sanitized.stdout.trim()).toBe(`3.1.0.0|${expectedHash}`)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- Windows CI covers real powershell.exe execution.
  it.runIf(process.platform === 'win32')(
    'keeps Get-FileHash working under a normal Windows PowerShell PSModulePath',
    async () => {
      const { root, targetFile, expectedHash } = await createFakePs7Fixture()
      try {
        const normalEnv = createBaseWindowsEnv({
          PSModulePath:
            'C:\\Program Files\\WindowsPowerShell\\Modules;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
          TARGET_FILE: targetFile
        })

        const sanitized = runWindowsPowerShellProbe(sanitizeWindowsPowerShellEnv('powershell.exe', normalEnv))
        expect(sanitized.status).toBe(0)
        expect(sanitized.stdout.trim()).toBe(`3.1.0.0|${expectedHash}`)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )
})
