import { describe, expect, it } from 'vitest'

import { findSystemPowerShell7 } from '../windowsPowerShell'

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
})
