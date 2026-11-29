import { describe, expect, it } from 'vitest'

import { resolveOsCapabilities } from '../osCapabilities'

describe('resolveOsCapabilities', () => {
  it('disables Win10+ and PS3+ capabilities on Windows 7 x64', () => {
    const caps = resolveOsCapabilities({ platform: 'win32', arch: 'x64', osVersion: '6.1.7601' })

    expect(caps).toEqual({
      claudeCodeBuiltin: { supported: false, reason: 'Windows 10 or later is required' },
      computerUse: { supported: false, reason: 'Windows 10 or later is required' },
      cursorSdkBuiltin: { supported: false, reason: 'Windows 10 or later is required' },
      anydoc: { supported: false, reason: 'Windows 10 or later is required' },
      systemOcr: { supported: false, reason: 'Windows 10 or later is required' },
      modernPowershell: { supported: false, reason: 'Windows 10 or later is required' }
    })
  })

  it('enables all native capabilities on Windows 10/11 x64', () => {
    for (const osVersion of ['10.0.19045', '10.0.22631']) {
      const caps = resolveOsCapabilities({ platform: 'win32', arch: 'x64', osVersion })
      expect(Object.values(caps).every((entry) => entry.supported)).toBe(true)
    }
  })

  it('disables only anydoc on Windows 11 arm64', () => {
    const caps = resolveOsCapabilities({ platform: 'win32', arch: 'arm64', osVersion: '10.0.22631' })

    expect(caps.anydoc).toEqual({ supported: false, reason: 'Windows ARM64 is not supported' })
    expect(caps.claudeCodeBuiltin.supported).toBe(true)
    expect(caps.computerUse.supported).toBe(true)
    expect(caps.cursorSdkBuiltin.supported).toBe(true)
    expect(caps.systemOcr.supported).toBe(true)
    expect(caps.modernPowershell.supported).toBe(true)
  })

  it('narrows macOS 12 Monterey disables to only claudeCodeBuiltin and computerUse', () => {
    for (const arch of ['arm64', 'x64']) {
      const caps = resolveOsCapabilities({ platform: 'darwin', arch, osVersion: '12.7.6' })
      expect(caps).toEqual({
        claudeCodeBuiltin: { supported: false, reason: 'macOS 13 or later is required' },
        computerUse: { supported: false, reason: 'macOS 14 or later is required' },
        cursorSdkBuiltin: { supported: true },
        anydoc: { supported: true },
        systemOcr: { supported: true },
        modernPowershell: { supported: true }
      })
    }
  })

  it('enables claudeCodeBuiltin on macOS 13 Ventura while gating computerUse until macOS 14', () => {
    const ventura = resolveOsCapabilities({ platform: 'darwin', arch: 'arm64', osVersion: '13.6.7' })
    expect(ventura.claudeCodeBuiltin.supported).toBe(true)
    expect(ventura.computerUse).toEqual({ supported: false, reason: 'macOS 14 or later is required' })

    const sonoma = resolveOsCapabilities({ platform: 'darwin', arch: 'arm64', osVersion: '14.5' })
    expect(sonoma.claudeCodeBuiltin.supported).toBe(true)
    expect(sonoma.computerUse.supported).toBe(true)
  })

  it('disables only systemOcr on Linux x64', () => {
    const caps = resolveOsCapabilities({ platform: 'linux', arch: 'x64', osVersion: '6.8.0' })
    expect(caps.systemOcr).toEqual({ supported: false, reason: 'System OCR is not supported on Linux' })
    expect(caps.claudeCodeBuiltin.supported).toBe(true)
    expect(caps.computerUse.supported).toBe(true)
    expect(caps.cursorSdkBuiltin.supported).toBe(true)
    expect(caps.anydoc.supported).toBe(true)
    expect(caps.modernPowershell.supported).toBe(true)
  })
})
