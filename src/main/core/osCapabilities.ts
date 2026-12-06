import os from 'node:os'

import { parseOsMajorVersion } from './platform'

export interface OsEnvironment {
  platform: NodeJS.Platform
  arch: string
  osVersion?: string
}

export interface CapabilitySupport {
  supported: boolean
  reason?: string
}

export interface OsCapabilities {
  claudeCodeBuiltin: CapabilitySupport
  computerUse: CapabilitySupport
  cursorSdkBuiltin: CapabilitySupport
  anydoc: CapabilitySupport
  systemOcr: CapabilitySupport
  modernPowershell: CapabilitySupport
}

function unsupported(reason: string): CapabilitySupport {
  return { supported: false, reason }
}

const SUPPORTED: CapabilitySupport = { supported: true }

/** Resolve OS-level native capability support from platform, architecture, and OS version. */
export function resolveOsCapabilities(env?: Partial<OsEnvironment>): OsCapabilities {
  const platform = env?.platform ?? process.platform
  const arch = env?.arch ?? process.arch
  const osVersion = env?.osVersion ?? (process.getSystemVersion?.() || os.release())
  const major = parseOsMajorVersion(osVersion)

  const isWin7OrOlder = platform === 'win32' && major !== undefined && major < 10
  const isMacBefore13 = platform === 'darwin' && major !== undefined && major < 13
  const isMacBefore14 = platform === 'darwin' && major !== undefined && major < 14

  return {
    claudeCodeBuiltin: isWin7OrOlder
      ? unsupported('Windows 10 or later is required')
      : isMacBefore13
        ? unsupported('macOS 13 or later is required')
        : SUPPORTED,
    computerUse: isWin7OrOlder
      ? unsupported('Windows 10 or later is required')
      : isMacBefore14
        ? unsupported('macOS 14 or later is required')
        : SUPPORTED,
    cursorSdkBuiltin: isWin7OrOlder ? unsupported('Windows 10 or later is required') : SUPPORTED,
    anydoc: isWin7OrOlder
      ? unsupported('Windows 10 or later is required')
      : platform === 'win32' && arch === 'arm64'
        ? unsupported('Windows ARM64 is not supported')
        : SUPPORTED,
    systemOcr: isWin7OrOlder
      ? unsupported('Windows 10 or later is required')
      : platform === 'linux'
        ? unsupported('System OCR is not supported on Linux')
        : SUPPORTED,
    modernPowershell: isWin7OrOlder ? unsupported('Windows 10 or later is required') : SUPPORTED
  }
}
