import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  findSystemPowerShell7,
  getManagedPowerShellDir,
  getManagedPowerShellInstallDir,
  POWERSHELL_RUNTIME_MANIFEST,
  resolvePowerShellDownloadUrls,
  resolvePowerShellRuntimePackage,
  resolveWindowsPowerShellExecutable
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
