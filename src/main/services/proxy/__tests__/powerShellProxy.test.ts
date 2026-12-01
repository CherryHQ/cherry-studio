import { describe, expect, it } from 'vitest'

import { withWindowsPowerShellProxy } from '../powerShellProxy'

describe('installer PowerShell proxy', () => {
  it('configures the proxy before running an inline script in Windows PowerShell', () => {
    const script = 'Invoke-RestMethod https://installer.example.test'
    const args = ['-NoProfile', '-NonInteractive', '-Command', script]
    const prepared = withWindowsPowerShellProxy('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.EXE', args)

    expect(prepared.slice(0, 3)).toEqual(args.slice(0, 3))
    expect(prepared[3]).toContain('[Net.WebRequest]::DefaultWebProxy')
    expect(prepared[3]).toMatch(/\nInvoke-RestMethod https:\/\/installer\.example\.test$/)
    expect(args[3]).toBe(script)
  })

  it.each([
    ['pwsh.exe', ['-Command', 'Invoke-RestMethod https://installer.example.test']],
    ['bash', ['-c', 'curl https://installer.example.test']],
    ['powershell.exe', ['-File', 'installer.ps1']]
  ])('preserves %s arguments when no compatibility setup applies', (command, args) => {
    expect(withWindowsPowerShellProxy(command, args)).toEqual(args)
  })
})
