import { describe, expect, it } from 'vitest'

import { findSystemPowerShell7, resolveWindowsPowerShellExecutable } from '../windowsPowerShell'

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
