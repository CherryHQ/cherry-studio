import { execFile } from 'node:child_process'

import { expect, it } from 'vitest'

import { unprotectWindowsData } from '../import/browserCookieKey'

// The fixture uses synthetic data and the current Windows account.
// Both PowerShell calls have 30-second deadlines, so the test must allow their combined budget.
it.runIf(process.platform === 'win32')(
  'unwraps a real current-user Windows DPAPI payload',
  { tags: ['native/windows'], timeout: 65_000 },
  async ({ signal }) => {
    const protectedValue = await new Promise<string>((resolve, reject) => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes('synthetic-cookie-fixture'), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))"
        ],
        { windowsHide: true, timeout: 30_000, signal },
        (error, stdout) => (error ? reject(error) : resolve(stdout.trim()))
      )
    })
    expect((await unprotectWindowsData(Buffer.from(protectedValue, 'base64'), signal)).toString()).toBe(
      'synthetic-cookie-fixture'
    )
  }
)
